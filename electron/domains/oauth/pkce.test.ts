import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { codeChallenge, codeVerifier, oauthState } from './pkce'
import { openLoopback } from './loopback'

describe('shared oauth core', () => {
  it('generates RFC 7636 PKCE verifier, S256 challenge, and unique state', () => {
    const verifier = codeVerifier()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(codeChallenge(verifier)).toBe(createHash('sha256').update(verifier).digest('base64url'))
    expect(oauthState()).not.toBe(oauthState())
  })

  it('opens a 127.0.0.1 loopback callback server and resolves on matching state', async () => {
    const session = await openLoopback({
      expectedState: 'proxy-state-1234',
      timeoutMs: 2000,
      publicHost: '127.0.0.1'
    })
    try {
      expect(session.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      const res = await fetch(`${session.redirectUri}?code=auth-code-1&state=proxy-state-1234`)
      expect(res.status).toBe(200)
      await expect(session.result).resolves.toBe('auth-code-1')
    } finally {
      session.cancel()
    }
  })
})
