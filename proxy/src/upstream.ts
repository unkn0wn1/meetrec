import type { ProxyConfig } from './config.js'
import { sanitizeSecretString } from './http.js'

const STT_TIMEOUT_MS = 180_000
const CHAT_TIMEOUT_MS = 120_000
const ALLOWED_OPENAI_RESPONSE_FORMATS = new Set(['diarized_json', 'verbose_json', 'json'])

export interface UpstreamResult {
  status: number
  body: unknown
  durationSec?: number
}

export interface SttForwardInput {
  config: ProxyConfig
  file: Blob
  fileName: string
  model: string
  language?: string
  responseFormat?: string
  chunkingStrategy?: string
  fetchImpl?: typeof fetch
}

export interface ChatForwardInput {
  config: ProxyConfig
  payload: Record<string, unknown>
  fetchImpl?: typeof fetch
}

export async function forwardTranscription(input: SttForwardInput): Promise<UpstreamResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const secrets = collectSecrets(input.config)

  if (input.config.voice.provider === 'xai') {
    return await forwardXaiTranscription(input, fetchImpl, secrets)
  }
  return await forwardOpenAiTranscription(input, fetchImpl, secrets)
}

async function forwardOpenAiTranscription(
  input: SttForwardInput,
  fetchImpl: typeof fetch,
  secrets: string[]
): Promise<UpstreamResult> {
  const form = new FormData()
  const responseFormat = resolveOpenAiResponseFormat(input.model, input.responseFormat)
  form.append('model', input.model)
  form.append('response_format', responseFormat)
  if (input.chunkingStrategy) {
    form.append('chunking_strategy', input.chunkingStrategy)
  } else if (responseFormat === 'diarized_json') {
    form.append('chunking_strategy', 'auto')
  }
  if (input.language?.trim()) {
    form.append('language', input.language.trim())
  }
  form.append('file', input.file, sanitizeFileName(input.fileName))

  let response: Response
  try {
    response = await fetchImpl(`${input.config.voice.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.config.voice.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(STT_TIMEOUT_MS)
    })
  } catch (err) {
    return upstreamNetworkError(err)
  }

  const raw = await response.text()
  if (!response.ok) {
    return mapUpstreamError(response.status, raw, secrets)
  }

  const parsed = safeJsonParse(raw)
  if (parsed === null) {
    return {
      status: 502,
      body: {
        error: { message: 'Upstream speech-to-text returned invalid JSON.', type: 'api_error' }
      }
    }
  }
  const durationSec = extractDurationSec(parsed)
  return { status: response.status, body: parsed, durationSec }
}

async function forwardXaiTranscription(
  input: SttForwardInput,
  fetchImpl: typeof fetch,
  secrets: string[]
): Promise<UpstreamResult> {
  const form = new FormData()
  form.append('model', input.model)
  form.append('diarize', 'true')
  form.append('format', 'true')
  if (input.language?.trim()) {
    form.append('language', input.language.trim())
  }
  form.append('file', input.file, sanitizeFileName(input.fileName))

  let response: Response
  try {
    response = await fetchImpl(`${input.config.voice.baseUrl}/v1/stt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.config.voice.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(STT_TIMEOUT_MS)
    })
  } catch (err) {
    return upstreamNetworkError(err)
  }

  const raw = await response.text()
  if (!response.ok) {
    return mapUpstreamError(response.status, raw, secrets)
  }

  const parsed = safeJsonParse(raw)
  if (parsed === null) {
    return {
      status: 502,
      body: {
        error: { message: 'Upstream speech-to-text returned invalid JSON.', type: 'api_error' }
      }
    }
  }

  const normalized = normalizeXaiSttToOpenAi(parsed)
  const durationSec = extractDurationSec(normalized)
  return { status: response.status, body: normalized, durationSec }
}

export function normalizeXaiSttToOpenAi(payload: unknown): Record<string, unknown> {
  const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const rawWords = Array.isArray(rec.words) ? rec.words : []

  const segments: { speaker: string; start: number; end: number; text: string }[] = []
  for (const item of rawWords) {
    if (!item || typeof item !== 'object') continue
    const w = item as Record<string, unknown>
    const text = typeof w.text === 'string' ? w.text.trim() : ''
    if (!text) continue
    const start = typeof w.start === 'number' && Number.isFinite(w.start) ? w.start : 0
    const end = typeof w.end === 'number' && Number.isFinite(w.end) ? w.end : start
    const speakerNum = typeof w.speaker === 'number' && Number.isFinite(w.speaker) ? w.speaker : 0
    const speaker = `Speaker ${speakerNum + 1}`
    const last = segments[segments.length - 1]
    if (last && last.speaker === speaker) {
      last.end = end
      last.text = `${last.text} ${text}`
    } else {
      segments.push({ speaker, start, end, text })
    }
  }

  const rawText = typeof rec.text === 'string' ? rec.text.trim() : ''
  const joinedText = segments
    .map((s) => s.text)
    .join(' ')
    .trim()
  const out: Record<string, unknown> = {
    text: rawText || joinedText
  }
  if (typeof rec.language === 'string') out.language = rec.language
  if (typeof rec.duration === 'number' && Number.isFinite(rec.duration)) {
    out.duration = rec.duration
  }
  if (segments.length > 0) {
    out.segments = segments
  } else if (Array.isArray(rec.segments)) {
    out.segments = rec.segments
  }
  if (rawWords.length > 0) {
    out.words = rawWords
  }
  return out
}

export async function forwardChatCompletion(input: ChatForwardInput): Promise<UpstreamResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const secrets = collectSecrets(input.config)

  let response: Response
  try {
    response = await fetchImpl(`${input.config.ai.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.config.ai.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(input.payload),
      signal: AbortSignal.timeout(CHAT_TIMEOUT_MS)
    })
  } catch (err) {
    return upstreamNetworkError(err)
  }

  const raw = await response.text()
  if (!response.ok) {
    return mapUpstreamError(response.status, raw, secrets)
  }

  const parsed = safeJsonParse(raw)
  if (parsed === null) {
    return {
      status: 502,
      body: {
        error: { message: 'Upstream chat provider returned invalid JSON.', type: 'api_error' }
      }
    }
  }
  return { status: response.status, body: parsed }
}

function resolveOpenAiResponseFormat(model: string, requested?: string): string {
  if (requested && ALLOWED_OPENAI_RESPONSE_FORMATS.has(requested)) {
    return requested
  }
  const lower = model.toLowerCase()
  if (lower.includes('diarize')) return 'diarized_json'
  if (lower.startsWith('whisper')) return 'verbose_json'
  return 'json'
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  return cleaned || 'audio.mp3'
}

function collectSecrets(config: ProxyConfig): string[] {
  return [
    config.voice.apiKey,
    config.ai.apiKey,
    config.oidc.clientSecret,
    config.tokenSigningSecret
  ]
}

function mapUpstreamError(status: number, rawBody: string, secrets: string[]): UpstreamResult {
  if (status === 401 || status === 403) {
    return {
      status: 502,
      body: {
        error: {
          message:
            'Upstream AI provider authentication failed. Contact your organization administrator.',
          type: 'api_error'
        }
      }
    }
  }

  if (status >= 500) {
    return {
      status: 502,
      body: {
        error: {
          message: `Upstream AI provider returned an error (HTTP ${status}).`,
          type: 'api_error'
        }
      }
    }
  }

  const extracted = extractJsonErrorMessage(rawBody) ?? `Upstream request failed (HTTP ${status}).`
  const safeMessage =
    sanitizeSecretString(extracted, secrets) || `Upstream request failed (${status}).`
  return {
    status,
    body: {
      error: {
        message: safeMessage,
        type: status === 429 ? 'rate_limit_error' : 'invalid_request_error'
      }
    }
  }
}

function upstreamNetworkError(err: unknown): UpstreamResult {
  const isTimeout =
    err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
  return {
    status: isTimeout ? 504 : 502,
    body: {
      error: {
        message: isTimeout
          ? 'Upstream AI provider request timed out.'
          : 'Unable to reach upstream AI provider.',
        type: 'api_error'
      }
    }
  }
}

function safeJsonParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function extractJsonErrorMessage(raw: string): string | null {
  const parsed = safeJsonParse(raw)
  if (!parsed || typeof parsed !== 'object') return null
  const rec = parsed as Record<string, unknown>
  if (typeof rec.error === 'string') return rec.error
  if (rec.error && typeof rec.error === 'object') {
    const nested = (rec.error as Record<string, unknown>).message
    if (typeof nested === 'string') return nested
  }
  if (typeof rec.message === 'string') return rec.message
  return null
}

function extractDurationSec(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const duration = (payload as Record<string, unknown>).duration
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : undefined
}
