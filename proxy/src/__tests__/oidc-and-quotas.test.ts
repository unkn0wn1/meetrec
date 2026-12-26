import { afterEach, describe, expect, it } from 'vitest'
import { OidcAccessDeniedError, authorizeOidcIdentity } from '../oidc.js'
import type { ProxyServerInstance } from '../server.js'
import {
  TEST_XAI_KEY,
  buildTestConfig,
  completeOAuthLogin,
  startTestProxy
} from './test-helpers.js'

let active: ProxyServerInstance | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
})

describe('OIDC identity policy unit checks', () => {
  it('enforces Entra ALLOWED_TENANT_ID and ALLOWED_EMAILS allowlists', () => {
    const cfg = buildTestConfig({
      MEETREC_PROXY_IDP_PRESET: 'entra',
      MEETREC_PROXY_GOOGLE_HD: undefined,
      MEETREC_PROXY_ALLOWED_TENANT_ID: 'tenant-good',
      MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: 'example.org',
      MEETREC_PROXY_ALLOWED_EMAILS: 'alice@example.org'
    })

    const ok = authorizeOidcIdentity(
      {
        iss: cfg.oidc.issuer,
        sub: 'sub-1',
        email: 'Alice@Example.org',
        email_verified: true,
        tid: 'tenant-good',
        name: 'Alice'
      },
      cfg.oidc
    )
    expect(ok).toEqual({
      userId: `${cfg.oidc.issuer}|sub-1`,
      email: 'alice@example.org',
      name: 'Alice'
    })

    expect(() =>
      authorizeOidcIdentity(
        {
          iss: cfg.oidc.issuer,
          sub: 'sub-1',
          email: 'alice@example.org',
          email_verified: true,
          tid: 'tenant-evil'
        },
        cfg.oidc
      )
    ).toThrow(OidcAccessDeniedError)

    expect(() =>
      authorizeOidcIdentity(
        {
          iss: cfg.oidc.issuer,
          sub: 'sub-2',
          email: 'bob@example.org',
          email_verified: true,
          tid: 'tenant-good'
        },
        cfg.oidc
      )
    ).toThrow(OidcAccessDeniedError)
  })
})

describe('xAI chat relay, STT quotas, rate limits, and upstream 401 mapping', () => {
  it('relays chat completions to xAI and maps upstream 401 to 502 without leaking keys', async () => {
    let call = 0
    let seenUrl = ''
    let seenAuth = ''

    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'xai',
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'xai'
      },
      upstreamHandler: async (url, init) => {
        call += 1
        seenUrl = url
        seenAuth = new Headers(init?.headers).get('authorization') ?? ''
        if (call === 2) {
          return new Response(JSON.stringify({ error: `Invalid key ${TEST_XAI_KEY}` }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          })
        }
        return new Response(
          JSON.stringify({
            id: 'xai-chat-1',
            choices: [{ message: { role: 'assistant', content: 'ok' } }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const headers = {
      Authorization: `Bearer ${login.accessToken}`,
      'Content-Type': 'application/json'
    }

    const res1 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'grok-4.5', messages: [{ role: 'user', content: 'hello' }] })
    })
    expect(res1.status).toBe(200)
    expect(seenUrl).toBe('https://api.xai.test/v1/chat/completions')
    expect(seenAuth).toBe(`Bearer ${TEST_XAI_KEY}`)

    // Upstream 401 must map to 502 and never leak XAI_API_KEY
    const res2 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'grok-4.5', messages: [{ role: 'user', content: 'hello' }] })
    })
    expect(res2.status).toBe(502)
    const raw2 = await res2.text()
    expect(raw2).not.toContain(TEST_XAI_KEY)
  })

  it('enforces per-user daily STT minutes quota and per-minute rate limit with 429', async () => {
    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_USER_DAILY_STT_MINUTES: '1',
        MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN: '5'
      },
      upstreamHandler: async () =>
        new Response(
          JSON.stringify({
            text: 'Short clip',
            duration: 58,
            segments: [{ speaker: 'A', start: 0, end: 58, text: 'Short clip' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })

    const makeForm = (): FormData => {
      const form = new FormData()
      form.append('model', 'gpt-4o-transcribe-diarize')
      form.append('file', new Blob([Buffer.alloc(1024, 1)], { type: 'audio/mpeg' }), 'c.mp3')
      return form
    }

    // First clip uses 0.97 min (under 1 min limit) -> 200
    const r1 = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: makeForm()
    })
    expect(r1.status).toBe(200)

    // Second clip pushes over 1 min daily budget -> 429
    const r2 = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: makeForm()
    })
    expect(r2.status).toBe(429)
    expect(r2.headers.get('retry-after')).toBeTruthy()
  })

  it('enforces per-user sliding-window rate limit', async () => {
    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN: '1',
        MEETREC_PROXY_USER_DAILY_CHAT_REQUESTS: '50'
      },
      upstreamHandler: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const headers = {
      Authorization: `Bearer ${login.accessToken}`,
      'Content-Type': 'application/json'
    }
    const payload = JSON.stringify({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'user', content: 'ping' }]
    })

    expect(
      (
        await fetch(`${started.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers,
          body: payload
        })
      ).status
    ).toBe(200)
    const rateLimited = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: payload
    })
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get('retry-after')).toBe('60')
  })
})
