import { shortTokenError } from '../calendar/redact'
import type { ProxyOAuthTokenSet } from '../settings/secret-codec'
import type { SecretStore } from '../settings/secret-store'
import {
  OAUTH_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  fetchWithUnauthorizedRetry,
  isRetryableStatus
} from './http-retry'
import { createProxyFetch, type ProxyHttpOptions } from './proxy-http'
import { validateProxyEndpointUrl, validateProxyUrl } from './proxy-url'

export const PROXY_CLIENT_ID = 'meetrec-desktop'
export const PROXY_REFRESH_SKEW_MS = 60_000
export const PROXY_OAUTH_TIMEOUT_MS = 300_000

export interface ProxyValidation {
  ok: boolean
  message: string
  transient?: boolean
}

export function proxyAccessNeedsRefresh(
  tokens: Pick<ProxyOAuthTokenSet, 'expiresAt'>,
  now = Date.now()
): boolean {
  return tokens.expiresAt <= now + PROXY_REFRESH_SKEW_MS
}

export function buildProxyAuthorizeUrl(input: {
  authorizationEndpoint: string
  expectedOrigin: string
  redirectUri: string
  codeChallenge: string
  state: string
  isPackaged?: boolean
  env?: NodeJS.ProcessEnv
}): string {
  const endpoint = validateProxyEndpointUrl(input.authorizationEndpoint, input.expectedOrigin, {
    isPackaged: input.isPackaged,
    env: input.env
  })
  const url = new URL(endpoint)
  url.searchParams.set('client_id', PROXY_CLIENT_ID)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', input.state)
  return url.toString()
}

export async function exchangeProxyCode(input: {
  tokenEndpoint: string
  expectedOrigin: string
  code: string
  redirectUri: string
  codeVerifier: string
  now?: number
  fetchImpl?: typeof fetch
  httpOptions?: ProxyHttpOptions
}): Promise<ProxyOAuthTokenSet> {
  const endpoint = validateProxyEndpointUrl(input.tokenEndpoint, input.expectedOrigin, {
    isPackaged: input.httpOptions?.isPackaged,
    env: input.httpOptions?.env
  })
  const fetchImpl = input.fetchImpl ?? createProxyFetch(input.httpOptions)
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: PROXY_CLIENT_ID,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier
  })
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body,
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
  })
  const payload = await safeReadJson(response)
  if (!response.ok) {
    throw new Error(shortTokenError(payload, `Organization sign-in failed (${response.status}).`))
  }
  return parseProxyTokenResponse(payload, input.now ?? Date.now())
}

export async function refreshProxyTokens(input: {
  tokenEndpoint: string
  expectedOrigin: string
  refreshToken: string
  fallbackEmail?: string | null
  fallbackName?: string | null
  now?: number
  fetchImpl?: typeof fetch
  httpOptions?: ProxyHttpOptions
}): Promise<ProxyOAuthTokenSet> {
  const endpoint = validateProxyEndpointUrl(input.tokenEndpoint, input.expectedOrigin, {
    isPackaged: input.httpOptions?.isPackaged,
    env: input.httpOptions?.env
  })
  const fetchImpl = input.fetchImpl ?? createProxyFetch(input.httpOptions)
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: PROXY_CLIENT_ID,
    refresh_token: input.refreshToken
  })
  // Single attempt only: rotating refresh tokens must never replay a previously submitted token.
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body,
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
  })
  const payload = await safeReadJson(response)
  if (!response.ok) {
    throw new Error(
      shortTokenError(
        payload,
        'Your organization proxy session expired. Sign in again in Settings.'
      )
    )
  }
  const parsed = parseProxyTokenResponse(payload, input.now ?? Date.now())
  return {
    ...parsed,
    accountEmail: parsed.accountEmail ?? input.fallbackEmail ?? null,
    accountName: parsed.accountName ?? input.fallbackName ?? null
  }
}

export async function revokeProxyToken(input: {
  revokeEndpoint: string
  expectedOrigin: string
  token: string
  fetchImpl?: typeof fetch
  httpOptions?: ProxyHttpOptions
}): Promise<void> {
  const endpoint = validateProxyEndpointUrl(input.revokeEndpoint, input.expectedOrigin, {
    isPackaged: input.httpOptions?.isPackaged,
    env: input.httpOptions?.env
  })
  const fetchImpl = input.fetchImpl ?? createProxyFetch(input.httpOptions)
  const body = new URLSearchParams({
    client_id: PROXY_CLIENT_ID,
    token: input.token
  })
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS)
  })
  await response.body?.cancel().catch(() => undefined)
}

export async function validateProxySession(input: {
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
  httpOptions?: ProxyHttpOptions
  onUnauthorized?: (failedToken: string) => Promise<string | null>
}): Promise<ProxyValidation> {
  const token = input.token.trim()
  if (!token) return { ok: false, message: 'Not signed in to the organization proxy.' }
  let origin: string
  try {
    origin = validateProxyUrl(input.baseUrl, {
      isPackaged: input.httpOptions?.isPackaged,
      env: input.httpOptions?.env
    })
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid organization proxy URL.'
    }
  }
  const fetchImpl = input.fetchImpl ?? createProxyFetch(input.httpOptions)
  try {
    const { response } = await fetchWithUnauthorizedRetry({
      url: `${origin}/v1/models`,
      token,
      buildInit: (activeToken) => ({
        method: 'GET',
        headers: { Authorization: `Bearer ${activeToken}` }
      }),
      retryOptions: { fetchImpl, timeoutMs: PROBE_TIMEOUT_MS },
      onUnauthorized: input.onUnauthorized
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.ok) return { ok: true, message: 'Connected to organization proxy.' }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        message: 'Organization proxy session expired. Sign in again in Settings.'
      }
    }
    const transient = isRetryableStatus(response.status) || response.status >= 500
    return {
      ok: false,
      message: `Organization proxy check failed (${response.status}).`,
      transient
    }
  } catch {
    return {
      ok: false,
      message: 'Could not reach the organization proxy.',
      transient: true
    }
  }
}

/**
 * Serializes and deduplicates proxy refresh_token rotations so concurrent 401s
 * never race and trigger proxy session-family reuse revocation.
 */
export class ProxyRefreshCoordinator {
  private inflight: Promise<ProxyOAuthTokenSet> | null = null

  async ensureFresh(input: {
    secrets: SecretStore
    baseUrl: string
    tokenEndpoint: string
    failedAccessToken?: string
    forceRefresh?: boolean
    now?: () => number
    fetchImpl?: typeof fetch
    httpOptions?: ProxyHttpOptions
  }): Promise<ProxyOAuthTokenSet | null> {
    const nowFn = input.now ?? Date.now
    const current = await input.secrets.readProxyOAuth()
    if (!current) return null

    const needsRefresh =
      input.forceRefresh === true ||
      (input.failedAccessToken !== undefined && current.accessToken === input.failedAccessToken) ||
      proxyAccessNeedsRefresh(current, nowFn())

    if (!needsRefresh) return current

    if (this.inflight) {
      return this.inflight
    }

    const job = (async (): Promise<ProxyOAuthTokenSet> => {
      // Re-check inside serialized execution in case another caller just rotated.
      const latest = await input.secrets.readProxyOAuth()
      if (!latest) {
        throw new Error('Your organization proxy session expired. Sign in again in Settings.')
      }
      if (
        input.failedAccessToken !== undefined &&
        latest.accessToken !== input.failedAccessToken &&
        !proxyAccessNeedsRefresh(latest, nowFn())
      ) {
        return latest
      }
      if (
        !input.forceRefresh &&
        input.failedAccessToken === undefined &&
        !proxyAccessNeedsRefresh(latest, nowFn())
      ) {
        return latest
      }

      const rotated = await refreshProxyTokens({
        tokenEndpoint: input.tokenEndpoint,
        expectedOrigin: input.baseUrl,
        refreshToken: latest.refreshToken,
        fallbackEmail: latest.accountEmail,
        fallbackName: latest.accountName,
        now: nowFn(),
        fetchImpl: input.fetchImpl,
        httpOptions: input.httpOptions
      })
      await input.secrets.writeProxyOAuth(rotated)
      return rotated
    })().finally(() => {
      this.inflight = null
    })

    this.inflight = job
    return job
  }
}

function parseProxyTokenResponse(payload: unknown, nowMs: number): ProxyOAuthTokenSet {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Organization proxy returned an invalid token response.')
  }
  const rec = payload as Record<string, unknown>
  const accessToken = typeof rec.access_token === 'string' ? rec.access_token.trim() : ''
  const refreshToken = typeof rec.refresh_token === 'string' ? rec.refresh_token.trim() : ''
  if (!accessToken || !refreshToken) {
    throw new Error('Organization proxy did not return access and refresh tokens.')
  }
  const expiresIn =
    typeof rec.expires_in === 'number' && Number.isFinite(rec.expires_in) && rec.expires_in > 0
      ? rec.expires_in
      : 1800
  const user =
    rec.user && typeof rec.user === 'object' && !Array.isArray(rec.user)
      ? (rec.user as Record<string, unknown>)
      : null
  const accountEmail =
    user && typeof user.email === 'string' && user.email.trim() ? user.email.trim() : null
  const accountName =
    user && typeof user.name === 'string' && user.name.trim() ? user.name.trim() : null

  return {
    accessToken,
    refreshToken,
    expiresAt: nowMs + Math.round(expiresIn * 1000),
    accountEmail,
    accountName
  }
}

async function safeReadJson(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}
