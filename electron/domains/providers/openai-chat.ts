import {
  completeJsonWithRetry,
  minutesToMarkdown,
  parseMinutesJson,
  type ChatMessage,
  type MinutesDraft
} from '../minutes/markdown'
import { CHAT_TIMEOUT_MS, fetchWithRetry } from './http-retry'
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
  fetchImpl?: typeof fetch
}): Promise<string> {
  const post = async (jsonMode: boolean): Promise<{ response: Response; raw: string }> => {
    const payload = isOpenAiReasoningModel(input.model)
      ? openAiChatRequestBody(input.model, input.messages, {
          maxTokens: REASONING_SUMMARY_MAX_TOKENS,
          jsonMode
        })
      : openAiChatRequestBody(input.model, input.messages, { temperature: 0.2, jsonMode })

    const response = await fetchWithRetry(
      OPENAI_CHAT_URL,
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
    throw new Error(openAiErrorMessage(response.status, raw, 'Summary'))
  }
  return messageContent(raw)
}

export async function completeMinutesOpenAi(input: {
  apiKey: string
  prompt: string
  model: string
  jsonMode?: boolean
  fetchImpl?: typeof fetch
}): Promise<{ draft: MinutesDraft; markdown: string }> {
  const draft = await completeJsonWithRetry({
    completeChat: (messages, options) =>
      completeChatOpenAi({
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
