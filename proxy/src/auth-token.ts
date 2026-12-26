import type { IncomingMessage, ServerResponse } from 'node:http'
import { DESKTOP_CLIENT_ID, type AuthDeps } from './auth.js'
import {
  BadRequestError,
  PayloadTooLargeError,
  readFormOrJsonParams,
  sendJson,
  sendOAuthError
} from './http.js'
import {
  randomToken,
  sha256Hex,
  signAccessToken,
  verifyAccessToken,
  verifyPkceS256
} from './tokens.js'

export async function handleOAuthToken(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthDeps
): Promise<void> {
  if (req.method !== 'POST') {
    sendOAuthError(res, 405, 'invalid_request', 'Method not allowed.')
    return
  }

  let params: Record<string, string>
  try {
    params = await readFormOrJsonParams(req)
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendOAuthError(res, 413, 'invalid_request', err.message)
      return
    }
    if (err instanceof BadRequestError) {
      sendOAuthError(res, 400, 'invalid_request', err.message)
      return
    }
    sendOAuthError(res, 400, 'invalid_request', 'Unable to parse token request.')
    return
  }

  const grantType = params.grant_type ?? ''
  if (grantType === 'authorization_code') {
    handleAuthCodeGrant(params, res, deps)
    return
  }
  if (grantType === 'refresh_token') {
    handleRefreshTokenGrant(params, res, deps)
    return
  }
  sendOAuthError(res, 400, 'unsupported_grant_type', 'Unsupported grant_type.')
}

function handleAuthCodeGrant(
  params: Record<string, string>,
  res: ServerResponse,
  deps: AuthDeps
): void {
  const clientId = params.client_id ?? ''
  const code = params.code ?? ''
  const redirectUri = params.redirect_uri ?? ''
  const codeVerifier = params.code_verifier ?? ''

  if (clientId !== DESKTOP_CLIENT_ID) {
    sendOAuthError(res, 400, 'invalid_client', 'Unsupported client_id.')
    return
  }
  if (!code || !redirectUri || !codeVerifier) {
    sendOAuthError(res, 400, 'invalid_request', 'Missing required authorization_code parameters.')
    return
  }

  const nowMs = deps.now()
  const authCode = deps.store.consumeAuthCode(sha256Hex(code), nowMs)
  if (!authCode) {
    sendOAuthError(
      res,
      400,
      'invalid_grant',
      'Invalid, expired, or already used authorization code.'
    )
    return
  }

  if (authCode.clientRedirectUri !== redirectUri) {
    sendOAuthError(res, 400, 'invalid_grant', 'redirect_uri mismatch.')
    return
  }

  if (!verifyPkceS256(codeVerifier, authCode.clientCodeChallenge)) {
    sendOAuthError(res, 400, 'invalid_grant', 'PKCE code_verifier verification failed.')
    return
  }

  const sessionId = randomToken(24)
  const refreshToken = `mr_rt_${randomToken(32)}`
  const refreshExpiresAt = nowMs + deps.config.refreshTokenTtlDays * 86_400_000

  deps.store.createSessionWithRefreshToken({
    sessionId,
    userId: authCode.userId,
    email: authCode.userEmail,
    name: authCode.userName,
    refreshTokenHash: sha256Hex(refreshToken),
    createdAt: nowMs,
    refreshExpiresAt
  })

  const accessToken = signAccessToken(
    {
      iss: deps.config.publicBaseUrl,
      sub: authCode.userId,
      email: authCode.userEmail,
      name: authCode.userName,
      sid: sessionId
    },
    deps.config.tokenSigningSecret,
    deps.config.accessTokenTtlSec,
    nowMs
  )

  deps.logger({
    ts: new Date(nowMs).toISOString(),
    level: 'info',
    event: 'oauth_session_created',
    route: '/oauth/token',
    userId: authCode.userId,
    statusCode: 200
  })

  sendJson(
    res,
    200,
    {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: deps.config.accessTokenTtlSec,
      refresh_token: refreshToken,
      user: {
        email: authCode.userEmail,
        name: authCode.userName
      }
    },
    { 'Cache-Control': 'no-store', Pragma: 'no-cache' }
  )
}

function handleRefreshTokenGrant(
  params: Record<string, string>,
  res: ServerResponse,
  deps: AuthDeps
): void {
  const clientId = params.client_id
  if (clientId && clientId !== DESKTOP_CLIENT_ID) {
    sendOAuthError(res, 400, 'invalid_client', 'Unsupported client_id.')
    return
  }
  const refreshToken = params.refresh_token ?? ''
  if (!refreshToken) {
    sendOAuthError(res, 400, 'invalid_request', 'refresh_token is required.')
    return
  }

  const nowMs = deps.now()
  const tokenHash = sha256Hex(refreshToken)
  const record = deps.store.findRefreshToken(tokenHash)
  if (!record) {
    sendOAuthError(res, 400, 'invalid_grant', 'Invalid refresh token.')
    return
  }

  if (record.rotatedAt !== null || record.revokedAt !== null || record.session.revokedAt !== null) {
    deps.store.revokeSessionFamily(record.sessionId, nowMs)
    deps.logger({
      ts: new Date(nowMs).toISOString(),
      level: 'warn',
      event: 'refresh_token_reuse_detected',
      route: '/oauth/token',
      userId: record.session.userId,
      statusCode: 400,
      reason: 'session_family_revoked'
    })
    sendOAuthError(res, 400, 'invalid_grant', 'Refresh token has been revoked or reused.')
    return
  }

  if (record.expiresAt <= nowMs) {
    deps.store.revokeSessionFamily(record.sessionId, nowMs)
    sendOAuthError(res, 400, 'invalid_grant', 'Refresh token has expired.')
    return
  }

  const nextRefreshToken = `mr_rt_${randomToken(32)}`
  const rotated = deps.store.rotateRefreshToken({
    oldTokenHash: tokenHash,
    newTokenHash: sha256Hex(nextRefreshToken),
    sessionId: record.sessionId,
    nowMs,
    newExpiresAt: nowMs + deps.config.refreshTokenTtlDays * 86_400_000
  })

  if (!rotated) {
    deps.store.revokeSessionFamily(record.sessionId, nowMs)
    sendOAuthError(res, 400, 'invalid_grant', 'Refresh token replay detected.')
    return
  }

  const accessToken = signAccessToken(
    {
      iss: deps.config.publicBaseUrl,
      sub: record.session.userId,
      email: record.session.email,
      name: record.session.name,
      sid: record.sessionId
    },
    deps.config.tokenSigningSecret,
    deps.config.accessTokenTtlSec,
    nowMs
  )

  deps.logger({
    ts: new Date(nowMs).toISOString(),
    level: 'info',
    event: 'oauth_token_refreshed',
    route: '/oauth/token',
    userId: record.session.userId,
    statusCode: 200
  })

  sendJson(
    res,
    200,
    {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: deps.config.accessTokenTtlSec,
      refresh_token: nextRefreshToken,
      user: {
        email: record.session.email,
        name: record.session.name
      }
    },
    { 'Cache-Control': 'no-store', Pragma: 'no-cache' }
  )
}

export async function handleOAuthRevoke(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthDeps
): Promise<void> {
  if (req.method !== 'POST') {
    sendOAuthError(res, 405, 'invalid_request', 'Method not allowed.')
    return
  }

  let params: Record<string, string>
  try {
    params = await readFormOrJsonParams(req)
  } catch {
    sendOAuthError(res, 400, 'invalid_request', 'Unable to parse revoke request.')
    return
  }

  const token = params.token ?? ''
  const nowMs = deps.now()
  if (token) {
    const refreshRecord = deps.store.findRefreshToken(sha256Hex(token))
    if (refreshRecord) {
      deps.store.revokeSessionFamily(refreshRecord.sessionId, nowMs)
      deps.logger({
        ts: new Date(nowMs).toISOString(),
        level: 'info',
        event: 'oauth_session_revoked',
        route: '/oauth/revoke',
        userId: refreshRecord.session.userId,
        statusCode: 200
      })
    } else {
      const claims = verifyAccessToken(
        token,
        deps.config.tokenSigningSecret,
        deps.config.publicBaseUrl,
        nowMs
      )
      if (claims) {
        deps.store.revokeSessionFamily(claims.sid, nowMs)
        deps.logger({
          ts: new Date(nowMs).toISOString(),
          level: 'info',
          event: 'oauth_session_revoked',
          route: '/oauth/revoke',
          userId: claims.sub,
          statusCode: 200
        })
      }
    }
  }

  sendJson(res, 200, { ok: true }, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
}
