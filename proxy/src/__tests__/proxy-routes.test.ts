import { afterEach, describe, expect, it } from 'vitest'
import type { ProxyServerInstance } from '../server.js'
import {
  TEST_OPENAI_KEY,
  TEST_XAI_KEY,
  completeOAuthLogin,
  startTestProxy
} from './test-helpers.js'

let active: ProxyServerInstance | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
})

describe('/v1 proxy routes (OpenAI & xAI adapters, auth, allowlists, quotas)', () => {
  it('enforces Bearer auth and expiry on /v1/*', async () => {
    let nowMs = 1_700_000_000_000
    const started = await startTestProxy({
      configOverrides: { MEETREC_PROXY_ACCESS_TOKEN_TTL_SEC: '60' },
      now: () => nowMs
    })
    active = started.instance

    // Missing token -> 401
    expect((await fetch(`${started.baseUrl}/v1/models`)).status).toBe(401)
    // Invalid token -> 401
    expect(
      (
        await fetch(`${started.baseUrl}/v1/models`, {
          headers: { Authorization: 'Bearer not-a-jwt' }
        })
      ).status
    ).toBe(401)

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const okRes = await fetch(`${started.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${login.accessToken}` }
    })
    expect(okRes.status).toBe(200)
    const modelsBody = (await okRes.json()) as { object: string; data: { id: string }[] }
    expect(modelsBody.object).toBe('list')
    expect(modelsBody.data.map((m) => m.id)).toEqual(['gpt-4o-transcribe-diarize', 'gpt-4.1-mini'])

    // Advance clock past TTL -> 401
    nowMs += 61_000
    const expiredRes = await fetch(`${started.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${login.accessToken}` }
    })
    expect(expiredRes.status).toBe(401)
  })

  it('relays POST /v1/audio/transcriptions to OpenAI with server-side key', async () => {
    let capturedAuth = ''
    let capturedUrl = ''
    let capturedModel = ''
    let capturedFormat = ''

    const started = await startTestProxy({
      upstreamHandler: async (url, init) => {
        capturedUrl = url
        capturedAuth = new Headers(init?.headers).get('authorization') ?? ''
        const form = init?.body as FormData
        capturedModel = String(form.get('model') ?? '')
        capturedFormat = String(form.get('response_format') ?? '')
        return new Response(
          JSON.stringify({
            text: 'Hello everyone',
            duration: 12.5,
            segments: [{ speaker: 'A', start: 0, end: 2.1, text: 'Hello everyone' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const form = new FormData()
    form.append('model', 'gpt-4o-transcribe-diarize')
    form.append('file', new Blob([Buffer.from('fake-mp3-bytes')], { type: 'audio/mpeg' }), 'a.mp3')

    const res = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: form
    })

    expect(res.status).toBe(200)
    expect(capturedUrl).toBe('https://api.openai.test/v1/audio/transcriptions')
    expect(capturedAuth).toBe(`Bearer ${TEST_OPENAI_KEY}`)
    expect(capturedModel).toBe('gpt-4o-transcribe-diarize')
    expect(capturedFormat).toBe('diarized_json')

    const body = (await res.json()) as { text: string; segments: { speaker: string }[] }
    expect(body.text).toBe('Hello everyone')
    expect(body.segments[0]?.speaker).toBe('A')
  })

  it('adapts POST /v1/audio/transcriptions to xAI /v1/stt and normalizes diarized segments', async () => {
    let capturedUrl = ''
    let capturedAuth = ''
    let capturedDiarize = ''

    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'xai',
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'xai'
      },
      upstreamHandler: async (url, init) => {
        capturedUrl = url
        capturedAuth = new Headers(init?.headers).get('authorization') ?? ''
        const form = init?.body as FormData
        capturedDiarize = String(form.get('diarize') ?? '')
        return new Response(
          JSON.stringify({
            text: 'Hi there Welcome',
            language: 'en',
            duration: 4.2,
            words: [
              { text: 'Hi', start: 0.0, end: 0.4, speaker: 0 },
              { text: 'there', start: 0.4, end: 0.9, speaker: 0 },
              { text: 'Welcome', start: 1.2, end: 2.0, speaker: 1 }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const form = new FormData()
    form.append('model', 'grok-voice-transcribe-2.0')
    form.append('file', new Blob([Buffer.from('fake-mp3-bytes')], { type: 'audio/mpeg' }), 'a.mp3')

    const res = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: form
    })

    expect(res.status).toBe(200)
    expect(capturedUrl).toBe('https://api.xai.test/v1/stt')
    expect(capturedAuth).toBe(`Bearer ${TEST_XAI_KEY}`)
    expect(capturedDiarize).toBe('true')

    const body = (await res.json()) as {
      text: string
      duration: number
      segments: { speaker: string; start: number; end: number; text: string }[]
    }
    expect(body.text).toBe('Hi there Welcome')
    expect(body.duration).toBe(4.2)
    expect(body.segments).toEqual([
      { speaker: 'Speaker 1', start: 0, end: 0.9, text: 'Hi there' },
      { speaker: 'Speaker 2', start: 1.2, end: 2, text: 'Welcome' }
    ])
  })

  it('enforces chat model allowlist, daily quota 429, and secret redaction on upstream errors', async () => {
    let callCount = 0
    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_USER_DAILY_CHAT_REQUESTS: '2',
        MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN: '10'
      },
      upstreamHandler: async () => {
        callCount += 1
        if (callCount === 2) {
          // Simulate upstream 400 echoing a secret string — proxy must redact it!
          return new Response(
            JSON.stringify({
              error: { message: `Bad request using key ${TEST_OPENAI_KEY}` }
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-1',
            choices: [{ message: { role: 'assistant', content: '{"title":"Standup"}' } }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const headers = {
      Authorization: `Bearer ${login.accessToken}`,
      'Content-Type': 'application/json'
    }

    // Disallowed model -> 400 without touching upstream
    const disallowed = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'o3-pro-ultra-expensive',
        messages: [{ role: 'user', content: 'hi' }]
      })
    })
    expect(disallowed.status).toBe(400)
    expect(callCount).toBe(0)

    // Allowed request 1 -> 200
    const r1 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'gpt-4.1-mini',
        messages: [{ role: 'user', content: 'Summarize' }]
      })
    })
    expect(r1.status).toBe(200)

    // Allowed request 2 -> upstream 400 with redacted key
    const r2 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'gpt-4.1-mini',
        messages: [{ role: 'user', content: 'Summarize again' }]
      })
    })
    expect(r2.status).toBe(400)
    const r2Text = await r2.text()
    expect(r2Text).not.toContain(TEST_OPENAI_KEY)
    expect(r2Text).toContain('[REDACTED]')

    // Request 3 exceeds USER_DAILY_CHAT_REQUESTS=2 -> 429 with Retry-After
    const r3 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'gpt-4.1-mini',
        messages: [{ role: 'user', content: 'Third request' }]
      })
    })
    expect(r3.status).toBe(429)
    expect(r3.headers.get('retry-after')).toBeTruthy()
  })

  it('rejects oversized uploads with HTTP 413', async () => {
    const started = await startTestProxy({
      configOverrides: { MEETREC_PROXY_MAX_STT_BODY_BYTES: '2048' }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const form = new FormData()
    form.append('model', 'gpt-4o-transcribe-diarize')
    form.append('file', new Blob([Buffer.alloc(4096, 0x41)], { type: 'audio/mpeg' }), 'big.mp3')

    const res = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: form
    })
    expect(res.status).toBe(413)
  })
})
