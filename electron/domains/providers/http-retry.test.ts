import { describe, expect, it, vi } from 'vitest'
import {
  RETRY_MAX_DELAY_MS,
  computeRetryDelayMs,
  fetchWithRetry,
  isRetryableStatus,
  parseRetryAfterMs
} from './http-retry'

describe('http-retry helpers', () => {
  it('marks only 429, 502, 503, 504 as retryable', () => {
    expect(isRetryableStatus(429)).toBe(true)
    expect(isRetryableStatus(502)).toBe(true)
    expect(isRetryableStatus(503)).toBe(true)
    expect(isRetryableStatus(504)).toBe(true)
    for (const status of [200, 400, 401, 403, 404, 413, 422, 500]) {
      expect(isRetryableStatus(status)).toBe(false)
    }
  })

  it('parses numeric Retry-After and clamps to max cap', () => {
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs('1.5')).toBe(1500)
    expect(parseRetryAfterMs('0')).toBe(0)
    expect(parseRetryAfterMs('999')).toBe(RETRY_MAX_DELAY_MS)
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull()
    expect(parseRetryAfterMs('-5')).toBeNull()
    expect(parseRetryAfterMs(null)).toBeNull()
  })

  it('uses exponential backoff with jitter when Retry-After is absent', () => {
    expect(computeRetryDelayMs(1, null, { baseDelayMs: 500, random: () => 0 })).toBe(375)
    expect(computeRetryDelayMs(1, null, { baseDelayMs: 500, random: () => 1 })).toBe(625)
    expect(computeRetryDelayMs(2, null, { baseDelayMs: 500, random: () => 0.5 })).toBe(1000)
    expect(computeRetryDelayMs(1, 2500, { baseDelayMs: 500 })).toBe(2500)
  })
})

describe('fetchWithRetry', () => {
  it('retries 429 and 503 up to 3 attempts, honoring numeric Retry-After', async () => {
    const sleeps: number[] = []
    const signals: Array<AbortSignal | null | undefined> = []
    const responses = [
      new Response('rate limited', { status: 429, headers: { 'Retry-After': '2' } }),
      new Response('unavailable', { status: 503 }),
      new Response('{"ok":true}', { status: 200 })
    ]
    let calls = 0
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal)
      const res = responses[calls] ?? new Response('ok', { status: 200 })
      calls += 1
      return res
    }) as typeof fetch

    const res = await fetchWithRetry(
      'https://api.example.com/v1/stt',
      { method: 'POST' },
      {
        fetchImpl,
        timeoutMs: 180_000,
        baseDelayMs: 500,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms)
        }
      }
    )

    expect(res.status).toBe(200)
    expect(calls).toBe(3)
    expect(sleeps).toEqual([2000, 1000])
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true)
  })

  it('retries network and timeout errors up to maxAttempts then throws', async () => {
    const sleeps: number[] = []
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      throw new TypeError('fetch failed')
    }) as typeof fetch

    await expect(
      fetchWithRetry(
        'https://api.example.com/v1/chat',
        { method: 'POST' },
        {
          fetchImpl,
          timeoutMs: 120_000,
          baseDelayMs: 100,
          random: () => 0.5,
          sleep: async (ms) => {
            sleeps.push(ms)
          }
        }
      )
    ).rejects.toThrow('fetch failed')

    expect(calls).toBe(3)
    expect(sleeps).toEqual([100, 200])
  })

  it('never retries 400, 401, 403, or 404', async () => {
    for (const status of [400, 401, 403, 404]) {
      const fetchImpl = vi.fn(
        async () => new Response('client error', { status })
      ) as unknown as typeof fetch
      const sleep = vi.fn(async () => {})
      const res = await fetchWithRetry(
        'https://api.example.com/v1/stt',
        { method: 'POST' },
        { fetchImpl, timeoutMs: 15_000, sleep }
      )
      expect(res.status).toBe(status)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(sleep).not.toHaveBeenCalled()
    }
  })

  it('does not retry when the caller external signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('Aborted', 'AbortError')
    }) as unknown as typeof fetch
    const sleep = vi.fn(async () => {})

    await expect(
      fetchWithRetry(
        'https://api.example.com/v1/stt',
        { method: 'POST', signal: controller.signal },
        { fetchImpl, timeoutMs: 15_000, sleep }
      )
    ).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })
})
