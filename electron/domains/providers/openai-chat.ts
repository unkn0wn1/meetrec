import {
  completeJsonWithRetry,
  minutesToMarkdown,
  parseMinutesJson,
  type ChatMessage,
  type MinutesDraft
} from '../minutes/markdown'
import { CHAT_TIMEOUT_MS, fetchWithUnauthorizedRetry } from './http-retry'
import { OPENAI_CHAT_URL } from './models'
import { openAiErrorMessage } from './openai-stt'
import { isResponseFormatRejection, messageContent } from './xai-chat'

const REASONING_MODEL_RE = /^(o1|o3|o4|gpt-5)(?:$|[-\d.])/i
const REASONING_SUMMARY_MAX_TOKENS = 8192

export type OpenAiChatMessage = ChatMessage

export function isOpenAiReasoningModel(model: string): boolean {
  return REASONING_MODEL_RE.test(model.trim())
}

export function openAiChatRequestBody(
  model: string,
  messages: OpenAiChatMessage[],
  options?: { temperature?: number; maxTokens?: number; jsonMode?: boolean }
): Record<string, unknown> {
  const body: Record<string, unknown> = { model, messages }
  if (isOpenAiReasoningModel(model)) {
    if (options?.maxTokens !== undefined) {
      body.max_completion_tokens = options.maxTokens
    }
  } else {
    if (options?.temperature !== undefined) body.temperature = options.temperature
    if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens
  }
  if (options?.jsonMode) {
    body.response_format = { type: 'json_object' }
  }
  return body
}

export async function completeChatOpenAi(input: {
  apiKey: string
  model: string
  messages: OpenAiChatMessage[]
  jsonMode?: boolean
  baseUrl?: string
  providerLabel?: string
  fetchImpl?: typeof fetch
  onUnauthorized?: (failedToken: string) => Promise<string | null>
}): Promise<string> {
  const url = input.baseUrl
    ? `${input.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`
    : OPENAI_CHAT_URL
  let activeToken = input.apiKey

  const post = async (jsonMode: boolean): Promise<{ response: Response; raw: string }> => {
    const payload = isOpenAiReasoningModel(input.model)
      ? openAiChatRequestBody(input.model, input.messages, {
          maxTokens: REASONING_SUMMARY_MAX_TOKENS,
          jsonMode
        })
      : openAiChatRequestBody(input.model, input.messages, { temperature: 0.2, jsonMode })

    const result = await fetchWithUnauthorizedRetry({
      url,
      token: activeToken,
      buildInit: (token) => ({
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      }),
      retryOptions: { fetchImpl: input.fetchImpl, timeoutMs: CHAT_TIMEOUT_MS },
      onUnauthorized: input.onUnauthorized
    })
    activeToken = result.token
    const raw = await result.response.text()
    return { response: result.response, raw }
  }

  let { response, raw } = await post(Boolean(input.jsonMode))
  if (input.jsonMode && isResponseFormatRejection(response.status, raw)) {
    ;({ response, raw } = await post(false))
  }
  if (!response.ok) {
    throw new Error(openAiErrorMessage(response.status, raw, 'Summary', input.providerLabel))
  }
  return messageContent(raw)
}

export async function completeMinutesOpenAi(input: {
  apiKey: string
  prompt: string
  model: string
  jsonMode?: boolean
  baseUrl?: string
  providerLabel?: string
  fetchImpl?: typeof fetch
  onUnauthorized?: (failedToken: string) => Promise<string | null>
}): Promise<{ draft: MinutesDraft; markdown: string }> {
  let activeToken = input.apiKey
  const draft = await completeJsonWithRetry({
    completeChat: (messages, options) =>
      completeChatOpenAi({
        apiKey: activeToken,
        model: input.model,
        messages,
        jsonMode: options?.jsonMode,
        baseUrl: input.baseUrl,
        providerLabel: input.providerLabel,
        fetchImpl: input.fetchImpl,
        onUnauthorized: input.onUnauthorized
          ? async (failedToken) => {
              const refreshed = await input.onUnauthorized!(failedToken)
              if (refreshed) activeToken = refreshed
              return refreshed
            }
          : undefined
      }),
    userPrompt: input.prompt,
    parse: parseMinutesJson,
    errorMessage: 'The summary model did not return minutes JSON.',
    jsonMode: input.jsonMode ?? true
  })
  return { draft, markdown: minutesToMarkdown(draft) }
}
