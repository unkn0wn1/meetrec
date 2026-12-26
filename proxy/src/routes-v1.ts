import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSafeModelId } from './config-env.js'
import { PayloadTooLargeError, readBodyBuffer, sendJson, sendOpenAiError } from './http.js'
import { estimateSttMinutesFromBytes } from './quota.js'
import type { RouteDeps } from './routes.js'
import type { AccessTokenClaims } from './tokens.js'
import { forwardChatCompletion, forwardTranscription } from './upstream.js'

export async function handleTranscriptions(
  req: IncomingMessage,
  res: ServerResponse,
  claims: AccessTokenClaims,
  deps: RouteDeps
): Promise<void> {
  const contentType = req.headers['content-type'] ?? ''
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    sendOpenAiError(res, 400, 'Content-Type must be multipart/form-data.', 'invalid_request_error')
    return
  }

  const declaredBytes = parseDeclaredContentLength(req)
  if (declaredBytes !== null && declaredBytes > deps.config.quotas.maxSttBodyBytes) {
    req.resume()
    sendOpenAiError(
      res,
      413,
      `Request body exceeds maximum allowed size of ${deps.config.quotas.maxSttBodyBytes} bytes.`,
      'invalid_request_error'
    )
    return
  }

  // Reserve quota + concurrency slot synchronously BEFORE any await / body buffering.
  const startedAt = deps.now()
  const initialEstimate =
    declaredBytes !== null && declaredBytes > 0
      ? estimateSttMinutesFromBytes(declaredBytes, deps.config.capabilities.maxChunkSeconds)
      : 0.1
  const reserve = deps.quota.tryReserve({
    route: '/v1/audio/transcriptions',
    userId: claims.sub,
    estimatedSttMinutes: initialEstimate,
    nowMs: startedAt
  })
  if (!reserve.allowed) {
    req.resume()
    deps.logger({
      ts: new Date(startedAt).toISOString(),
      level: 'warn',
      event: 'quota_rejected',
      userId: claims.sub,
      route: '/v1/audio/transcriptions',
      provider: deps.config.voice.provider,
      statusCode: 429,
      requestBytes: declaredBytes ?? undefined,
      reason: 'quota_or_rate_limit'
    })
    sendOpenAiError(res, 429, reserve.reason, 'rate_limit_error', {
      'Retry-After': String(reserve.retryAfterSec)
    })
    return
  }

  const { reservation } = reserve
  try {
    let bodyBuffer: Buffer
    try {
      bodyBuffer = await readBodyBuffer(req, deps.config.quotas.maxSttBodyBytes)
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendOpenAiError(res, 413, err.message, 'invalid_request_error')
        return
      }
      sendOpenAiError(res, 400, 'Failed to read upload body.', 'invalid_request_error')
      return
    }

    let form: FormData
    try {
      form = await new Response(new Uint8Array(bodyBuffer), {
        headers: { 'content-type': contentType }
      }).formData()
    } catch {
      sendOpenAiError(res, 400, 'Malformed multipart/form-data payload.', 'invalid_request_error')
      return
    }

    const fileEntry = form.get('file')
    if (!(fileEntry instanceof Blob) || fileEntry.size <= 0) {
      sendOpenAiError(
        res,
        400,
        'A non-empty audio file field is required.',
        'invalid_request_error'
      )
      return
    }

    const requestedModel = formString(form.get('model')) ?? deps.config.voice.primaryModel
    if (
      !deps.config.voice.models.includes(requestedModel) ||
      (deps.config.voice.provider === 'gemini' && !isSafeModelId(requestedModel))
    ) {
      sendOpenAiError(
        res,
        400,
        'Requested speech-to-text model is not allowed by this organization proxy.',
        'invalid_request_error'
      )
      return
    }

    const preEstimatedMinutes = estimateSttMinutesFromBytes(
      fileEntry.size,
      deps.config.capabilities.maxChunkSeconds
    )
    const adjusted = reservation.adjustSttMinutes(preEstimatedMinutes, deps.now())
    if (!adjusted.allowed) {
      deps.logger({
        ts: new Date(deps.now()).toISOString(),
        level: 'warn',
        event: 'quota_rejected',
        userId: claims.sub,
        route: '/v1/audio/transcriptions',
        provider: deps.config.voice.provider,
        model: requestedModel,
        statusCode: 429,
        requestBytes: bodyBuffer.length,
        reason: 'quota_or_rate_limit'
      })
      sendOpenAiError(
        res,
        429,
        adjusted.reason ?? 'Quota exceeded.',
        'rate_limit_error',
        adjusted.retryAfterSec ? { 'Retry-After': String(adjusted.retryAfterSec) } : undefined
      )
      return
    }

    const fileName =
      'name' in fileEntry && typeof fileEntry.name === 'string' ? fileEntry.name : 'audio.mp3'

    const upstream = await forwardTranscription({
      config: deps.config,
      file: fileEntry,
      fileName,
      model: requestedModel,
      language: formString(form.get('language')),
      prompt: formString(form.get('prompt')),
      responseFormat: formString(form.get('response_format')),
      chunkingStrategy: formString(form.get('chunking_strategy')),
      fetchImpl: deps.fetchImpl
    })

    const finishedAt = deps.now()
    const latencyMs = Math.max(0, finishedAt - startedAt)
    const recordedMinutes =
      upstream.durationSec !== undefined
        ? Math.max(0.05, Math.round((upstream.durationSec / 60) * 100) / 100)
        : preEstimatedMinutes

    if (upstream.status < 500) {
      reservation.commit({
        userId: claims.sub,
        route: '/v1/audio/transcriptions',
        provider: deps.config.voice.provider,
        model: requestedModel,
        statusCode: upstream.status,
        latencyMs,
        requestBytes: bodyBuffer.length,
        estimatedUnits: recordedMinutes,
        createdAt: finishedAt
      })
    }

    deps.logger({
      ts: new Date(finishedAt).toISOString(),
      level: upstream.status >= 500 ? 'error' : 'info',
      event: 'proxy_request',
      userId: claims.sub,
      route: '/v1/audio/transcriptions',
      provider: deps.config.voice.provider,
      model: requestedModel,
      statusCode: upstream.status,
      latencyMs,
      requestBytes: bodyBuffer.length,
      estimatedUnits: upstream.status < 500 ? recordedMinutes : 0
    })

    sendJson(res, upstream.status, upstream.body, { 'Cache-Control': 'no-store' })
  } finally {
    reservation.release()
  }
}

export async function handleChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  claims: AccessTokenClaims,
  deps: RouteDeps
): Promise<void> {
  const contentType = req.headers['content-type'] ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    sendOpenAiError(res, 400, 'Content-Type must be application/json.', 'invalid_request_error')
    return
  }

  const declaredBytes = parseDeclaredContentLength(req)
  if (declaredBytes !== null && declaredBytes > deps.config.quotas.maxChatBodyBytes) {
    req.resume()
    sendOpenAiError(
      res,
      413,
      `Request body exceeds maximum allowed size of ${deps.config.quotas.maxChatBodyBytes} bytes.`,
      'invalid_request_error'
    )
    return
  }

  // Reserve quota + concurrency slot synchronously BEFORE any await / body buffering.
  const startedAt = deps.now()
  const reserve = deps.quota.tryReserve({
    route: '/v1/chat/completions',
    userId: claims.sub,
    nowMs: startedAt
  })
  if (!reserve.allowed) {
    req.resume()
    deps.logger({
      ts: new Date(startedAt).toISOString(),
      level: 'warn',
      event: 'quota_rejected',
      userId: claims.sub,
      route: '/v1/chat/completions',
      provider: deps.config.ai.provider,
      statusCode: 429,
      requestBytes: declaredBytes ?? undefined,
      reason: 'quota_or_rate_limit'
    })
    sendOpenAiError(res, 429, reserve.reason, 'rate_limit_error', {
      'Retry-After': String(reserve.retryAfterSec)
    })
    return
  }

  const { reservation } = reserve
  try {
    let bodyBuffer: Buffer
    try {
      bodyBuffer = await readBodyBuffer(req, deps.config.quotas.maxChatBodyBytes)
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendOpenAiError(res, 413, err.message, 'invalid_request_error')
        return
      }
      sendOpenAiError(res, 400, 'Failed to read request body.', 'invalid_request_error')
      return
    }

    let payload: unknown
    try {
      payload = JSON.parse(bodyBuffer.toString('utf8'))
    } catch {
      sendOpenAiError(res, 400, 'Invalid JSON body.', 'invalid_request_error')
      return
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendOpenAiError(res, 400, 'Request body must be a JSON object.', 'invalid_request_error')
      return
    }
    const bodyObj = payload as Record<string, unknown>

    if (!Array.isArray(bodyObj.messages) || bodyObj.messages.length === 0) {
      sendOpenAiError(res, 400, 'messages must be a non-empty array.', 'invalid_request_error')
      return
    }

    const requestedModel = typeof bodyObj.model === 'string' ? bodyObj.model.trim() : ''
    if (
      !requestedModel ||
      !deps.config.ai.models.includes(requestedModel) ||
      (deps.config.ai.provider === 'gemini' && !isSafeModelId(requestedModel))
    ) {
      sendOpenAiError(
        res,
        400,
        'Requested chat model is not allowed by this organization proxy.',
        'invalid_request_error'
      )
      return
    }

    if (bodyObj.stream === true) {
      sendOpenAiError(
        res,
        400,
        'Streaming chat completions are not supported by this proxy.',
        'invalid_request_error'
      )
      return
    }

    const upstream = await forwardChatCompletion({
      config: deps.config,
      payload: { ...bodyObj, model: requestedModel },
      fetchImpl: deps.fetchImpl
    })

    const finishedAt = deps.now()
    const latencyMs = Math.max(0, finishedAt - startedAt)

    if (upstream.status < 500) {
      reservation.commit({
        userId: claims.sub,
        route: '/v1/chat/completions',
        provider: deps.config.ai.provider,
        model: requestedModel,
        statusCode: upstream.status,
        latencyMs,
        requestBytes: bodyBuffer.length,
        estimatedUnits: 1,
        createdAt: finishedAt
      })
    }

    deps.logger({
      ts: new Date(finishedAt).toISOString(),
      level: upstream.status >= 500 ? 'error' : 'info',
      event: 'proxy_request',
      userId: claims.sub,
      route: '/v1/chat/completions',
      provider: deps.config.ai.provider,
      model: requestedModel,
      statusCode: upstream.status,
      latencyMs,
      requestBytes: bodyBuffer.length,
      estimatedUnits: upstream.status < 500 ? 1 : 0
    })

    sendJson(res, upstream.status, upstream.body, { 'Cache-Control': 'no-store' })
  } finally {
    reservation.release()
  }
}

function parseDeclaredContentLength(req: IncomingMessage): number | null {
  const header = req.headers['content-length']
  if (typeof header !== 'string' || !/^\d+$/.test(header.trim())) return null
  const value = Number(header.trim())
  return Number.isSafeInteger(value) ? value : null
}

function formString(entry: unknown): string | undefined {
  return typeof entry === 'string' && entry.trim() ? entry.trim() : undefined
}
