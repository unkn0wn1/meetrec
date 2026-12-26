import type { ProviderRole, RoleProbe } from '../../shared/ipc-contract'
import { PROBE_TIMEOUT_MS, fetchWithRetry } from './http-retry'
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
  fetchImpl?: typeof fetch
}

export function idleProbe(): RoleProbe {
  return { state: 'idle', message: '' }
}

export async function probeVoice(input: RoleProbeInput): Promise<RoleProbe> {
  if (!input.supported) return unsupported('voice')
  const token = input.token?.trim() ?? ''
  if (!token) return { state: 'fail', message: input.missingMessage }
  const url = input.family === 'openai' ? OPENAI_STT_URL : XAI_STT_URL
  return postProbe({
    url,
    token,
    label: 'Voice',
    fetchImpl: input.fetchImpl,
    buildBody: () => voiceBody(input.model),
    accept: (status) => status === 200
  })
}

export async function probeAi(input: RoleProbeInput): Promise<RoleProbe> {
  if (!input.supported) return unsupported('ai')
  const token = input.token?.trim() ?? ''
  if (!token) return { state: 'fail', message: input.missingMessage }
  const url = input.family === 'openai' ? OPENAI_CHAT_URL : XAI_CHAT_URL
  const messages = [{ role: 'user' as const, content: 'ping' }]
  const json =
    input.family === 'openai'
      ? openAiChatRequestBody(input.model, messages, { temperature: 0, maxTokens: 1 })
      : { model: input.model, temperature: 0, max_tokens: 1, messages }
  return postProbe({
    url,
    token,
    label: 'AI',
    fetchImpl: input.fetchImpl,
    json,
    accept: (status) => status === 200
  })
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
  buildBody?: () => FormData
  json?: unknown
  accept: (status: number, body: string) => boolean
}): Promise<RoleProbe> {
  try {
    const response = await fetchWithRetry(
      input.url,
      (): RequestInit => {
        const headers: Record<string, string> = { Authorization: `Bearer ${input.token}` }
        if (input.json) headers['Content-Type'] = 'application/json'
        return {
          method: 'POST',
          headers,
          body: input.json ? JSON.stringify(input.json) : input.buildBody?.()
        }
      },
      { fetchImpl: input.fetchImpl, timeoutMs: PROBE_TIMEOUT_MS }
    )
    const raw = await response.text()
    if (input.accept(response.status, raw)) {
      return { state: 'pass', message: `${input.label} check passed.` }
    }
    return { state: 'fail', message: `${input.label} check failed (${response.status}).` }
  } catch {
    return { state: 'fail', message: `${input.label} check failed.` }
  }
}
