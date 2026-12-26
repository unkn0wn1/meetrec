import { PROBE_TIMEOUT_MS, fetchWithRetry, isRetryableStatus } from './http-retry'
import { OPENAI_MODELS_URL } from './models'

export interface OpenAiValidation {
  ok: boolean
  message: string
  /** True when the failure was a network/timeout or temporary 429/5xx blip, not bad credentials. */
  transient?: boolean
}

export async function validateOpenAiApiKey(input: {
  apiKey: string
  fetchImpl?: typeof fetch
}): Promise<OpenAiValidation> {
  const key = input.apiKey.trim()
  if (!key) return { ok: false, message: 'No OpenAI API key is configured.' }
  try {
    const response = await fetchWithRetry(
      OPENAI_MODELS_URL,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` }
      },
      { fetchImpl: input.fetchImpl, timeoutMs: PROBE_TIMEOUT_MS }
    )
    if (response.ok) return { ok: true, message: 'OpenAI accepted the API key.' }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: 'OpenAI rejected the API key.' }
    }
    const transient = isRetryableStatus(response.status) || response.status >= 500
    return { ok: false, message: `OpenAI key check failed (${response.status}).`, transient }
  } catch {
    return {
      ok: false,
      message: 'Could not reach api.openai.com to check the key.',
      transient: true
    }
  }
}
