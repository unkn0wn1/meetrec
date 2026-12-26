import { redactLogText } from '../diagnostics/redact'

export const DEFAULT_CLOUD_RETRY_ATTEMPTS = 3
export const DEFAULT_CLOUD_RETRY_BASE_MS = 500
const MAX_RETRY_DELAY_MS = 10_000

export interface CloudRetryOptions {
  maxAttempts?: number
  baseDelayMs?: number
  sleep?: (ms: number) => Promise<void>
}

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

export function parseRetryAfterMs(headers: Headers | null | undefined): number | null {
  const raw = headers?.get('retry-after')?.trim()
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_DELAY_MS)
  }
  const dateMs = Date.parse(raw)
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_DELAY_MS)
  }
  return null
}

/**
 * Executes a single HTTP request with bounded retry on network errors and
 * transient HTTP statuses (408, 429, 5xx). Non-transient 4xx responses are
 * returned immediately without retrying.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
  options?: CloudRetryOptions
): Promise<Response> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_CLOUD_RETRY_ATTEMPTS)
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_CLOUD_RETRY_BASE_MS)
  const sleep = options?.sleep ?? defaultSleep

  let lastError: unknown = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, init)
      if (!isTransientHttpStatus(response.status) || attempt === maxAttempts) {
        return response
      }
      const delay = parseRetryAfterMs(response.headers) ?? backoffDelayMs(baseDelayMs, attempt)
      void response.body?.cancel().catch(() => undefined)
      if (delay > 0) await sleep(delay)
    } catch (error) {
      lastError = error
      if (attempt === maxAttempts) {
        throw error
      }
      const delay = backoffDelayMs(baseDelayMs, attempt)
      if (delay > 0) await sleep(delay)
    }
  }
  throw lastError ?? new Error('Upload failed.')
}

export function sanitizeCloudError(error: unknown): string {
  const status = readStatus(error)
  if (status === 401) {
    return 'Cloud sign-in expired. Reconnect your account in Settings and retry.'
  }
  if (status === 403) {
    return 'Cloud upload permission was denied. Check your account in Settings.'
  }
  if (status === 429) {
    return 'Cloud service is temporarily busy. Please retry in a moment.'
  }
  if (status !== null && status >= 500 && status <= 599) {
    return 'Cloud service is temporarily unavailable. Please retry in a moment.'
  }
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const lower = raw.toLowerCase()
  if (
    lower.includes('fetch failed') ||
    lower.includes('enotfound') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('enetunreach') ||
    lower.includes('econnrefused') ||
    lower.includes('network')
  ) {
    return 'Network error while uploading. Check your connection and retry.'
  }
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? ''
  const redacted = redactLogText(firstLine).trim()
  if (!redacted) return 'Upload failed. Please retry.'
  return redacted.length > 160 ? `${redacted.slice(0, 159)}…` : redacted
}

function readStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null
  const value = (error as { status: unknown }).status
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function backoffDelayMs(baseDelayMs: number, attempt: number): number {
  return Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS)
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
