import { minutesToMarkdown, parseMinutesJson, type MinutesDraft } from '../minutes/markdown'
import { CHAT_TIMEOUT_MS, fetchWithRetry } from './http-retry'
import { OPENAI_CHAT_URL } from './models'
import { openAiErrorMessage } from './openai-stt'
import { messageContent } from './xai-chat'

const REASONING_MODEL_RE = /^(o1|o3|o4|gpt-5)(?:$|[-\d.])/i
const REASONING_SUMMARY_MAX_TOKENS = 8192

export interface OpenAiChatMessage {
  role: 'system' | 'user'
  content: string
}

export function isOpenAiReasoningModel(model: string): boolean {
  return REASONING_MODEL_RE.test(model.trim())
}

export function openAiChatRequestBody(
  model: string,
  messages: OpenAiChatMessage[],
  options?: { temperature?: number; maxTokens?: number }
): Record<string, unknown> {
  if (isOpenAiReasoningModel(model)) {
    const body: Record<string, unknown> = { model, messages }
    if (options?.maxTokens !== undefined) {
      body.max_completion_tokens = options.maxTokens
    }
    return body
  }
  const body: Record<string, unknown> = { model, messages }
  if (options?.temperature !== undefined) body.temperature = options.temperature
  if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens
  return body
}

export async function completeMinutesOpenAi(input: {
  apiKey: string
  prompt: string
  model: string
  fetchImpl?: typeof fetch
}): Promise<{ draft: MinutesDraft; markdown: string }> {
  const messages: OpenAiChatMessage[] = [
    {
      role: 'system',
      content: 'You extract meeting minutes. Reply with a single JSON object and nothing else.'
    },
    { role: 'user', content: input.prompt }
  ]
  const payload = isOpenAiReasoningModel(input.model)
    ? openAiChatRequestBody(input.model, messages, { maxTokens: REASONING_SUMMARY_MAX_TOKENS })
    : openAiChatRequestBody(input.model, messages, { temperature: 0.2 })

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
  if (!response.ok) {
    throw new Error(openAiErrorMessage(response.status, raw, 'Summary'))
  }
  const draft = parseMinutesJson(messageContent(raw))
  if (!draft) {
    throw new Error('The summary model did not return minutes JSON.')
  }
  return { draft, markdown: minutesToMarkdown(draft) }
}
