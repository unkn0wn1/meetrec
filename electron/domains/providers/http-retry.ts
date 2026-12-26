export const STT_TIMEOUT_MS = 180_000
export const CHAT_TIMEOUT_MS = 120_000
export const PROBE_TIMEOUT_MS = 15_000
export const OAUTH_TIMEOUT_MS = 15_000

export const MAX_HTTP_ATTEMPTS = 3
export const RETRY_BASE_DELAY_MS = 500
export const RETRY_MAX_DELAY_MS = 30_000

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])
const NUMERIC_RETRY_AFTER_RE = /^\d+(?:\.\d+)?$/

export interface FetchRetryOptions {
  fetchImpl?: typeof fetch
  timeoutMs: number
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status)
}

/** Parse numeric Retry-After seconds header, capped at `maxMs`. */
export function parseRetryAfterMs(
  header: string | null | undefined,
  maxMs = RETRY_MAX_DELAY_MS
): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (!NUMERIC_RETRY_AFTER_RE.test(trimmed)) return null
  const seconds = Number(trimmed)
  if (!Number.isFinite(seconds) || seconds < 0) return null
  return Math.min(maxMs, Math.round(seconds * 1000))
}

export function computeRetryDelayMs(
  failedAttempt: number,
  retryAfterMs: number | null,
  options?: {
    baseDelayMs?: number
    maxDelayMs?: number
    random?: () => number
  }
): number {
  const maxDelayMs = options?.maxDelayMs ?? RETRY_MAX_DELAY_MS
  if (retryAfterMs !== null) {
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs))
  }
  const baseDelayMs = options?.baseDelayMs ?? RETRY_BASE_DELAY_MS
  const random = options?.random ?? Math.random
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, failedAttempt - 1))
  const jittered = Math.round(exp * (0.75 + 0.5 * clampUnit(random())))
  return Math.min(maxDelayMs, Math.max(0, jittered))
}

export async function fetchWithRetry(
  url: string,
  initOrFactory: RequestInit | (() => RequestInit),
  options: FetchRetryOptions
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_HTTP_ATTEMPTS)
  const maxDelayMs = options.maxDelayMs ?? RETRY_MAX_DELAY_MS
  const sleep = options.sleep ?? defaultSleep
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const baseInit = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory
    const externalSignal = baseInit.signal ?? undefined
    const signal = combineTimeoutSignal(options.timeoutMs, externalSignal)
    try {
      const response = await fetchImpl(url, { ...baseInit, signal })
      if (!isRetryableStatus(response.status) || attempt >= maxAttempts) {
        return response
      }
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), maxDelayMs)
      await response.body?.cancel().catch(() => undefined)
      const delayMs = computeRetryDelayMs(attempt, retryAfterMs, {
        baseDelayMs: options.baseDelayMs,
        maxDelayMs,
        random: options.random
      })
      await sleep(delayMs)
    } catch (error) {
      lastError = error
      if (externalSignal?.aborted || attempt >= maxAttempts) {
        throw error
      }
      const delayMs = computeRetryDelayMs(attempt, null, {
        baseDelayMs: options.baseDelayMs,
        maxDelayMs,
        random: options.random
      })
      await sleep(delayMs)
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Network request failed.')
}

/**
 * Wraps `fetchWithRetry` with a single 401 token-refresh retry for short-lived proxy tokens.
 * Never retries 401 more than once.
 */
export async function fetchWithUnauthorizedRetry(input: {
  url: string
  token: string
  buildInit: (token: string) => RequestInit
  retryOptions: FetchRetryOptions
  onUnauthorized?: (failedToken: string) => Promise<string | null>
}): Promise<{ response: Response; token: string }> {
  const first = await fetchWithRetry(
    input.url,
    () => input.buildInit(input.token),
    input.retryOptions
  )
  if (first.status !== 401 || !input.onUnauthorized) {
    return { response: first, token: input.token }
  }
  const refreshed = await input.onUnauthorized(input.token).catch(() => null)
  const nextToken = refreshed?.trim() ?? ''
  if (!nextToken) {
    return { response: first, token: input.token }
  }
  await first.body?.cancel().catch(() => undefined)
  const retried = await fetchWithRetry(
    input.url,
    () => input.buildInit(nextToken),
    input.retryOptions
  )
  return { response: retried, token: nextToken }
}

function combineTimeoutSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (!external) return timeoutSignal
  return AbortSignal.any([external, timeoutSignal])
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5
  return Math.min(1, Math.max(0, value))
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
