import { PROBE_TIMEOUT_MS, fetchWithRetry, isRetryableStatus } from './http-retry'
import { XAI_STT_URL } from './models'

export const PING_STT_URL = XAI_STT_URL

export interface XaiValidation {
  ok: boolean
  message: string
  /** True when the failure was a network/timeout or temporary 429/5xx blip, not bad credentials. */
  transient?: boolean
}

export async function validateXaiApiKey(input: {
  apiKey: string
  fetchImpl?: typeof fetch
}): Promise<XaiValidation> {
  const key = input.apiKey.trim()
  if (!key) {
    return { ok: false, message: 'No xAI credentials are configured.' }
  }
  try {
    const response = await fetchWithRetry(
      PING_STT_URL,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` }
      },
      { fetchImpl: input.fetchImpl, timeoutMs: PROBE_TIMEOUT_MS }
    )
    const body = await response.text()
    if (response.ok || acceptedWithoutFile(response.status, body)) {
      return { ok: true, message: 'xAI accepted the credentials.' }
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: 'xAI rejected the credentials.' }
    }
    const transient = isRetryableStatus(response.status) || response.status >= 500
    return { ok: false, message: `xAI credential check failed (${response.status}).`, transient }
  } catch {
    return {
      ok: false,
      message: 'Could not reach api.x.ai to check the credentials.',
      transient: true
    }
  }
}

/**
 * Credential ping posts no audio. A 400 that only complains about a missing
 * file means the key was accepted. The Settings Test voice probe sends a
 * sample and does not use this.
 */
export function acceptedWithoutFile(status: number, body: string): boolean {
  if (status !== 400) return false
  const text = body.toLowerCase()
  return text.includes('file') || text.includes('audio') || text.includes('multipart')
}
