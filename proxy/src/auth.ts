import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ProxyConfig } from './config.js'
import { sendOAuthError, sendRedirect } from './http.js'
import { OidcAccessDeniedError, type OidcClient } from './oidc.js'
import type { LoggerFn } from './quota.js'
import { extractClientIp, type IpRateLimiter } from './rate-limit.js'
import type { ProxyStore } from './store.js'
import { isValidCodeChallenge, randomToken, sha256Base64Url, sha256Hex } from './tokens.js'

export { handleOAuthRevoke, handleOAuthToken } from './auth-token.js'

export const DESKTOP_CLIENT_ID = 'meetrec-desktop'
export const DEFAULT_MAX_PENDING_AUTH_REQUESTS = 1000
const AUTH_REQUEST_TTL_MS = 5 * 60 * 1000
const AUTH_CODE_TTL_MS = 60 * 1000

export interface AuthDeps {
  config: ProxyConfig
  store: ProxyStore
  oidc: OidcClient
  logger: LoggerFn
  now: () => number
  authorizeRateLimiter: IpRateLimiter
  maxPendingAuthRequests: number
}

/**
 * Strictly allows ONLY `http://127.0.0.1:<port>/callback` with no userinfo,
 * query string, fragment, or extra path segments.
 */
export function validateLoopbackRedirectUri(raw: string): boolean {
  if (!raw || raw.includes('@') || raw.includes('\\') || /\s/.test(raw)) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.hostname !== '127.0.0.1') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (!/^\d{1,5}$/.test(parsed.port)) return false
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false
  if (parsed.pathname !== '/callback') return false
  if (parsed.search !== '' || parsed.hash !== '') return false
  return raw === `http://127.0.0.1:${port}/callback`
}

export async function handleOAuthAuthorize(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AuthDeps
): Promise<void> {
  if (req.method !== 'GET') {
    sendOAuthError(res, 405, 'invalid_request', 'Method not allowed.')
    return
  }

  const nowMs = deps.now()
  const clientIp = extractClientIp(req)
  const rateLimit = deps.authorizeRateLimiter.consume(clientIp, nowMs)
  if (!rateLimit.allowed) {
    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'warn',
      event: 'oauth_authorize_rate_limited',
      route: '/oauth/authorize',
      statusCode: 429,
      reason: 'ip_rate_limit'
    })
    sendOAuthError(
      res,
      429,
      'temporarily_unavailable',
      'Too many authorization attempts. Please try again shortly.',
      { 'Retry-After': String(rateLimit.retryAfterSec ?? 60) }
    )
    return
  }

  const clientId = url.searchParams.get('client_id') ?? ''
  const responseType = url.searchParams.get('response_type') ?? ''
  const redirectUri = url.searchParams.get('redirect_uri') ?? ''
  const codeChallenge = url.searchParams.get('code_challenge') ?? ''
  const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? ''
  const clientState = url.searchParams.get('state') ?? ''

  if (clientId !== DESKTOP_CLIENT_ID) {
    sendOAuthError(res, 400, 'invalid_client', 'Unsupported client_id.')
    return
  }
  if (responseType !== 'code') {
    sendOAuthError(res, 400, 'unsupported_response_type', 'response_type must be code.')
    return
  }
  if (!validateLoopbackRedirectUri(redirectUri)) {
    sendOAuthError(
      res,
      400,
      'invalid_request',
      'redirect_uri must be http://127.0.0.1:<port>/callback.'
    )
    return
  }
  if (codeChallengeMethod !== 'S256' || !isValidCodeChallenge(codeChallenge)) {
    sendOAuthError(res, 400, 'invalid_request', 'PKCE S256 code_challenge is required.')
    return
  }
  if (clientState.length < 8 || clientState.length > 512) {
    sendOAuthError(res, 400, 'invalid_request', 'A valid state parameter is required.')
    return
  }

  deps.store.pruneExpired(nowMs)

  const idpState = randomToken(32)
  const idpNonce = randomToken(32)
  const idpCodeVerifier = randomToken(32)
  const idpCodeChallenge = sha256Base64Url(idpCodeVerifier)

  const saved = deps.store.saveAuthRequestIfUnderCap(
    {
      idpState,
      idpNonce,
      idpCodeVerifier,
      clientRedirectUri: redirectUri,
      clientState,
      clientCodeChallenge: codeChallenge,
      expiresAt: nowMs + AUTH_REQUEST_TTL_MS
    },
    nowMs,
    deps.maxPendingAuthRequests
  )
  if (!saved) {
    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'warn',
      event: 'oauth_authorize_capacity_exceeded',
      route: '/oauth/authorize',
      statusCode: 429,
      reason: 'auth_requests_cap'
    })
    sendOAuthError(
      res,
      429,
      'temporarily_unavailable',
      'Too many pending authorization requests. Please try again shortly.',
      { 'Retry-After': '60' }
    )
    return
  }

  try {
    const idpUrl = await deps.oidc.buildAuthorizationUrl({
      state: idpState,
      nonce: idpNonce,
      codeChallenge: idpCodeChallenge
    })
    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'info',
      event: 'oauth_authorize_redirect',
      route: '/oauth/authorize',
      statusCode: 302
    })
    sendRedirect(res, idpUrl)
  } catch {
    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'error',
      event: 'oauth_discovery_failed',
      route: '/oauth/authorize',
      statusCode: 502,
      reason: 'idp_discovery_error'
    })
    sendOAuthError(res, 502, 'server_error', 'Identity provider configuration could not be loaded.')
  }
}

export async function handleOAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AuthDeps
): Promise<void> {
  if (req.method !== 'GET') {
    sendOAuthError(res, 405, 'invalid_request', 'Method not allowed.')
    return
  }

  const idpState = url.searchParams.get('state') ?? ''
  const idpCode = url.searchParams.get('code') ?? ''
  const idpError = url.searchParams.get('error') ?? ''
  const nowMs = deps.now()

  if (!idpState) {
    sendOAuthError(res, 400, 'invalid_request', 'Missing state parameter.')
    return
  }

  const authReq = deps.store.consumeAuthRequest(idpState, nowMs)
  if (!authReq) {
    sendOAuthError(res, 400, 'invalid_request', 'Invalid or expired authorization state.')
    return
  }

  if (idpError || !idpCode) {
    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'warn',
      event: 'oauth_idp_denied',
      route: '/oauth/callback',
      statusCode: 302,
      reason: 'idp_error'
    })
    sendRedirect(
      res,
      buildClientRedirect(authReq.clientRedirectUri, {
        error: 'access_denied',
        error_description: 'Sign-in was canceled or denied by the identity provider.',
        state: authReq.clientState
      })
    )
    return
  }

  try {
    const identity = await deps.oidc.exchangeAndVerifyCode({
      code: idpCode,
      codeVerifier: authReq.idpCodeVerifier,
      expectedNonce: authReq.idpNonce
    })

    const rawCode = randomToken(32)
    deps.store.saveAuthCode({
      codeHash: sha256Hex(rawCode),
      clientRedirectUri: authReq.clientRedirectUri,
      clientCodeChallenge: authReq.clientCodeChallenge,
      userId: identity.userId,
      userEmail: identity.email,
      userName: identity.name,
      expiresAt: nowMs + AUTH_CODE_TTL_MS
    })

    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'info',
      event: 'oauth_code_issued',
      route: '/oauth/callback',
      userId: identity.userId,
      statusCode: 302
    })

    sendRedirect(
      res,
      buildClientRedirect(authReq.clientRedirectUri, {
        code: rawCode,
        state: authReq.clientState
      })
    )
  } catch (err) {
    if (err instanceof OidcAccessDeniedError) {
      deps.logger({
        ts: new Date(nowMs).toISOString(),
        level: 'warn',
        event: 'oauth_identity_denied',
        route: '/oauth/callback',
        statusCode: 302,
        reason: err.code
      })
      sendRedirect(
        res,
        buildClientRedirect(authReq.clientRedirectUri, {
          error: 'access_denied',
          error_description: err.message,
          state: authReq.clientState
        })
      )
      return
    }

    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'error',
      event: 'oauth_callback_failed',
      route: '/oauth/callback',
      statusCode: 302,
      reason: 'idp_exchange_failed'
    })
    sendRedirect(
      res,
      buildClientRedirect(authReq.clientRedirectUri, {
        error: 'server_error',
        error_description: 'Identity verification failed.',
        state: authReq.clientState
      })
    )
  }
}

function buildClientRedirect(baseUri: string, query: Record<string, string>): string {
  const url = new URL(baseUri)
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}
