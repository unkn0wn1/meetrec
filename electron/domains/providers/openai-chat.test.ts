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

  it('omits temperature, uses max_completion_tokens, and enables json_object response_format', async () => {
    let seenBody: Record<string, unknown> = {}
    let seenSignal: AbortSignal | null | undefined

    const result = await completeMinutesOpenAi({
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
    expect(seenBody.response_format).toEqual({ type: 'json_object' })
    expect(result.draft.overview).toBe('Aligned on Q4 goals.')
  })

  it('sends temperature for standard chat models and response_format when jsonMode is true', () => {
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
        maxTokens: 100,
        jsonMode: true
      })
    ).toEqual({
      model: 'gpt-5-mini',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 100,
      response_format: { type: 'json_object' }
    })
  })

  it('falls back once without response_format when OpenAI returns HTTP 400 rejecting response_format', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const result = await completeMinutesOpenAi({
      apiKey: 'sk-test',
      prompt: 'Summarize this meeting',
      model: 'o1-mini',
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        bodies.push(body)
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Invalid parameter: 'response_format' of type 'json_object' is not supported with this model."
              }
            }),
            { status: 400 }
          )
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '```json\n{"overview":"Fallback worked.","topic":"Fallback","decisions":[],"actions":[]}\n```'
                }
              }
            ]
          }),
          { status: 200 }
        )
      }) as typeof fetch
    })

    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.response_format).toEqual({ type: 'json_object' })
    expect('response_format' in (bodies[1] ?? {})).toBe(false)
    expect(result.draft.topic).toBe('Fallback')
  })

  it('does not fall back on unrelated HTTP 400 errors', async () => {
    let calls = 0
    await expect(
      completeMinutesOpenAi({
        apiKey: 'sk-test',
        prompt: 'Summarize',
        model: 'gpt-4.1-mini',
        fetchImpl: (async () => {
          calls += 1
          return new Response(JSON.stringify({ error: { message: 'Context length exceeded' } }), {
            status: 400
          })
        }) as typeof fetch
      })
    ).rejects.toThrow('Context length exceeded')
    expect(calls).toBe(1)
  })

  it('performs one corrective retry when OpenAI returns non-JSON text', async () => {
    const seenMessages: Array<Array<{ role: string; content: string }>> = []
    const result = await completeMinutesOpenAi({
      apiKey: 'sk-test',
      prompt: 'Summarize',
      model: 'gpt-4.1-mini',
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>
        }
        seenMessages.push(body.messages)
        const content =
          seenMessages.length === 1
            ? 'Here is a prose summary without JSON.'
            : JSON.stringify({
                overview: 'Fixed JSON on retry.',
                topic: 'Recovered',
                decisions: ['Ship it'],
                actions: []
              })
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200
        })
      }) as typeof fetch
    })

    expect(seenMessages).toHaveLength(2)
    expect(seenMessages[1]?.at(-1)?.content).toContain('valid JSON')
    expect(result.draft.topic).toBe('Recovered')
  })
})
