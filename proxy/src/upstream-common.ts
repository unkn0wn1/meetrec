import type { ProxyConfig } from './config.js'
import { sanitizeSecretString } from './http.js'

export const STT_TIMEOUT_MS = 180_000
export const CHAT_TIMEOUT_MS = 120_000

export interface UpstreamResult {
  status: number
  body: unknown
  durationSec?: number
}

export interface SttForwardInput {
  config: ProxyConfig
  file: Blob
  fileName: string
  model: string
  language?: string
  prompt?: string
  responseFormat?: string
  chunkingStrategy?: string
  fetchImpl?: typeof fetch
}

export interface ChatForwardInput {
  config: ProxyConfig
  payload: Record<string, unknown>
  fetchImpl?: typeof fetch
}

export function collectSecrets(config: ProxyConfig): string[] {
  const unique = new Set<string>()
  for (const secret of [
    config.voice.apiKey,
    config.ai.apiKey,
    config.oidc.clientSecret,
    config.tokenSigningSecret
  ]) {
    if (secret) unique.add(secret)
  }
  return [...unique]
}

export function mapUpstreamError(
  status: number,
  rawBody: string,
  secrets: string[]
): UpstreamResult {
  if (status === 401 || status === 403) {
    return {
      status: 502,
      body: {
        error: {
          message:
            'Upstream AI provider authentication failed. Contact your organization administrator.',
          type: 'api_error'
        }
      }
    }
  }

  if (status >= 500) {
    return {
      status: 502,
      body: {
        error: {
          message: `Upstream AI provider returned an error (HTTP ${status}).`,
          type: 'api_error'
        }
      }
    }
  }

  const extracted = extractJsonErrorMessage(rawBody) ?? `Upstream request failed (HTTP ${status}).`
  const safeMessage =
    sanitizeSecretString(extracted, secrets) || `Upstream request failed (${status}).`
  return {
    status,
    body: {
      error: {
        message: safeMessage,
        type: status === 429 ? 'rate_limit_error' : 'invalid_request_error'
      }
    }
  }
}

export function upstreamNetworkError(err: unknown): UpstreamResult {
  const isTimeout =
    err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
  return {
    status: isTimeout ? 504 : 502,
    body: {
      error: {
        message: isTimeout
          ? 'Upstream AI provider request timed out.'
          : 'Unable to reach upstream AI provider.',
        type: 'api_error'
      }
    }
  }
}

export function safeJsonParse(raw: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

export function extractDurationSec(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const duration = (payload as Record<string, unknown>).duration
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : undefined
}

function extractJsonErrorMessage(raw: string): string | null {
  const parsed = safeJsonParse(raw)
  if (!parsed || typeof parsed !== 'object') return null
  const rec = parsed as Record<string, unknown>
  if (typeof rec.error === 'string') return rec.error
  if (rec.error && typeof rec.error === 'object') {
    const nested = (rec.error as Record<string, unknown>).message
    if (typeof nested === 'string') return nested
  }
  if (typeof rec.message === 'string') return rec.message
  return null
}
