import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  STT_BITRATE,
  STT_EXT,
  STT_MIME,
  STT_SAMPLE_RATE,
  prepareSttUpload,
  sttPrepareArgs
} from './stt-prepare'
import { openAiErrorMessage } from './openai-stt'
import { sttErrorMessage } from './xai-stt'

describe('sttPrepareArgs', () => {
  it('downmixes to mono 16 kHz 48 kbps MP3 for upload', () => {
    expect(sttPrepareArgs('/rec/audio.wav', '/tmp/audio.mp3')).toEqual([
      '-hide_banner',
      '-y',
      '-i',
      '/rec/audio.wav',
      '-ac',
      '1',
      '-ar',
      String(STT_SAMPLE_RATE),
      '-c:a',
      'libmp3lame',
      '-b:a',
      STT_BITRATE,
      '/tmp/audio.mp3'
    ])
    expect(STT_SAMPLE_RATE).toBe(16_000)
    expect(STT_BITRATE).toBe('48k')
    expect(STT_MIME).toBe('audio/mpeg')
    expect(STT_EXT).toBe('mp3')
  })
})

describe('prepareSttUpload uniform 16 kHz mono 48 kbps re-encode', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('re-encodes library mp3 to 16 kHz mono 48 kbps in a temp dir without mutating the source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-stt-lib-'))
    dirs.push(dir)
    const audioPath = join(dir, 'audio.mp3')
    writeFileSync(audioPath, 'library-96k-stereo')
    const runFfmpeg = vi.fn(async (_ffmpeg: string, args: string[]) => {
      writeFileSync(args[args.length - 1]!, 'encoded-48k-mono')
    })

    const prepared = await prepareSttUpload(audioPath, {
      resolveFfmpeg: async () => 'ffmpeg',
      runFfmpeg
    })

    expect(runFfmpeg).toHaveBeenCalledTimes(1)
    expect(runFfmpeg.mock.calls[0]?.[1]).toEqual(sttPrepareArgs(audioPath, prepared.path))
    expect(prepared.path).not.toBe(audioPath)
    expect(prepared.mimeType).toBe(STT_MIME)
    expect(prepared.fileName).toBe('audio.mp3')
    expect(prepared.bitrate).toBe('48k')
    expect(readFileSync(prepared.path, 'utf8')).toBe('encoded-48k-mono')

    await prepared.cleanup()
    expect(readFileSync(audioPath, 'utf8')).toBe('library-96k-stereo')
    expect(existsSync(prepared.path)).toBe(false)
  })

  it('re-encodes legacy wav to 16 kHz mono 48 kbps mp3 and cleans up temp dir on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-stt-wav-'))
    dirs.push(dir)
    const audioPath = join(dir, 'audio.wav')
    writeFileSync(audioPath, 'wav')
    let createdOut = ''
    await expect(
      prepareSttUpload(audioPath, {
        resolveFfmpeg: async () => 'ffmpeg',
        runFfmpeg: async (_ffmpeg, args) => {
          createdOut = args[args.length - 1] ?? ''
          throw new Error('encode boom')
        }
      })
    ).rejects.toThrow('encode boom')
    expect(createdOut).not.toBe('')
    expect(existsSync(createdOut)).toBe(false)
  })
})

describe('STT payload errors', () => {
  it('maps xAI 413 to a clear size message without Cloudflare HTML', () => {
    const html = '<html><title>413 Payload Too Large</title>cloudflare</html>'
    expect(sttErrorMessage(413, html)).toContain('too large')
    expect(sttErrorMessage(413, html)).not.toContain('cloudflare')
  })

  it('maps OpenAI 413 to a clear size message', () => {
    expect(openAiErrorMessage(413, 'Payload Too Large', 'Speech-to-text')).toContain('25 MB')
  })
})
