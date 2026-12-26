import { describe, expect, it } from 'vitest'
import { chatErrorMessage } from './xai-chat'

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
})
