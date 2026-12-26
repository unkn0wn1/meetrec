import { afterEach, describe, expect, it } from 'vitest'
import { validateLoopbackRedirectUri } from '../auth.js'
import type { ProxyServerInstance } from '../server.js'
import { randomToken, sha256Base64Url } from '../tokens.js'
import { completeOAuthLogin, startTestProxy } from './test-helpers.js'

let active: ProxyServerInstance | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
})

describe('strict redirect_uri allowlist', () => {
  it('accepts only canonical http://127.0.0.1:<port>/callback with unprivileged ports 1024..65535', () => {
    expect(validateLoopbackRedirectUri('http://127.0.0.1:1024/callback')).toBe(true)
    expect(validateLoopbackRedirectUri('http://127.0.0.1:43210/callback')).toBe(true)
    expect(validateLoopbackRedirectUri('http://127.0.0.1:65535/callback')).toBe(true)
  })

  it.each([
    'https://evil.com/callback',
    'https://127.0.0.1:8080/callback',
    'http://localhost:8080/callback',
    'http://127.0.0.2:8080/callback',
    'http://[::1]:8080/callback',
    'http://127.0.0.1/callback',
    'http://127.0.0.1:22/callback',
    'http://127.0.0.1:80/callback',
    'http://127.0.0.1:443/callback',
    'http://127.0.0.1:1023/callback',
    'http://127.0.0.1:8080/other',
    'http://127.0.0.1:8080/callback/extra',
    'http://127.0.0.1:8080/callback?foo=bar',
    'http://127.0.0.1:8080/callback#frag',
    'http://user@127.0.0.1:8080/callback',
    'http://127.0.0.1@evil.com:8080/callback',
    'http://127.0.0.1:08080/callback',
    'http://127.0.0.1:70000/callback',
    'javascript:alert(1)'
  ])('rejects invalid redirect_uri: %s', (uri) => {
    expect(validateLoopbackRedirectUri(uri)).toBe(false)
  })

  it('rejects bad redirect_uri and plain PKCE at /oauth/authorize without redirecting', async () => {
    const started = await startTestProxy()
    active = started.instance

    const verifier = randomToken(32)
    const challenge = sha256Base64Url(verifier)

    const badRedirect = new URL(`${started.baseUrl}/oauth/authorize`)
    badRedirect.searchParams.set('client_id', 'meetrec-desktop')
    badRedirect.searchParams.set('response_type', 'code')
    badRedirect.searchParams.set('redirect_uri', 'https://evil.com/callback')
    badRedirect.searchParams.set('code_challenge', challenge)
    badRedirect.searchParams.set('code_challenge_method', 'S256')
    badRedirect.searchParams.set('state', 'client-state-12345')

    const res1 = await fetch(badRedirect, { redirect: 'manual' })
    expect(res1.status).toBe(400)
    expect(res1.headers.get('location')).toBeNull()

    const plainPkce = new URL(`${started.baseUrl}/oauth/authorize`)
    plainPkce.searchParams.set('client_id', 'meetrec-desktop')
    plainPkce.searchParams.set('response_type', 'code')
    plainPkce.searchParams.set('redirect_uri', 'http://127.0.0.1:43210/callback')
    plainPkce.searchParams.set('code_challenge', challenge)
    plainPkce.searchParams.set('code_challenge_method', 'plain')
    plainPkce.searchParams.set('state', 'client-state-12345')

    const res2 = await fetch(plainPkce, { redirect: 'manual' })
    expect(res2.status).toBe(400)
  })
})

describe('brokered OAuth PKCE flow, rotation, replay detection, and domain locks', () => {
  it('completes authorize -> callback -> token -> refresh rotation -> replay revocation -> revoke', async () => {
    const started = await startTestProxy()
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    expect(login.user).toEqual({
      email: 'alice@animalaidunlimited.org',
      name: 'Alice Rescue'
    })

    // Access token works against /v1/models
    const modelsRes1 = await fetch(`${started.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${login.accessToken}` }
    })
    expect(modelsRes1.status).toBe(200)

    // Rotate refresh token cleanly
    const refreshRes1 = await fetch(`${started.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'meetrec-desktop',
        refresh_token: login.refreshToken
      }).toString()
    })
    expect(refreshRes1.status).toBe(200)
    const rotated = (await refreshRes1.json()) as {
      access_token: string
      refresh_token: string
    }
    expect(rotated.refresh_token).not.toBe(login.refreshToken)

    // Replay the OLD refresh token -> must fail AND revoke the entire session family!
    const replayRes = await fetch(`${started.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'meetrec-desktop',
        refresh_token: login.refreshToken
      }).toString()
    })
    expect(replayRes.status).toBe(400)

    // Even the NEW rotated refresh token is now revoked!
    const afterReplayRefresh = await fetch(`${started.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'meetrec-desktop',
        refresh_token: rotated.refresh_token
      }).toString()
    })
    expect(afterReplayRefresh.status).toBe(400)

    // Previously issued access token is immediately rejected as revoked
    const modelsAfterReplay = await fetch(`${started.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${rotated.access_token}` }
    })
    expect(modelsAfterReplay.status).toBe(401)
  })

  it('revokes session cleanly on POST /oauth/revoke', async () => {
    const started = await startTestProxy()
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })

    const revokeRes = await fetch(`${started.baseUrl}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: login.refreshToken }).toString()
    })
    expect(revokeRes.status).toBe(200)

    const modelsRes = await fetch(`${started.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${login.accessToken}` }
    })
    expect(modelsRes.status).toBe(401)
  })

  it('rejects wrong PKCE verifier and single-use auth code replay', async () => {
    const started = await startTestProxy()
    active = started.instance

    const redirectUri = 'http://127.0.0.1:43210/callback'
    const verifier = randomToken(32)
    const challenge = sha256Base64Url(verifier)
    const clientState = randomToken(16)

    const authUrl = new URL(`${started.baseUrl}/oauth/authorize`)
    authUrl.searchParams.set('client_id', 'meetrec-desktop')
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', clientState)

    const authRes = await fetch(authUrl, { redirect: 'manual' })
    const idpRedirect = new URL(authRes.headers.get('location') ?? '')
    expect(idpRedirect.searchParams.get('hd')).toBe('animalaidunlimited.org')

    started.idp.nextClaims = {
      ...started.idp.nextClaims,
      nonce: idpRedirect.searchParams.get('nonce')
    }
    const cbRes = await fetch(
      `${started.baseUrl}/oauth/callback?code=idp-code&state=${encodeURIComponent(
        idpRedirect.searchParams.get('state') ?? ''
      )}`,
      { redirect: 'manual' }
    )
    const clientRedirect = new URL(cbRes.headers.get('location') ?? '')
    const code = clientRedirect.searchParams.get('code') ?? ''

    // Wrong verifier consumes the single-use code and rejects
    const badVerifierRes = await fetch(`${started.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'meetrec-desktop',
        code,
        redirect_uri: redirectUri,
        code_verifier: randomToken(32)
      }).toString()
    })
    expect(badVerifierRes.status).toBe(400)

    // Reusing the same code even with the right verifier fails
    const replayCodeRes = await fetch(`${started.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'meetrec-desktop',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier
      }).toString()
    })
    expect(replayCodeRes.status).toBe(400)
  })

  it('rejects @gmail.com and email_verified=false accounts (fail-closed domain lock)', async () => {
    const cases: { label: string; claims: Record<string, unknown> }[] = [
      {
        label: 'wrong domain (@gmail.com)',
        claims: {
          email: 'outsider@gmail.com',
          email_verified: true,
          hd: 'gmail.com'
        }
      },
      {
        label: 'unverified email',
        claims: {
          email: 'alice@animalaidunlimited.org',
          email_verified: false,
          hd: 'animalaidunlimited.org'
        }
      },
      {
        label: 'missing hd claim when GOOGLE_HD is enforced',
        claims: {
          email: 'alice@animalaidunlimited.org',
          email_verified: true,
          hd: undefined
        }
      }
    ]

    for (const testCase of cases) {
      const started = await startTestProxy({ idpClaims: testCase.claims })
      active = started.instance

      const redirectUri = 'http://127.0.0.1:43211/callback'
      const verifier = randomToken(32)
      const challenge = sha256Base64Url(verifier)
      const authUrl = new URL(`${started.baseUrl}/oauth/authorize`)
      authUrl.searchParams.set('client_id', 'meetrec-desktop')
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('code_challenge', challenge)
      authUrl.searchParams.set('code_challenge_method', 'S256')
      authUrl.searchParams.set('state', 'state-check-1234')

      const authRes = await fetch(authUrl, { redirect: 'manual' })
      const idpRedirect = new URL(authRes.headers.get('location') ?? '')
      started.idp.nextClaims = {
        ...started.idp.nextClaims,
        nonce: idpRedirect.searchParams.get('nonce')
      }

      const cbRes = await fetch(
        `${started.baseUrl}/oauth/callback?code=idp-code&state=${encodeURIComponent(
          idpRedirect.searchParams.get('state') ?? ''
        )}`,
        { redirect: 'manual' }
      )
      expect(cbRes.status, testCase.label).toBe(302)
      const clientRedirect = new URL(cbRes.headers.get('location') ?? '')
      expect(clientRedirect.searchParams.get('error'), testCase.label).toBe('access_denied')
      expect(clientRedirect.searchParams.get('code'), testCase.label).toBeNull()

      await active.close()
      active = null
    }
  })
})
