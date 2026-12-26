import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { loadConfig, type ProxyConfig } from '../config.js'
import type { OperationalLogRecord } from '../quota.js'
import { createProxyServer, type ProxyServerInstance } from '../server.js'
import { randomToken, sha256Base64Url } from '../tokens.js'

export const TEST_ISSUER = 'https://idp.example.test'
export const TEST_SIGNING_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef'
export const TEST_OPENAI_KEY = 'sk-test-openai-secret-key-999999'
export const TEST_XAI_KEY = 'xai-test-xai-secret-key-888888'
export const TEST_GEMINI_KEY = 'AIzaSyTestGeminiSecretKey777777777'
export const TEST_OIDC_SECRET = 'oidc-client-secret-777777'

export interface MockIdp {
  issuer: string
  kid: string
  privateKey: KeyObject
  publicJwk: Record<string, unknown>
  nextClaims: Record<string, unknown>
  lastTokenRequestBody: URLSearchParams | null
  signIdToken: (claims: Record<string, unknown>) => string
  handleFetch: (url: string, init?: RequestInit) => Promise<Response> | null
}

export function createMockIdp(initialClaims?: Record<string, unknown>): MockIdp {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = 'test-key-1'
  const publicJwk = {
    ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid,
    use: 'sig',
    alg: 'RS256'
  }

  const state: MockIdp = {
    issuer: TEST_ISSUER,
    kid,
    privateKey,
    publicJwk,
    nextClaims: {
      sub: 'user-123',
      email: 'alice@animalaidunlimited.org',
      email_verified: true,
      hd: 'animalaidunlimited.org',
      name: 'Alice Rescue',
      ...initialClaims
    },
    lastTokenRequestBody: null,
    signIdToken: (claims: Record<string, unknown>) => signRs256Jwt(claims, privateKey, kid),
    handleFetch: (url: string, init?: RequestInit) => {
      if (url === `${TEST_ISSUER}/.well-known/openid-configuration`) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              issuer: TEST_ISSUER,
              authorization_endpoint: `${TEST_ISSUER}/authorize`,
              token_endpoint: `${TEST_ISSUER}/token`,
              jwks_uri: `${TEST_ISSUER}/jwks`,
              userinfo_endpoint: `${TEST_ISSUER}/userinfo`
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      if (url === `${TEST_ISSUER}/jwks`) {
        return Promise.resolve(
          new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        )
      }
      if (url === `${TEST_ISSUER}/token`) {
        const bodyText = typeof init?.body === 'string' ? init.body : ''
        state.lastTokenRequestBody = new URLSearchParams(bodyText)
        const nowSec = Math.floor(Date.now() / 1000)
        const idToken = state.signIdToken({
          iss: TEST_ISSUER,
          aud: 'test-oidc-client',
          iat: nowSec,
          exp: nowSec + 300,
          ...state.nextClaims
        })
        return Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: 'idp-access-token',
              id_token: idToken,
              token_type: 'Bearer'
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      }
      return null
    }
  }
  return state
}

export function buildTestConfig(overrides: Record<string, string | undefined> = {}): ProxyConfig {
  const env: NodeJS.ProcessEnv = {
    MEETREC_PROXY_PUBLIC_BASE_URL: 'https://proxy.animalaidunlimited.org',
    MEETREC_PROXY_LISTEN_HOST: '127.0.0.1',
    MEETREC_PROXY_LISTEN_PORT: '0',
    MEETREC_PROXY_ORG_NAME: 'Animal Aid Unlimited',
    MEETREC_PROXY_TOKEN_SIGNING_SECRET: TEST_SIGNING_SECRET,
    MEETREC_PROXY_DATA_DIR: ':memory:',
    MEETREC_PROXY_IDP_PRESET: 'oidc',
    MEETREC_PROXY_OIDC_ISSUER: TEST_ISSUER,
    MEETREC_PROXY_OIDC_CLIENT_ID: 'test-oidc-client',
    MEETREC_PROXY_OIDC_CLIENT_SECRET: TEST_OIDC_SECRET,
    MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: 'animalaidunlimited.org',
    MEETREC_PROXY_GOOGLE_HD: 'animalaidunlimited.org',
    MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'openai',
    MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'openai',
    MEETREC_PROXY_OPENAI_API_KEY: TEST_OPENAI_KEY,
    MEETREC_PROXY_OPENAI_BASE_URL: 'https://api.openai.test',
    MEETREC_PROXY_XAI_API_KEY: TEST_XAI_KEY,
    MEETREC_PROXY_XAI_BASE_URL: 'https://api.xai.test',
    MEETREC_PROXY_GEMINI_API_KEY: TEST_GEMINI_KEY,
    MEETREC_PROXY_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.test',
    ...overrides
  }
  return loadConfig(env)
}

export async function startTestProxy(options?: {
  configOverrides?: Record<string, string | undefined>
  idpClaims?: Record<string, unknown>
  upstreamHandler?: (url: string, init?: RequestInit) => Promise<Response>
  now?: () => number
  maxInFlightPerUser?: number
  authorizeRateLimitPerMin?: number
  maxPendingAuthRequests?: number
}): Promise<{
  instance: ProxyServerInstance
  baseUrl: string
  idp: MockIdp
  logs: OperationalLogRecord[]
}> {
  const idp = createMockIdp(options?.idpClaims)
  const config = buildTestConfig(options?.configOverrides)
  const logs: OperationalLogRecord[] = []

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const idpResp = idp.handleFetch(url, init)
    if (idpResp) return await idpResp
    if (options?.upstreamHandler) return await options.upstreamHandler(url, init)
    throw new Error(`Unexpected outbound fetch in test: ${url}`)
  }

  const instance = createProxyServer({
    config,
    fetchImpl,
    logger: (rec) => logs.push(rec),
    now: options?.now,
    maxInFlightPerUser: options?.maxInFlightPerUser,
    authorizeRateLimitPerMin: options?.authorizeRateLimitPerMin,
    maxPendingAuthRequests: options?.maxPendingAuthRequests
  })
  const { baseUrl } = await instance.start()
  return { instance, baseUrl, idp, logs }
}

export async function completeOAuthLogin(input: {
  baseUrl: string
  idp: MockIdp
  redirectUri?: string
}): Promise<{
  accessToken: string
  refreshToken: string
  expiresIn: number
  user: { email: string; name: string }
  codeVerifier: string
}> {
  const redirectUri = input.redirectUri ?? 'http://127.0.0.1:43210/callback'
  const codeVerifier = randomToken(32)
  const codeChallenge = sha256Base64Url(codeVerifier)
  const clientState = randomToken(16)

  const authUrl = new URL(`${input.baseUrl}/oauth/authorize`)
  authUrl.searchParams.set('client_id', 'meetrec-desktop')
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('state', clientState)

  const authRes = await fetch(authUrl, { redirect: 'manual' })
  if (authRes.status !== 302) {
    throw new Error(`Expected 302 from /oauth/authorize, got ${authRes.status}`)
  }
  const idpRedirect = new URL(authRes.headers.get('location') ?? '')
  const idpState = idpRedirect.searchParams.get('state') ?? ''
  const idpNonce = idpRedirect.searchParams.get('nonce') ?? ''

  input.idp.nextClaims = { ...input.idp.nextClaims, nonce: idpNonce }

  const cbUrl = new URL(`${input.baseUrl}/oauth/callback`)
  cbUrl.searchParams.set('code', 'mock-idp-auth-code')
  cbUrl.searchParams.set('state', idpState)

  const cbRes = await fetch(cbUrl, { redirect: 'manual' })
  if (cbRes.status !== 302) {
    throw new Error(`Expected 302 from /oauth/callback, got ${cbRes.status}`)
  }
  const clientRedirect = new URL(cbRes.headers.get('location') ?? '')
  const code = clientRedirect.searchParams.get('code')
  if (!code) {
    throw new Error(
      `Expected code on client redirect, got error=${clientRedirect.searchParams.get('error')}`
    )
  }

  const tokenRes = await fetch(`${input.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'meetrec-desktop',
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier
    }).toString()
  })
  if (tokenRes.status !== 200) {
    throw new Error(`Expected 200 from /oauth/token, got ${tokenRes.status}`)
  }
  const body = (await tokenRes.json()) as {
    access_token: string
    refresh_token: string
    expires_in: number
    user: { email: string; name: string }
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresIn: body.expires_in,
    user: body.user,
    codeVerifier
  }
}

function signRs256Jwt(
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  kid: string
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }), 'utf8').toString(
    'base64url'
  )
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signingInput = `${headerB64}.${payloadB64}`
  const signature = sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey).toString(
    'base64url'
  )
  return `${signingInput}.${signature}`
}
