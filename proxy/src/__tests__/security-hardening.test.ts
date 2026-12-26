import { afterEach, describe, expect, it } from 'vitest'
import { OidcAccessDeniedError, OidcClient, authorizeOidcIdentity } from '../oidc.js'
import type { ProxyServerInstance } from '../server.js'
import { randomToken, sha256Base64Url } from '../tokens.js'
import { buildTestConfig, completeOAuthLogin, startTestProxy } from './test-helpers.js'

let active: ProxyServerInstance | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
})

function buildAuthorizeUrl(baseUrl: string): string {
  const url = new URL(`${baseUrl}/oauth/authorize`)
  url.searchParams.set('client_id', 'meetrec-desktop')
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', 'http://127.0.0.1:43210/callback')
  url.searchParams.set('code_challenge', sha256Base64Url(randomToken(32)))
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', randomToken(16))
  return url.toString()
}

describe('Major #1: atomic pre-flight quota & in-flight concurrency reservation', () => {
  it('allows exactly 1 of 5 concurrent chat requests when daily limit=1 (4 return 429, 1 upstream call)', async () => {
    let upstreamCalls = 0
    let releaseUpstream!: () => void
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve
    })

    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_USER_DAILY_CHAT_REQUESTS: '1',
        MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN: '50'
      },
      upstreamHandler: async () => {
        upstreamCalls += 1
        await upstreamGate
        return new Response(
          JSON.stringify({
            id: 'chat-burst',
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
    const body = JSON.stringify({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'user', content: 'burst test' }]
    })

    const pending = Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${started.baseUrl}/v1/chat/completions`, { method: 'POST', headers, body })
      )
    )

    // Let all 5 requests reach the server before releasing the single upstream call.
    await new Promise((r) => setTimeout(r, 40))
    releaseUpstream()

    const responses = await pending
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b)
    expect(statuses).toEqual([200, 429, 429, 429, 429])
    expect(upstreamCalls).toBe(1)
  })

  it('enforces bounded per-user in-flight concurrency and releases slots after completion or upstream error', async () => {
    let releaseUpstream!: () => void
    let upstreamCalls = 0
    let failFirst = false
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve
    })

    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_USER_DAILY_CHAT_REQUESTS: '10',
        MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN: '50'
      },
      maxInFlightPerUser: 2,
      upstreamHandler: async () => {
        upstreamCalls += 1
        if (failFirst) {
          throw new Error('upstream network down')
        }
        await upstreamGate
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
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
    const body = JSON.stringify({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'user', content: 'concurrency test' }]
    })

    const burst = Promise.all(
      Array.from({ length: 4 }, () =>
        fetch(`${started.baseUrl}/v1/chat/completions`, { method: 'POST', headers, body })
      )
    )
    await new Promise((r) => setTimeout(r, 40))
    releaseUpstream()

    const results = await burst
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 200, 429, 429])
    expect(upstreamCalls).toBe(2)

    // Slots released in finally: upstream error returns 502 and does not leak slot or burn quota.
    failFirst = true
    const errRes = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body
    })
    expect(errRes.status).toBe(502)

    failFirst = false
    const afterRes = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body
    })
    expect(afterRes.status).toBe(200)
  })
})

describe('Major #2: /oauth/authorize per-IP rate limit and auth_requests table cap', () => {
  it('returns 429 when per-IP authorize rate limit is exceeded even if leftmost X-Forwarded-For is spoofed', async () => {
    const started = await startTestProxy({
      authorizeRateLimitPerMin: 3,
      maxPendingAuthRequests: 100
    })
    active = started.instance

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(buildAuthorizeUrl(started.baseUrl), {
        redirect: 'manual',
        headers: { 'X-Forwarded-For': `10.0.0.${i}, 203.0.113.9` }
      })
      expect(res.status).toBe(302)
    }

    // 4th request from same rightmost peer IP (203.0.113.9) with spoofed leftmost IP -> 429
    const blocked = await fetch(buildAuthorizeUrl(started.baseUrl), {
      redirect: 'manual',
      headers: { 'X-Forwarded-For': '198.51.100.77, 203.0.113.9' }
    })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBeTruthy()
  })

  it('caps total outstanding auth_requests with 429 and recovers after expired rows are pruned', async () => {
    let nowMs = 1_700_000_000_000
    const started = await startTestProxy({
      authorizeRateLimitPerMin: 100,
      maxPendingAuthRequests: 3,
      now: () => nowMs
    })
    active = started.instance

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(buildAuthorizeUrl(started.baseUrl), { redirect: 'manual' })
      expect(res.status).toBe(302)
    }

    const capped = await fetch(buildAuthorizeUrl(started.baseUrl), { redirect: 'manual' })
    expect(capped.status).toBe(429)
    expect(capped.headers.get('retry-after')).toBe('60')

    // Advance past 5-minute TTL -> pruneExpired clears stale rows and new request succeeds.
    nowMs += 5 * 60 * 1000 + 1
    const recovered = await fetch(buildAuthorizeUrl(started.baseUrl), { redirect: 'manual' })
    expect(recovered.status).toBe(302)
  })
})

describe('Major #3 & Minor #3: Entra xms_edov verification and OIDC discovery issuer check', () => {
  it('accepts Entra ID xms_edov=1 and xms_edov=true and rejects missing/false verification claims', () => {
    const entraCfg = buildTestConfig({
      MEETREC_PROXY_IDP_PRESET: 'entra',
      MEETREC_PROXY_GOOGLE_HD: undefined,
      MEETREC_PROXY_OIDC_ISSUER: undefined,
      MEETREC_PROXY_ALLOWED_TENANT_ID: 'tenant-123',
      MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: 'example.org'
    })

    const withNum = authorizeOidcIdentity(
      {
        iss: entraCfg.oidc.issuer,
        sub: 'u1',
        email: 'alice@example.org',
        tid: 'tenant-123',
        xms_edov: 1
      },
      entraCfg.oidc
    )
    expect(withNum.email).toBe('alice@example.org')

    const withBool = authorizeOidcIdentity(
      {
        iss: entraCfg.oidc.issuer,
        sub: 'u2',
        email: 'bob@example.org',
        tid: 'tenant-123',
        xms_edov: true
      },
      entraCfg.oidc
    )
    expect(withBool.email).toBe('bob@example.org')

    // Missing both email_verified and xms_edov -> fail closed
    expect(() =>
      authorizeOidcIdentity(
        {
          iss: entraCfg.oidc.issuer,
          sub: 'u3',
          email: 'carol@example.org',
          tid: 'tenant-123'
        },
        entraCfg.oidc
      )
    ).toThrow(OidcAccessDeniedError)

    // xms_edov: 0 -> fail closed
    expect(() =>
      authorizeOidcIdentity(
        {
          iss: entraCfg.oidc.issuer,
          sub: 'u4',
          email: 'dave@example.org',
          tid: 'tenant-123',
          xms_edov: 0
        },
        entraCfg.oidc
      )
    ).toThrow(OidcAccessDeniedError)

    // Non-Entra preset must NOT accept xms_edov without email_verified=true
    const googleCfg = buildTestConfig({
      MEETREC_PROXY_IDP_PRESET: 'google',
      MEETREC_PROXY_OIDC_ISSUER: undefined,
      MEETREC_PROXY_GOOGLE_HD: 'animalaidunlimited.org',
      MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: 'animalaidunlimited.org'
    })
    expect(() =>
      authorizeOidcIdentity(
        {
          iss: googleCfg.oidc.issuer,
          sub: 'g1',
          email: 'eve@animalaidunlimited.org',
          hd: 'animalaidunlimited.org',
          xms_edov: 1
        },
        googleCfg.oidc
      )
    ).toThrow(OidcAccessDeniedError)
  })

  it('validates OIDC discovery issuer against configured issuer (including Entra {tenantid} template)', async () => {
    const entraCfg = buildTestConfig({
      MEETREC_PROXY_IDP_PRESET: 'entra',
      MEETREC_PROXY_GOOGLE_HD: undefined,
      MEETREC_PROXY_OIDC_ISSUER: undefined,
      MEETREC_PROXY_ALLOWED_TENANT_ID: 'tenant-abc',
      MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: 'example.org'
    })

    // Entra {tenantid} template matches allowedTenantId -> passes
    const matchingClient = new OidcClient({
      config: entraCfg.oidc,
      publicBaseUrl: entraCfg.publicBaseUrl,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
            authorization_endpoint:
              'https://login.microsoftonline.com/tenant-abc/oauth2/v2.0/authorize',
            token_endpoint: 'https://login.microsoftonline.com/tenant-abc/oauth2/v2.0/token',
            jwks_uri: 'https://login.microsoftonline.com/tenant-abc/discovery/v2.0/keys'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    })
    const doc = await matchingClient.getDiscovery()
    expect(doc.issuer).toBe('https://login.microsoftonline.com/{tenantid}/v2.0')

    // Mismatched discovery issuer -> rejected
    const badClient = new OidcClient({
      config: entraCfg.oidc,
      publicBaseUrl: entraCfg.publicBaseUrl,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            issuer: 'https://evil-idp.example.test',
            authorization_endpoint: 'https://evil-idp.example.test/authorize',
            token_endpoint: 'https://evil-idp.example.test/token',
            jwks_uri: 'https://evil-idp.example.test/jwks'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    })
    await expect(badClient.getDiscovery()).rejects.toThrow(/OIDC discovery issuer mismatch/i)
  })
})
