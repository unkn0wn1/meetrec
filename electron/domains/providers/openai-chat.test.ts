import { describe, expect, it } from 'vitest'
import { OPENAI_CHAT_URL } from './models'
import { completeMinutesOpenAi, isOpenAiReasoningModel, openAiChatRequestBody } from './openai-chat'

describe('OpenAI reasoning model guards', () => {
  it('detects o1, o3, o4, and gpt-5 prefixes as reasoning models', () => {
    for (const model of [
      'o1',
      'o1-mini',
      'o3',
      'o3-mini',
      'o4-mini',
      'gpt-5',
      'gpt-5-mini',
      'gpt-5.1'
    ]) {
      expect(isOpenAiReasoningModel(model)).toBe(true)
    }
    for (const model of ['gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'grok-4.5']) {
      expect(isOpenAiReasoningModel(model)).toBe(false)
    }
  })

  it('omits temperature and uses max_completion_tokens for reasoning models', async () => {
    let seenBody: Record<string, unknown> = {}
    let seenSignal: AbortSignal | null | undefined

    await completeMinutesOpenAi({
      apiKey: 'sk-test',
      prompt: 'Summarize this meeting',
      model: 'o4-mini',
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe(OPENAI_CHAT_URL)
        seenSignal = init?.signal
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    topic: 'Roadmap',
                    summary: 'Aligned on Q4 goals.',
                    decisions: ['Ship PR 1.3'],
                    actionItems: []
                  })
                }
              }
            ]
          }),
          { status: 200 }
        )
      }) as typeof fetch
    })

    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(seenBody.model).toBe('o4-mini')
    expect('temperature' in seenBody).toBe(false)
    expect('max_tokens' in seenBody).toBe(false)
    expect(seenBody.max_completion_tokens).toBeGreaterThan(0)
  })

  it('sends temperature for standard chat models and max_tokens when requested', () => {
    expect(
      openAiChatRequestBody('gpt-4.1-mini', [{ role: 'user', content: 'hi' }], {
        temperature: 0.2,
        maxTokens: 100
      })
    ).toEqual({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.2,
      max_tokens: 100
    })

    expect(
      openAiChatRequestBody('gpt-5-mini', [{ role: 'user', content: 'hi' }], {
        temperature: 0.2,
        maxTokens: 100
      })
    ).toEqual({
      model: 'gpt-5-mini',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 100
    })
  })
})
