import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { XAI_STT_URL } from './models'
import { postXaiTranscription, sttErrorMessage } from './xai-stt'

describe('postXaiTranscription', () => {
  it('omits language by default for multilingual auto-detection and posts diarize + format', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-stt-xai-'))
    const audioPath = join(dir, 'audio.mp3')
    await writeFile(audioPath, Buffer.from('abc'))
    try {
      const payload = await postXaiTranscription({
        apiKey: 'xai-test',
        audioPath,
        model: 'grok-voice-transcribe-2.0',
        mimeType: 'audio/mpeg',
        fileName: 'audio.mp3',
        fetchImpl: (async (input, init) => {
          expect(String(input)).toBe(XAI_STT_URL)
          expect(new Headers(init?.headers).get('authorization')).toBe('Bearer xai-test')
          expect(init?.signal).toBeInstanceOf(AbortSignal)
          expect(init?.body).toBeInstanceOf(FormData)
          const form = init?.body as FormData
          expect(form.get('model')).toBe('grok-voice-transcribe-2.0')
          expect(form.get('diarize')).toBe('true')
          expect(form.has('language')).toBe(false)
          expect(form.get('format')).toBe('true')
          expect(form.has('chunking_strategy')).toBe(false)
          return new Response(JSON.stringify({ text: 'Bonjour', words: [] }), { status: 200 })
        }) as typeof fetch
      })
      expect(payload).toEqual({ text: 'Bonjour', words: [] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('includes language only when explicitly configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-stt-xai-lang-'))
    const audioPath = join(dir, 'audio.mp3')
    await writeFile(audioPath, Buffer.from('abc'))
    try {
      await postXaiTranscription({
        apiKey: 'xai-test',
        audioPath,
        model: 'grok-voice-transcribe-2.0',
        language: 'fr',
        mimeType: 'audio/mpeg',
        fileName: 'audio.mp3',
        fetchImpl: (async (_input, init) => {
          const form = init?.body as FormData
          expect(form.get('language')).toBe('fr')
          return new Response(JSON.stringify({ text: 'Bonjour', words: [] }), { status: 200 })
        }) as typeof fetch
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('xAI STT error handling', () => {
  it('blames credentials only on 401 and 403', () => {
    expect(sttErrorMessage(401, '{"error":"invalid key"}')).toContain(
      'xAI rejected the credentials'
    )
    expect(sttErrorMessage(403, '{"error":"forbidden"}')).toContain('xAI rejected the credentials')
  })

  it('surfaces the sanitized API error on HTTP 400 instead of blaming credentials', () => {
    const msg = sttErrorMessage(400, JSON.stringify({ error: { message: 'Unsupported codec' } }))
    expect(msg).not.toContain('rejected the credentials')
    expect(msg).toBe('Speech-to-text failed (400): Unsupported codec')
  })
})
