import { describe, expect, it } from 'vitest'
import { redactLogText } from './redact'

describe('redactLogText', () => {
  it('scrubs word-boundary bare code= and state= params without scrubbing statusCode/exitCode', () => {
    const raw =
      'OAuth callback failed: code=4/0AfJohX_secret_code state=csrf_nonce_9988 statusCode=502 exitCode=1'
    const redacted = redactLogText(raw)
    expect(redacted).not.toContain('4/0AfJohX_secret_code')
    expect(redacted).not.toContain('csrf_nonce_9988')
    expect(redacted).toContain('code=[REDACTED]')
    expect(redacted).toContain('state=[REDACTED]')
    expect(redacted).toContain('statusCode=502')
    expect(redacted).toContain('exitCode=1')
  })

  it('scrubs unlabeled MeetRec proxy refresh tokens (mr_rt_...)', () => {
    const raw = 'Token refresh rejected for mr_rt_aBcDeFgHiJkLmNoPqRsTuVwXyZ.0123_45-67'
    const redacted = redactLogText(raw)
    expect(redacted).not.toContain('mr_rt_')
    expect(redacted).not.toContain('aBcDeFgHiJkLmNoPqRsTuVwXyZ')
    expect(redacted).toContain('[REDACTED_KEY]')
  })

  it('scrubs unlabeled Google refresh tokens (1//...)', () => {
    const raw = 'Google token exchange failed for 1//0gAbCdEfGhIjKlMnOpQrStUvWxYz-1234.56_78'
    const redacted = redactLogText(raw)
    expect(redacted).not.toContain('1//0gAbCdEfGhIjKlMnOpQrStUvWxYz')
    expect(redacted).toContain('[REDACTED_KEY]')
  })

  it('scrubs query params, Authorization headers, Bearer tokens, JWTs, and API keys', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abcdef1234567890',
      'https://127.0.0.1:4321/callback?code=qcode123&state=qstate456',
      'sk-proj-abc1234567890xyz xai-secret9876543210'
    ].join('\n')
    const redacted = redactLogText(raw)
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(redacted).not.toContain('qcode123')
    expect(redacted).not.toContain('qstate456')
    expect(redacted).not.toContain('sk-proj-abc1234567890xyz')
    expect(redacted).not.toContain('xai-secret9876543210')
  })
})
