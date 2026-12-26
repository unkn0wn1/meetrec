import { describe, expect, it } from 'vitest'
import { chatErrorMessage, completeMinutes } from './xai-chat'

describe('xAI chat error handling', () => {
  it('reports credential rejection only on HTTP 401 and 403', () => {
    expect(chatErrorMessage(401, '{"error":"unauthorized"}')).toContain(
      'xAI rejected the credentials'
    )
    expect(chatErrorMessage(403, '{"error":"forbidden"}')).toContain('xAI rejected the credentials')
  })

  it('surfaces the sanitized API error message on HTTP 400 and 500', () => {
    const badRequest = chatErrorMessage(
      400,
      JSON.stringify({ error: { message: 'Context length exceeded' } })
    )
    expect(badRequest).not.toContain('rejected the credentials')
    expect(badRequest).toBe('Summary failed (400): Context length exceeded')

    const serverError = chatErrorMessage(500, JSON.stringify({ error: 'Upstream failure' }))
    expect(serverError).toBe('Summary failed (500): Upstream failure')
  })

  it('sends json_object response_format and falls back once on HTTP 400 rejection', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const result = await completeMinutes({
      apiKey: 'xai-test',
      prompt: 'Summarize this transcript.',
      model: 'grok-4.5',
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        bodies.push(body)
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'response_format json_object is not supported' } }),
            { status: 400 }
          )
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    overview: 'xAI fallback succeeded.',
                    topic: 'xAI Fallback',
                    decisions: ['Keep JSON mode optional'],
                    actions: [{ text: 'Verify xAI models', owner: 'Alice' }]
                  })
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
    expect(result.draft.topic).toBe('xAI Fallback')
    expect(result.draft.actions).toEqual([{ text: 'Verify xAI models', owner: 'Alice' }])
  })

  it('performs one corrective retry on malformed xAI response and fails cleanly if retry also fails', async () => {
    let calls = 0
    await expect(
      completeMinutes({
        apiKey: 'xai-test',
        prompt: 'Summarize',
        model: 'grok-4.5',
        fetchImpl: (async () => {
          calls += 1
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'Not JSON at all' } }] }),
            { status: 200 }
          )
        }) as typeof fetch
      })
    ).rejects.toThrow('The summary model did not return minutes JSON.')
    expect(calls).toBe(2)
  })
})
