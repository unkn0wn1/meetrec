import type { ProviderRole, RoleProbe } from '../../shared/ipc-contract'
import { PROBE_TIMEOUT_MS, fetchWithUnauthorizedRetry } from './http-retry'
import { OPENAI_CHAT_URL, OPENAI_STT_URL, XAI_CHAT_URL, XAI_STT_URL } from './models'
import { openAiChatRequestBody } from './openai-chat'
import { silentWavBytes } from './probe-sample'
import type { ProviderFamily } from './registry'

export interface RoleProbeInput {
  family: ProviderFamily
  model: string
  token: string | null
  supported: boolean
  missingMessage: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  onUnauthorized?: (failedToken: string) => Promise<string | null>
}

export function idleProbe(): RoleProbe {
  return { state: 'idle', message: '' }
}

export async function probeVoice(input: RoleProbeInput): Promise<RoleProbe> {
  if (!input.supported) return unsupported('voice')
  const token = input.token?.trim() ?? ''
  if (!token) return { state: 'fail', message: input.missingMessage }
  const url = resolveVoiceProbeUrl(input.family, input.baseUrl)
  if (!url) return { state: 'fail', message: input.missingMessage }
  return postProbe({
    url,
    token,
    label: 'Voice',
    fetchImpl: input.fetchImpl,
    onUnauthorized: input.onUnauthorized,
    buildBody: () => voiceBody(input.model),
    accept: (status) => status === 200
  })
}

export async function probeAi(input: RoleProbeInput): Promise<RoleProbe> {
  if (!input.supported) return unsupported('ai')
  const token = input.token?.trim() ?? ''
  if (!token) return { state: 'fail', message: input.missingMessage }
  const url = resolveAiProbeUrl(input.family, input.baseUrl)
  if (!url) return { state: 'fail', message: input.missingMessage }
  const messages = [{ role: 'user' as const, content: 'ping' }]
  const json =
    input.family === 'openai' || input.family === 'org-proxy'
      ? openAiChatRequestBody(input.model, messages, { temperature: 0, maxTokens: 1 })
      : { model: input.model, temperature: 0, max_tokens: 1, messages }
  return postProbe({
    url,
    token,
    label: 'AI',
    fetchImpl: input.fetchImpl,
    onUnauthorized: input.onUnauthorized,
    json,
    accept: (status) => status === 200
  })
}

function resolveVoiceProbeUrl(family: ProviderFamily, baseUrl?: string): string | null {
  if (family === 'org-proxy') {
    const trimmed = baseUrl?.trim().replace(/\/+$/, '') ?? ''
    return trimmed ? `${trimmed}/v1/audio/transcriptions` : null
  }
  return family === 'openai' ? OPENAI_STT_URL : XAI_STT_URL
}

function resolveAiProbeUrl(family: ProviderFamily, baseUrl?: string): string | null {
  if (family === 'org-proxy') {
    const trimmed = baseUrl?.trim().replace(/\/+$/, '') ?? ''
    return trimmed ? `${trimmed}/v1/chat/completions` : null
  }
  return family === 'openai' ? OPENAI_CHAT_URL : XAI_CHAT_URL
}

function unsupported(role: ProviderRole): RoleProbe {
  return {
    state: 'na',
    message:
      role === 'voice' ? 'This provider does not transcribe.' : 'This provider does not summarize.'
  }
}

function voiceBody(model: string): FormData {
  const form = new FormData()
  form.append('model', model)
  const bytes = silentWavBytes()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }), 'probe.wav')
  return form
}

async function postProbe(input: {
  url: string
  token: string
  label: 'Voice' | 'AI'
  fetchImpl?: typeof fetch
  onUnauthorized?: (failedToken: string) => Promise<string | null>
  buildBody?: () => FormData
  json?: unknown
  accept: (status: number, body: string) => boolean
}): Promise<RoleProbe> {
  try {
    const { response } = await fetchWithUnauthorizedRetry({
      url: input.url,
      token: input.token,
      buildInit: (activeToken): RequestInit => {
        const headers: Record<string, string> = { Authorization: `Bearer ${activeToken}` }
        if (input.json) headers['Content-Type'] = 'application/json'
        return {
          method: 'POST',
          headers,
          body: input.json ? JSON.stringify(input.json) : input.buildBody?.()
        }
      },
      retryOptions: { fetchImpl: input.fetchImpl, timeoutMs: PROBE_TIMEOUT_MS },
      onUnauthorized: input.onUnauthorized
    })
    const raw = await response.text()
    if (input.accept(response.status, raw)) {
      return { state: 'pass', message: `${input.label} check passed.` }
    }
    return { state: 'fail', message: `${input.label} check failed (${response.status}).` }
  } catch {
    return { state: 'fail', message: `${input.label} check failed.` }
  }
}
