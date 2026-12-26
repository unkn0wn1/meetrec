import {
  completeJsonWithRetry,
  minutesToMarkdown,
  parseMinutesJson,
  type ChatMessage,
  type MinutesDraft
} from '../minutes/markdown'
import { CHAT_TIMEOUT_MS, fetchWithRetry } from './http-retry'
import { XAI_CHAT_URL } from './models'
import { sanitizeApiError } from './xai-stt'

export const CHAT_URL = XAI_CHAT_URL

const RESPONSE_FORMAT_ERROR_RE = /response_format|json_object/i

export function isResponseFormatRejection(status: number, body: string): boolean {
  return status === 400 && RESPONSE_FORMAT_ERROR_RE.test(body)
}

export function xaiChatRequestBody(
  model: string,
  messages: ChatMessage[],
  options?: { temperature?: number; jsonMode?: boolean }
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    temperature: options?.temperature ?? 0.2,
    messages
  }
  if (options?.jsonMode) {
    body.response_format = { type: 'json_object' }
  }
  return body
}

export async function completeChatXai(input: {
  apiKey: string
  model: string
  messages: ChatMessage[]
  jsonMode?: boolean
  fetchImpl?: typeof fetch
}): Promise<string> {
  const post = async (jsonMode: boolean): Promise<{ response: Response; raw: string }> => {
    const payload = xaiChatRequestBody(input.model, input.messages, { temperature: 0.2, jsonMode })
    const response = await fetchWithRetry(
      CHAT_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      },
      { fetchImpl: input.fetchImpl, timeoutMs: CHAT_TIMEOUT_MS }
    )
    const raw = await response.text()
    return { response, raw }
  }

  let { response, raw } = await post(Boolean(input.jsonMode))
  if (input.jsonMode && isResponseFormatRejection(response.status, raw)) {
    ;({ response, raw } = await post(false))
  }
  if (!response.ok) {
    throw new Error(chatErrorMessage(response.status, raw))
  }
  return messageContent(raw)
}

export async function completeMinutes(input: {
  apiKey: string
  prompt: string
  model: string
  jsonMode?: boolean
  fetchImpl?: typeof fetch
}): Promise<{ draft: MinutesDraft; markdown: string }> {
  const draft = await completeJsonWithRetry({
    completeChat: (messages, options) =>
      completeChatXai({
        apiKey: input.apiKey,
        model: input.model,
        messages,
        jsonMode: options?.jsonMode,
        fetchImpl: input.fetchImpl
      }),
    userPrompt: input.prompt,
    parse: parseMinutesJson,
    errorMessage: 'The summary model did not return minutes JSON.',
    jsonMode: input.jsonMode ?? true
  })
  return { draft, markdown: minutesToMarkdown(draft) }
}

export function messageContent(raw: string): string {
  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!payload || typeof payload !== 'object') return raw
  const choices = (payload as { choices?: unknown }).choices
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== 'object') return raw
  const message = (choices[0] as { message?: unknown }).message
  if (!message || typeof message !== 'object') return raw
  const content = (message as { content?: unknown }).content
  return typeof content === 'string' ? content : raw
}

export function chatErrorMessage(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return 'xAI rejected the credentials. Open Settings and sign in or save a working key.'
  }
  const detail = sanitizeApiError(body)
  return detail ? `Summary failed (${status}): ${detail}` : `Summary failed (${status}).`
}
