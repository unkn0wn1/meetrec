import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ActiveAuth } from './auth'
import { completeChatWithAuth } from './dispatch'
import { listProviderModels } from './list-models'
import { postOpenAiTranscription } from './openai-stt'
import { probeAi, probeVoice } from './probes'
import { needsSttSplit, transcribeChunks } from './stt-chunk'
import { pieceFromDiarizedPayload } from './stt-stitch'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe('org-proxy mid-job 401 single-retry, capabilities & routing', () => {
  it('recovers mid-chunk HTTP 401 with one serialized refresh and reuses the fresh token for later chunks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-proxy-stt-'))
    dirs.push(dir)
    const files = [join(dir, 'c0.mp3'), join(dir, 'c1.mp3'), join(dir, 'c2.mp3')]
    await Promise.all(files.map((f, i) => writeFile(f, Buffer.from(`chunk-${i}`))))

    const seenAuthHeaders: string[] = []
    let refreshCount = 0
    let activeToken = 'jwt-1'
    let chunkUploads = 0

    const auth: ActiveAuth = {
      provider: 'org-proxy',
      token: 'jwt-1',
      model: 'gpt-4o-transcribe-diarize',
      baseUrl: 'https://proxy.animalaid.org',
      proxyCapabilities: { diarize: true, maxUploadBytes: 10_000_000, maxChunkSeconds: 600 },
      refreshToken: async (failedToken) => {
        expect(failedToken).toBe('jwt-1')
        refreshCount += 1
        activeToken = 'jwt-2'
        return 'jwt-2'
      }
    }

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://proxy.animalaid.org/v1/audio/transcriptions')
      const header = new Headers(init?.headers).get('authorization') ?? ''
      seenAuthHeaders.push(header)
      chunkUploads += 1
      // Chunk 0 succeeds with jwt-1; Chunk 1 fails with 401 on jwt-1 (simulating 15m expiry), then succeeds on jwt-2.
      if (chunkUploads === 2 && header === 'Bearer jwt-1') {
        return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 })
      }
      if (chunkUploads >= 2 && header !== `Bearer ${activeToken}`) {
        return new Response(JSON.stringify({ error: { message: 'invalid' } }), { status: 401 })
      }
      return new Response(
        JSON.stringify({
          text: `Part ${chunkUploads}`,
          segments: [{ speaker: 'A', start: 0, end: 1, text: `Part ${chunkUploads}` }]
        }),
        { status: 200 }
      )
    }) as typeof fetch

    const doc = await transcribeChunks({
      chunks: [
        { path: files[0]!, fileName: 'c0.mp3', offsetSec: 0 },
        { path: files[1]!, fileName: 'c1.mp3', offsetSec: 600 },
        { path: files[2]!, fileName: 'c2.mp3', offsetSec: 1200 }
      ],
      model: auth.model,
      createdAt: '2026-12-26T00:00:00.000Z',
      timelineEndSec: 1800,
      post: (chunk, onWaiting) =>
        postOpenAiTranscription({
          apiKey: auth.token,
          audioPath: chunk.path,
          fileName: chunk.fileName,
          mimeType: 'audio/mpeg',
          model: auth.model,
          baseUrl: auth.baseUrl,
          diarize: auth.proxyCapabilities?.diarize,
          providerLabel: 'Organization proxy',
          fetchImpl,
          onWaiting,
          onUnauthorized: async (failedToken) => {
            const next = await auth.refreshToken!(failedToken)
            if (next) auth.token = next
            return next
          }
        }),
      toPiece: pieceFromDiarizedPayload
    })

    expect(refreshCount).toBe(1)
    expect(auth.token).toBe('jwt-2')
    // Chunk 0: jwt-1 (200), Chunk 1: jwt-1 (401) -> refresh -> jwt-2 (200), Chunk 2: jwt-2 (200).
    expect(seenAuthHeaders).toEqual([
      'Bearer jwt-1',
      'Bearer jwt-1',
      'Bearer jwt-2',
      'Bearer jwt-2'
    ])
    expect(doc.segments).toHaveLength(3)
  })

  it('never loops on a second 401 after refresh fails to authorize', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-proxy-401-'))
    dirs.push(dir)
    const audioPath = join(dir, 'a.mp3')
    await writeFile(audioPath, Buffer.from('abc'))

    let attempts = 0
    let refreshes = 0
    await expect(
      postOpenAiTranscription({
        apiKey: 'jwt-1',
        audioPath,
        model: 'gpt-4o-transcribe-diarize',
        baseUrl: 'https://proxy.animalaid.org',
        providerLabel: 'Organization proxy',
        fetchImpl: (async () => {
          attempts += 1
          return new Response('revoked', { status: 401 })
        }) as typeof fetch,
        onUnauthorized: async () => {
          refreshes += 1
          return 'jwt-2'
        }
      })
    ).rejects.toThrow(/Organization proxy rejected the session/)

    expect(attempts).toBe(2)
    expect(refreshes).toBe(1)
  })

  it('respects proxy capabilities (diarize: false, maxUploadBytes, maxChunkSeconds)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-proxy-cap-'))
    dirs.push(dir)
    const audioPath = join(dir, 'a.mp3')
    await writeFile(audioPath, Buffer.from('abc'))

    await postOpenAiTranscription({
      apiKey: 'jwt-1',
      audioPath,
      model: 'gpt-4o-transcribe-diarize',
      baseUrl: 'https://proxy.animalaid.org',
      diarize: false,
      fetchImpl: (async (_url, init) => {
        const form = init?.body as FormData
        expect(form.get('response_format')).toBe('json')
        expect(form.has('chunking_strategy')).toBe(false)
        return new Response(JSON.stringify({ text: 'ok' }), { status: 200 })
      }) as typeof fetch
    })

    expect(needsSttSplit(6_000_000, 300, { maxUploadBytes: 5_000_000, maxChunkSeconds: 600 })).toBe(
      true
    )
    expect(needsSttSplit(4_000_000, 700, { maxUploadBytes: 5_000_000, maxChunkSeconds: 600 })).toBe(
      true
    )
    expect(needsSttSplit(4_000_000, 500, { maxUploadBytes: 5_000_000, maxChunkSeconds: 600 })).toBe(
      false
    )
  })

  it('routes chat, probes, and model listing through ${baseUrl}/v1/* with 401 refresh', async () => {
    const urls: string[] = []
    let token = 'jwt-old'
    const refresh = async (): Promise<string> => {
      token = 'jwt-new'
      return token
    }

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      const bearer = new Headers(init?.headers).get('authorization')
      if (bearer === 'Bearer jwt-old') return new Response('expired', { status: 401 })
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'grok-voice-transcribe-2.0' }, { id: 'grok-4.5' }] }),
          { status: 200 }
        )
      }
      if (url.endsWith('/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: '' }), { status: 200 })
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }), {
        status: 200
      })
    }) as typeof fetch

    const auth: ActiveAuth = {
      provider: 'org-proxy',
      token: 'jwt-old',
      model: 'gpt-4.1-mini',
      baseUrl: 'https://proxy.animalaid.org',
      refreshToken: refresh,
      fetchImpl
    }
    const text = await completeChatWithAuth({
      auth,
      messages: [{ role: 'user', content: 'hello' }]
    })
    expect(text).toBe('hi')
    expect(auth.token).toBe('jwt-new')

    const listed = await listProviderModels({
      family: 'org-proxy',
      token: 'jwt-new',
      baseUrl: 'https://proxy.animalaid.org',
      fetchImpl
    })
    expect(listed).toEqual({
      voice: ['grok-voice-transcribe-2.0'],
      ai: ['grok-4.5']
    })

    const voiceProbe = await probeVoice({
      family: 'org-proxy',
      model: 'grok-voice-transcribe-2.0',
      token: 'jwt-new',
      supported: true,
      missingMessage: 'missing',
      baseUrl: 'https://proxy.animalaid.org',
      fetchImpl
    })
    const aiProbe = await probeAi({
      family: 'org-proxy',
      model: 'grok-4.5',
      token: 'jwt-new',
      supported: true,
      missingMessage: 'missing',
      baseUrl: 'https://proxy.animalaid.org',
      fetchImpl
    })
    expect(voiceProbe.state).toBe('pass')
    expect(aiProbe.state).toBe('pass')
    expect(urls).toContain('https://proxy.animalaid.org/v1/chat/completions')
    expect(urls).toContain('https://proxy.animalaid.org/v1/audio/transcriptions')
    expect(urls).toContain('https://proxy.animalaid.org/v1/models')
  })
})
