import type { ProviderRole } from '../../shared/ipc-contract'
import { PROBE_TIMEOUT_MS, fetchWithUnauthorizedRetry } from './http-retry'
import { OPENAI_MODELS_URL, XAI_MODELS_URL } from './models'
import { defaultModel, type ProviderFamily } from './registry'

export interface ListedModels {
  voice: string[]
  ai: string[]
}

const CHAT_EXCLUDED = [
  'embedding',
  'moderation',
  'dall-e',
  'tts',
  'realtime',
  'image',
  'audio',
  'video',
  'imagine'
]

export async function listProviderModels(input: {
  family: ProviderFamily
  token: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  onUnauthorized?: (failedToken: string) => Promise<string | null>
}): Promise<ListedModels | null> {
  const token = input.token.trim()
  if (!token) return null
  const url = resolveModelsUrl(input.family, input.baseUrl)
  if (!url) return null
  try {
    const { response } = await fetchWithUnauthorizedRetry({
      url,
      token,
      buildInit: (activeToken) => ({
        method: 'GET',
        headers: { Authorization: `Bearer ${activeToken}` }
      }),
      retryOptions: { fetchImpl: input.fetchImpl, timeoutMs: PROBE_TIMEOUT_MS },
      onUnauthorized: input.onUnauthorized
    })
    if (!response.ok) {
      await response.text().catch(() => undefined)
      return null
    }
    const ids = parseModelIds(await response.text())
    if (!ids) return null
    return splitModelIds(input.family, ids)
  } catch {
    return null
  }
}

function resolveModelsUrl(family: ProviderFamily, baseUrl?: string): string | null {
  if (family === 'org-proxy') {
    const trimmed = baseUrl?.trim().replace(/\/+$/, '') ?? ''
    return trimmed ? `${trimmed}/v1/models` : null
  }
  return family === 'openai' ? OPENAI_MODELS_URL : XAI_MODELS_URL
}

export function parseModelIds(raw: string): string[] | null {
  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const rows = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : null
  if (!rows) return null
  const ids: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const id = (row as { id?: unknown }).id
    if (typeof id !== 'string') continue
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    ids.push(trimmed)
  }
  return ids
}

/** Voice vs AI is a best effort. A role stays empty when the other role matched. */
export function splitModelIds(family: ProviderFamily, ids: readonly string[]): ListedModels {
  const voiceHits = ids.filter((id) => isVoiceId(id))
  const aiHits = ids.filter((id) => isChatId(family, id))
  if (voiceHits.length === 0 && aiHits.length === 0 && ids.length > 0) {
    return { voice: [...ids], ai: [...ids] }
  }
  return {
    voice: withSeed(family, 'voice', voiceHits, ids),
    ai: withSeed(family, 'ai', aiHits, ids)
  }
}

function withSeed(
  family: ProviderFamily,
  role: ProviderRole,
  hits: string[],
  raw: readonly string[]
): string[] {
  const providerId =
    family === 'openai' ? 'openai' : family === 'org-proxy' ? 'org-proxy' : 'xai-key'
  const seed = defaultModel(providerId, role)
  if (!raw.includes(seed) || hits.includes(seed)) return hits
  return [...hits, seed]
}

function isVoiceId(id: string): boolean {
  const key = id.toLowerCase()
  if (key.includes('realtime') || key.includes('tts')) return false
  return (
    key.includes('transcribe') || key.includes('whisper') || key.includes('grok-voice-transcribe')
  )
}

function isChatId(family: ProviderFamily, id: string): boolean {
  if (isVoiceId(id) || isExcludedFromChat(id)) return false
  const key = id.toLowerCase()
  if (family === 'openai') return /^(gpt-|o\d|chatgpt-)/.test(key)
  if (family === 'org-proxy') return /^(gpt-|o\d|chatgpt-|grok-)/.test(key)
  return key.startsWith('grok-')
}

function isExcludedFromChat(id: string): boolean {
  const key = id.toLowerCase()
  return CHAT_EXCLUDED.some((word) => key.includes(word))
}
