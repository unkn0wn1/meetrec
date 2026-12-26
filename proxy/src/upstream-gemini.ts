import { randomUUID } from 'node:crypto'
import { isSafeModelId } from './config-env.js'
import {
  CHAT_TIMEOUT_MS,
  mapUpstreamError,
  safeJsonParse,
  upstreamNetworkError,
  type ChatForwardInput,
  type UpstreamResult
} from './upstream-common.js'

export async function forwardGeminiChatCompletion(
  input: ChatForwardInput,
  fetchImpl: typeof fetch,
  secrets: string[]
): Promise<UpstreamResult> {
  const model = typeof input.payload.model === 'string' ? input.payload.model.trim() : ''
  if (!isSafeModelId(model)) {
    return geminiInvalidModelError()
  }

  const mapped = buildGeminiChatRequest(input.payload)
  if (!mapped.ok) return mapped.error

  const url = `${input.config.ai.baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': input.config.ai.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(mapped.body),
      redirect: 'error',
      signal: AbortSignal.timeout(CHAT_TIMEOUT_MS)
    })
  } catch (err) {
    return upstreamNetworkError(err)
  }

  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {})
    return geminiRedirectError()
  }

  const raw = await response.text()
  if (!response.ok) {
    return mapUpstreamError(response.status, raw, secrets)
  }

  const parsed = safeJsonParse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return geminiInvalidJsonError('Upstream chat provider returned invalid JSON.')
  }

  return normalizeGeminiChatResponse(parsed as Record<string, unknown>, model)
}

export function extractGeminiCandidateText(candidate: Record<string, unknown> | null): string {
  if (!candidate) return ''
  const content = candidate.content
  if (!content || typeof content !== 'object') return ''
  const parts = (content as Record<string, unknown>).parts
  if (!Array.isArray(parts)) return ''
  let out = ''
  for (const rawPart of parts) {
    if (!rawPart || typeof rawPart !== 'object') continue
    const part = rawPart as Record<string, unknown>
    if (part.thought === true) continue
    if (typeof part.text === 'string') {
      out += part.text
    }
  }
  return out
}

export function geminiInvalidModelError(): UpstreamResult {
  return {
    status: 400,
    body: {
      error: {
        message: 'Requested model identifier is invalid.',
        type: 'invalid_request_error'
      }
    }
  }
}

export function geminiInvalidJsonError(message: string): UpstreamResult {
  return {
    status: 502,
    body: {
      error: {
        message,
        type: 'api_error'
      }
    }
  }
}

export function geminiRedirectError(): UpstreamResult {
  return {
    status: 502,
    body: {
      error: {
        message: 'Upstream AI provider returned an unexpected redirect.',
        type: 'api_error'
      }
    }
  }
}

function buildGeminiChatRequest(
  payload: Record<string, unknown>
): { ok: true; body: Record<string, unknown> } | { ok: false; error: UpstreamResult } {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : []
  const systemTexts: string[] = []
  const contents: { role: 'user' | 'model'; parts: { text: string }[] }[] = []

  for (const rawMsg of rawMessages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as Record<string, unknown>
    const role = typeof msg.role === 'string' ? msg.role.trim().toLowerCase() : ''
    const texts = extractOpenAiTextParts(msg.content)
    if (role === 'system' || role === 'developer') {
      const joined = texts.filter((t) => t.length > 0).join('\n')
      if (joined) systemTexts.push(joined)
      continue
    }
    if (role === 'user' || role === 'assistant') {
      const parts = texts.map((text) => ({ text }))
      if (parts.length > 0) {
        contents.push({ role: role === 'assistant' ? 'model' : 'user', parts })
      }
    }
  }

  if (contents.length === 0) {
    return {
      ok: false,
      error: {
        status: 400,
        body: {
          error: {
            message: 'At least one user or assistant message is required.',
            type: 'invalid_request_error'
          }
        }
      }
    }
  }

  const body: Record<string, unknown> = { contents }
  if (systemTexts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] }
  }

  const generationConfig: Record<string, unknown> = {}
  const responseFormat = payload.response_format
  if (
    responseFormat &&
    typeof responseFormat === 'object' &&
    (responseFormat as Record<string, unknown>).type === 'json_object'
  ) {
    generationConfig.responseMimeType = 'application/json'
  }
  if (typeof payload.temperature === 'number' && Number.isFinite(payload.temperature)) {
    generationConfig.temperature = payload.temperature
  }
  const maxTokens = positiveInt(payload.max_completion_tokens) ?? positiveInt(payload.max_tokens)
  if (maxTokens !== undefined) {
    generationConfig.maxOutputTokens = maxTokens
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig
  }

  return { ok: true, body }
}

function normalizeGeminiChatResponse(
  parsed: Record<string, unknown>,
  model: string
): UpstreamResult {
  const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : null
  const firstCandidate =
    candidates && candidates[0] && typeof candidates[0] === 'object'
      ? (candidates[0] as Record<string, unknown>)
      : null
  const promptFeedback =
    parsed.promptFeedback && typeof parsed.promptFeedback === 'object'
      ? (parsed.promptFeedback as Record<string, unknown>)
      : null

  if (!firstCandidate && !promptFeedback?.blockReason) {
    return geminiInvalidJsonError('Upstream chat provider returned an unexpected response.')
  }

  const content = extractGeminiCandidateText(firstCandidate)
  const finishReason = firstCandidate
    ? mapGeminiFinishReason(firstCandidate.finishReason)
    : 'content_filter'
  const usage = mapGeminiUsage(parsed.usageMetadata)
  const responseId =
    typeof parsed.responseId === 'string' && parsed.responseId.trim()
      ? parsed.responseId.trim()
      : randomUUID()

  const body: Record<string, unknown> = {
    id: `chatcmpl-${responseId}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: finishReason
      }
    ]
  }
  if (usage) body.usage = usage
  return { status: 200, body }
}

function extractOpenAiTextParts(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const part = item as Record<string, unknown>
    if (part.type === 'text' && typeof part.text === 'string') {
      out.push(part.text)
    }
  }
  return out
}

function mapGeminiFinishReason(reason: unknown): string {
  if (typeof reason !== 'string') return 'stop'
  switch (reason.toUpperCase()) {
    case 'STOP':
      return 'stop'
    case 'MAX_TOKENS':
      return 'length'
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter'
    default:
      return 'stop'
  }
}

function mapGeminiUsage(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const promptTokens = nonNegInt(u.promptTokenCount)
  const completionTokens = nonNegInt(u.candidatesTokenCount)
  const totalTokens = nonNegInt(u.totalTokenCount)
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined
  }
  return {
    prompt_tokens: promptTokens ?? 0,
    completion_tokens: completionTokens ?? 0,
    total_tokens: totalTokens ?? (promptTokens ?? 0) + (completionTokens ?? 0)
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}
