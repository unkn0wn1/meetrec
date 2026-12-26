import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  handleOAuthAuthorize,
  handleOAuthCallback,
  handleOAuthRevoke,
  handleOAuthToken,
  type AuthDeps
} from './auth.js'
import type { ProxyConfig } from './config.js'
import { extractBearerToken, sendJson, sendOpenAiError } from './http.js'
import type { QuotaCoordinator } from './quota.js'
import { handleChatCompletions, handleTranscriptions } from './routes-v1.js'
import type { ProxyStore } from './store.js'
import { verifyAccessToken, type AccessTokenClaims } from './tokens.js'

export interface RouteDeps extends AuthDeps {
  quota: QuotaCoordinator
  fetchImpl?: typeof fetch
}

export async function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RouteDeps
): Promise<void> {
  const url = parseRequestUrl(req, deps.config.publicBaseUrl)
  const pathname = url.pathname

  try {
    if (pathname === '/healthz') {
      handleHealthz(req, res, deps.config)
      return
    }
    if (pathname === '/.well-known/meetrec-proxy.json') {
      handleDiscovery(req, res, deps.config)
      return
    }
    if (pathname === '/oauth/authorize') {
      await handleOAuthAuthorize(req, res, url, deps)
      return
    }
    if (pathname === '/oauth/callback') {
      await handleOAuthCallback(req, res, url, deps)
      return
    }
    if (pathname === '/oauth/token') {
      await handleOAuthToken(req, res, deps)
      return
    }
    if (pathname === '/oauth/revoke') {
      await handleOAuthRevoke(req, res, deps)
      return
    }
    if (pathname === '/v1/models') {
      if (req.method !== 'GET') {
        sendOpenAiError(res, 405, 'Method not allowed.', 'invalid_request_error')
        return
      }
      const claims = authenticateRequest(req, res, deps)
      if (!claims) return
      handleModels(res, deps.config)
      return
    }
    if (pathname === '/v1/audio/transcriptions') {
      if (req.method !== 'POST') {
        sendOpenAiError(res, 405, 'Method not allowed.', 'invalid_request_error')
        return
      }
      const claims = authenticateRequest(req, res, deps)
      if (!claims) return
      await handleTranscriptions(req, res, claims, deps)
      return
    }
    if (pathname === '/v1/chat/completions') {
      if (req.method !== 'POST') {
        sendOpenAiError(res, 405, 'Method not allowed.', 'invalid_request_error')
        return
      }
      const claims = authenticateRequest(req, res, deps)
      if (!claims) return
      await handleChatCompletions(req, res, claims, deps)
      return
    }

    sendOpenAiError(res, 404, 'Not found.', 'invalid_request_error')
  } catch {
    deps.logger({
      ts: new Date(deps.now()).toISOString(),
      level: 'error',
      event: 'unhandled_request_error',
      route: pathname,
      statusCode: 500,
      reason: 'internal_error'
    })
    if (!res.headersSent) {
      sendOpenAiError(res, 500, 'Internal server error.', 'server_error')
    }
  }
}

function handleHealthz(req: IncomingMessage, res: ServerResponse, config: ProxyConfig): void {
  if (req.method !== 'GET') {
    sendOpenAiError(res, 405, 'Method not allowed.', 'invalid_request_error')
    return
  }
  sendJson(res, 200, {
    ok: true,
    orgName: config.orgName,
    version: config.version
  })
}

function handleDiscovery(req: IncomingMessage, res: ServerResponse, config: ProxyConfig): void {
  if (req.method !== 'GET') {
    sendOpenAiError(res, 405, 'Method not allowed.', 'invalid_request_error')
    return
  }
  sendJson(
    res,
    200,
    {
      version: 1,
      orgName: config.orgName,
      logoUrl: config.orgLogoUrl,
      authMethod: 'pkce',
      authorizationEndpoint: `${config.publicBaseUrl}/oauth/authorize`,
      tokenEndpoint: `${config.publicBaseUrl}/oauth/token`,
      revokeEndpoint: `${config.publicBaseUrl}/oauth/revoke`,
      apiBaseUrl: config.publicBaseUrl,
      models: {
        voice: [...config.voice.models],
        ai: [...config.ai.models]
      },
      capabilities: {
        diarize: config.capabilities.diarize,
        maxUploadBytes: config.capabilities.maxUploadBytes,
        maxChunkSeconds: config.capabilities.maxChunkSeconds
      }
    },
    { 'Cache-Control': 'public, max-age=300' }
  )
}

function authenticateRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { config: ProxyConfig; store: ProxyStore; now: () => number }
): AccessTokenClaims | null {
  const bearer = extractBearerToken(req)
  if (!bearer) {
    sendOpenAiError(res, 401, 'Missing or invalid Authorization header.', 'authentication_error', {
      'WWW-Authenticate': 'Bearer'
    })
    return null
  }

  const claims = verifyAccessToken(
    bearer,
    deps.config.tokenSigningSecret,
    deps.config.publicBaseUrl,
    deps.now()
  )
  if (!claims) {
    sendOpenAiError(res, 401, 'Invalid or expired access token.', 'authentication_error', {
      'WWW-Authenticate': 'Bearer error="invalid_token"'
    })
    return null
  }

  const session = deps.store.getActiveSession(claims.sid)
  if (!session) {
    sendOpenAiError(res, 401, 'Session has been revoked.', 'authentication_error', {
      'WWW-Authenticate': 'Bearer error="invalid_token"'
    })
    return null
  }

  return claims
}

function handleModels(res: ServerResponse, config: ProxyConfig): void {
  const seen = new Set<string>()
  const data: { id: string; object: 'model'; created: number; owned_by: string }[] = []

  for (const id of config.voice.models) {
    if (seen.has(id)) continue
    seen.add(id)
    data.push({ id, object: 'model', created: 0, owned_by: config.voice.provider })
  }
  for (const id of config.ai.models) {
    if (seen.has(id)) continue
    seen.add(id)
    data.push({ id, object: 'model', created: 0, owned_by: config.ai.provider })
  }

  sendJson(res, 200, { object: 'list', data }, { 'Cache-Control': 'no-store' })
}

function parseRequestUrl(req: IncomingMessage, fallbackBase: string): URL {
  try {
    return new URL(req.url ?? '/', fallbackBase)
  } catch {
    return new URL('/', 'http://127.0.0.1')
  }
}
