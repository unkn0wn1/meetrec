import { afterEach, describe, expect, it } from 'vitest'
import type { ProxyServerInstance } from '../server.js'
import { GEMINI_INLINE_MAX_BYTES, normalizeAudioMimeType } from '../upstream-gemini-stt.js'
import { forwardTranscription } from '../upstream.js'
import {
  TEST_GEMINI_KEY,
  buildTestConfig,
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

describe('Gemini upstream diarized audio transcription (/v1/audio/transcriptions)', () => {
  it('normalizes MIME types from file type or filename extension', () => {
    expect(normalizeAudioMimeType('application/octet-stream', 'meeting.mp3')).toBe('audio/mpeg')
    expect(normalizeAudioMimeType('', 'meeting.wav')).toBe('audio/wav')
    expect(normalizeAudioMimeType(undefined, 'clip.ogg')).toBe('audio/ogg')
    expect(normalizeAudioMimeType('application/octet-stream', 'note.m4a')).toBe('audio/mp4')
    expect(normalizeAudioMimeType('', 'call.webm')).toBe('audio/webm')
    expect(normalizeAudioMimeType('', 'unknown.bin')).toBe('audio/mpeg')
    expect(normalizeAudioMimeType('audio/wav; charset=binary', 'x.bin')).toBe('audio/wav')
  })

  it('uses inlineData fast path (<= 14 MiB), sends x-goog-api-key (no ?key=), passes hints, sanitizes diarized JSON, and records durationSec quota', async () => {
    const calls: { url: string; method: string; apiKey: string }[] = []
    let capturedBody: Record<string, unknown> = {}

    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini',
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini'
      },
      upstreamHandler: async (url, init) => {
        calls.push({
          url,
          method: init?.method ?? 'GET',
          apiKey: new Headers(init?.headers).get('x-goog-api-key') ?? ''
        })
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      thought: true,
                      text: 'Listening to two speakers discussing rescue logistics.'
                    },
                    {
                      text: JSON.stringify({
                        segments: [
                          {
                            speaker: 'Speaker 1',
                            start: -2,
                            end: 4.5,
                            text: '  Namaste everyone. '
                          },
                          { speaker: '', start: 5.0, end: 3.0, text: '   ' },
                          { speaker: '', start: 6.0, end: 4.0, text: 'Updates from Udaipur.' },
                          {
                            speaker: 'Speaker 2',
                            start: 7.5,
                            end: 90.0,
                            text: 'All clinics ready.'
                          }
                        ]
                      })
                    }
                  ]
                },
                finishReason: 'STOP'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const rawAudio = Buffer.from('fake-mp3-audio-bytes')
    const form = new FormData()
    form.append('model', 'gemini-4-neon')
    form.append('response_format', 'diarized_json')
    form.append('language', 'hi')
    form.append('prompt', 'Udaipur, Animal Aid Unlimited')
    form.append(
      'file',
      new Blob([rawAudio], { type: 'application/octet-stream' }),
      'rescue-sync.wav'
    )

    const res = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: form
    })

    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      url: 'https://generativelanguage.googleapis.test/v1beta/models/gemini-4-neon:generateContent',
      method: 'POST',
      apiKey: TEST_GEMINI_KEY
    })
    expect(calls[0]!.url).not.toContain('key=')

    const contents = capturedBody.contents as {
      role: string
      parts: ({ inlineData?: { mimeType: string; data: string } } | { text?: string })[]
    }[]
    expect(contents[0]?.parts[0]).toEqual({
      inlineData: {
        mimeType: 'audio/wav',
        data: rawAudio.toString('base64')
      }
    })
    const userPrompt = (contents[0]?.parts[1] as { text?: string })?.text ?? ''
    expect(userPrompt).toContain('hi')
    expect(userPrompt).toContain('Udaipur, Animal Aid Unlimited')
    expect(
      (capturedBody.generationConfig as { responseMimeType?: string; responseSchema?: unknown })
        ?.responseMimeType
    ).toBe('application/json')

    const body = (await res.json()) as {
      text: string
      duration: number
      segments: { speaker: string; start: number; end: number; text: string }[]
    }
    expect(body).toEqual({
      text: 'Namaste everyone. Updates from Udaipur. All clinics ready.',
      duration: 90,
      segments: [
        { speaker: 'Speaker 1', start: 0, end: 4.5, text: 'Namaste everyone.' },
        { speaker: 'Speaker 1', start: 6, end: 6, text: 'Updates from Udaipur.' },
        { speaker: 'Speaker 2', start: 7.5, end: 90, text: 'All clinics ready.' }
      ]
    })

    // Verify durationSec (90s = 1.50 min) recorded accurately in SQLite quota accounting
    const usageRow = started.instance.store.db
      .prepare('SELECT provider, model, estimated_units FROM usage_events')
      .get() as { provider: string; model: string; estimated_units: number }
    expect(usageRow).toEqual({
      provider: 'gemini',
      model: 'gemini-4-neon',
      estimated_units: 1.5
    })
  })

  it('uses resumable Files API fallback (> 14 MiB) and unconditionally DELETEs the remote file in finally (on success and on generateContent failure)', async () => {
    const config = buildTestConfig({
      MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini',
      MEETREC_PROXY_GEMINI_VOICE_MODEL: 'gemini-transcribe-1'
    })
    const largeAudio = Buffer.alloc(GEMINI_INLINE_MAX_BYTES + 1024, 0x55)

    for (const failGenerate of [false, true]) {
      const sequence: { method: string; url: string; apiKey: string }[] = []
      const result = await forwardTranscription({
        config,
        file: new Blob([largeAudio], { type: 'application/octet-stream' }),
        fileName: 'long-chunk.mp3',
        model: 'gemini-transcribe-1',
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' ? input : input.toString()
          const method = init?.method ?? 'GET'
          const headers = new Headers(init?.headers)
          const apiKey = headers.get('x-goog-api-key') ?? ''
          expect(url).not.toContain('key=')
          expect(apiKey).toBe(TEST_GEMINI_KEY)
          sequence.push({ method, url, apiKey })

          if (url === 'https://generativelanguage.googleapis.test/upload/v1beta/files') {
            expect(headers.get('x-goog-upload-protocol')).toBe('resumable')
            expect(headers.get('x-goog-upload-command')).toBe('start')
            expect(headers.get('x-goog-upload-header-content-type')).toBe('audio/mpeg')
            return new Response('', {
              status: 200,
              headers: {
                'x-goog-upload-url':
                  'https://generativelanguage.googleapis.test/upload/v1beta/files?upload_id=sess-42'
              }
            })
          }
          if (url.includes('upload_id=sess-42')) {
            expect(headers.get('x-goog-upload-command')).toBe('upload, finalize')
            expect(headers.get('x-goog-upload-offset')).toBe('0')
            return new Response(
              JSON.stringify({
                file: {
                  name: 'files/tmp-audio-42',
                  uri: 'https://generativelanguage.googleapis.test/v1beta/files/tmp-audio-42'
                }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
          if (url.endsWith(':generateContent')) {
            const payload = JSON.parse(String(init?.body ?? '{}')) as {
              contents: { parts: { fileData?: { mimeType: string; fileUri: string } }[] }[]
            }
            expect(payload.contents[0]?.parts[0]).toEqual({
              fileData: {
                mimeType: 'audio/mpeg',
                fileUri: 'https://generativelanguage.googleapis.test/v1beta/files/tmp-audio-42'
              }
            })
            if (failGenerate) {
              throw new Error('simulated generateContent crash')
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            text: 'Large chunk transcript',
                            segments: [
                              {
                                speaker: 'Speaker 1',
                                start: 0,
                                end: 120,
                                text: 'Large chunk transcript'
                              }
                            ]
                          })
                        }
                      ]
                    }
                  }
                ]
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
          if (method === 'DELETE' && url.endsWith('/v1beta/files/tmp-audio-42')) {
            return new Response('', { status: 200 })
          }
          throw new Error(`Unexpected request: ${method} ${url}`)
        }
      })

      expect(sequence.map((s) => `${s.method} ${s.url}`)).toEqual([
        'POST https://generativelanguage.googleapis.test/upload/v1beta/files',
        'POST https://generativelanguage.googleapis.test/upload/v1beta/files?upload_id=sess-42',
        'POST https://generativelanguage.googleapis.test/v1beta/models/gemini-transcribe-1:generateContent',
        'DELETE https://generativelanguage.googleapis.test/v1beta/files/tmp-audio-42'
      ])
      if (failGenerate) {
        expect(result.status).toBe(502)
      } else {
        expect(result.status).toBe(200)
        expect(result.durationSec).toBe(120)
      }
    }
  })

  it('rejects unsafe Files API file.name without issuing DELETE and redacts errors on STT failure', async () => {
    const config = buildTestConfig({ MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini' })
    const largeAudio = Buffer.alloc(GEMINI_INLINE_MAX_BYTES + 16, 0x33)
    const methods: string[] = []

    const badNameRes = await forwardTranscription({
      config,
      file: new Blob([largeAudio], { type: 'audio/mpeg' }),
      fileName: 'a.mp3',
      model: 'gemini-4-neon',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        methods.push(`${init?.method ?? 'GET'} ${url}`)
        if (url.endsWith('/upload/v1beta/files')) {
          return new Response('', {
            status: 200,
            headers: {
              'x-goog-upload-url':
                'https://generativelanguage.googleapis.test/upload/v1beta/files?upload_id=bad'
            }
          })
        }
        return new Response(
          JSON.stringify({
            file: {
              name: 'files/../../evil',
              uri: 'https://generativelanguage.googleapis.test/v1beta/files/evil'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    expect(badNameRes.status).toBe(502)
    expect(methods.some((m) => m.startsWith('DELETE'))).toBe(false)

    // Redaction on 429 error & invalid JSON without leaking transcript or key
    const errRes = await forwardTranscription({
      config,
      file: new Blob([Buffer.from('tiny')], { type: 'audio/mpeg' }),
      fileName: 'a.mp3',
      model: 'gemini-4-neon',
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: `Quota hit for ${TEST_GEMINI_KEY}` } }), {
          status: 429,
          headers: { 'content-type': 'application/json' }
        })
    })
    expect(errRes.status).toBe(429)
    const serialized = JSON.stringify(errRes.body)
    expect(serialized).not.toContain(TEST_GEMINI_KEY)
    expect(serialized).toContain('[REDACTED]')
  })

  it('rejects off-origin Files API fileUri while still running finally DELETE on validated file.name', async () => {
    const config = buildTestConfig({ MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini' })
    const largeAudio = Buffer.alloc(GEMINI_INLINE_MAX_BYTES + 16, 0x44)
    const sequence: string[] = []

    const res = await forwardTranscription({
      config,
      file: new Blob([largeAudio], { type: 'audio/mpeg' }),
      fileName: 'off-origin.mp3',
      model: 'gemini-4-neon',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method ?? 'GET'
        sequence.push(`${method} ${url}`)
        if (url.endsWith('/upload/v1beta/files')) {
          return new Response('', {
            status: 200,
            headers: {
              'x-goog-upload-url':
                'https://generativelanguage.googleapis.test/upload/v1beta/files?upload_id=off1'
            }
          })
        }
        if (url.includes('upload_id=off1')) {
          return new Response(
            JSON.stringify({
              file: {
                name: 'files/tmp-audio-offorigin',
                uri: 'https://evil.example/steal'
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (method === 'DELETE' && url.endsWith('/v1beta/files/tmp-audio-offorigin')) {
          return new Response('', { status: 200 })
        }
        throw new Error(`Unexpected request: ${method} ${url}`)
      }
    })

    expect(res.status).toBe(502)
    expect(sequence).toEqual([
      'POST https://generativelanguage.googleapis.test/upload/v1beta/files',
      'POST https://generativelanguage.googleapis.test/upload/v1beta/files?upload_id=off1',
      'DELETE https://generativelanguage.googleapis.test/v1beta/files/tmp-audio-offorigin'
    ])
    expect(sequence.some((entry) => entry.includes(':generateContent'))).toBe(false)
  })
})
