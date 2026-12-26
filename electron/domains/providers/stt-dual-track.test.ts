import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transcribeWithAuth } from './dispatch'
import {
  STT_BITRATE,
  STT_MIME,
  isTrackSilent,
  parseVolumeDetectDb,
  prepareDualTrackSttUpload,
  sttDualTrackSplitArgs
} from './stt-prepare'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('dual-track STT preparation', () => {
  it('builds a single-pass ffmpeg channelsplit command for L and R mono 16kHz 48k MP3 streams', () => {
    expect(sttDualTrackSplitArgs('/rec/audio.mp3', '/tmp/local.mp3', '/tmp/remote.mp3')).toEqual([
      '-hide_banner',
      '-y',
      '-i',
      '/rec/audio.mp3',
      '-filter_complex',
      'channelsplit=channel_layout=stereo[L][R]',
      '-map',
      '[L]',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '48k',
      '/tmp/local.mp3',
      '-map',
      '[R]',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '48k',
      '/tmp/remote.mp3'
    ])
  })

  it('parses volumedetect stderr and identifies silent vs active tracks', () => {
    const active = parseVolumeDetectDb(
      '[Parsed_volumedetect_0] mean_volume: -24.5 dB\n[Parsed_volumedetect_0] max_volume: -4.2 dB\n'
    )
    expect(active).toEqual({ meanVolumeDb: -24.5, maxVolumeDb: -4.2 })
    expect(isTrackSilent(active)).toBe(false)

    const silent = parseVolumeDetectDb(
      '[Parsed_volumedetect_0] mean_volume: -91.0 dB\n[Parsed_volumedetect_0] max_volume: -91.0 dB\n'
    )
    expect(silent).toEqual({ meanVolumeDb: -91, maxVolumeDb: -91 })
    expect(isTrackSilent(silent)).toBe(true)
    expect(isTrackSilent({ meanVolumeDb: null, maxVolumeDb: null })).toBe(false)
  })

  it('prepares both mono tracks and flags a silent right track', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-dual-prep-'))
    dirs.push(dir)
    const audioPath = join(dir, 'audio.mp3')
    writeFileSync(audioPath, 'stereo-mp3')

    const prepared = await prepareDualTrackSttUpload(audioPath, {
      resolveFfmpeg: async () => 'ffmpeg',
      runFfmpeg: async (_ffmpeg, args) => {
        const localOut = args[args.indexOf('[L]') + 9]!
        const remoteOut = args[args.length - 1]!
        writeFileSync(localOut, 'local-audio')
        writeFileSync(remoteOut, 'remote-silence')
      },
      probeEnergy: async (trackPath) =>
        trackPath.endsWith('local.mp3')
          ? { meanVolumeDb: -22, maxVolumeDb: -5 }
          : { meanVolumeDb: -91, maxVolumeDb: -91 }
    })

    expect(prepared.local.silent).toBe(false)
    expect(prepared.remote.silent).toBe(true)
    await prepared.cleanup()
  })
})

describe('dual-track STT dispatch & chronological stitching', () => {
  it('transcribes local as You and remote as Speaker 1/2 and merges chronologically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-dual-dispatch-'))
    dirs.push(dir)
    const sourcePath = join(dir, 'audio.mp3')
    const localPath = join(dir, 'local.mp3')
    const remotePath = join(dir, 'remote.mp3')
    writeFileSync(sourcePath, 'stereo')
    writeFileSync(localPath, 'local-mp3')
    writeFileSync(remotePath, 'remote-mp3')

    const uploadedNames: string[] = []
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      const file = form.get('file') as File
      uploadedNames.push(file.name)
      const payload =
        file.name === 'local.mp3'
          ? {
              text: 'Hello team. Sounds good.',
              language: 'en',
              segments: [
                { speaker: 'A', start: 0.5, end: 2.0, text: 'Hello team.' },
                { speaker: 'B', start: 6.0, end: 7.5, text: 'Sounds good.' }
              ]
            }
          : {
              text: 'Hi! Ready to start?',
              language: 'en',
              segments: [
                { speaker: 'A', start: 2.5, end: 4.0, text: 'Hi!' },
                { speaker: 'B', start: 4.2, end: 5.5, text: 'Ready to start?' }
              ]
            }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as unknown as typeof fetch

    const doc = await transcribeWithAuth({
      auth: { provider: 'openai', token: 'sk-test', model: 'gpt-4o-transcribe-diarize' },
      audioPath: sourcePath,
      audioChannels: 'dual-track',
      fetchImpl: fetchMock,
      probeDurationSec: async () => 10,
      prepareDualTrack: async () => ({
        local: {
          path: localPath,
          fileName: 'local.mp3',
          silent: false,
          energy: { meanVolumeDb: -20, maxVolumeDb: -4 }
        },
        remote: {
          path: remotePath,
          fileName: 'remote.mp3',
          silent: false,
          energy: { meanVolumeDb: -22, maxVolumeDb: -6 }
        },
        mimeType: STT_MIME,
        bitrate: STT_BITRATE,
        cleanup: async () => undefined
      })
    })

    expect(uploadedNames).toEqual(['local.mp3', 'remote.mp3'])
    expect(
      doc.segments.map((s) => ({ id: s.speakerId, label: s.speakerLabel, text: s.text }))
    ).toEqual([
      { id: 'speaker-local', label: 'You', text: 'Hello team.' },
      { id: 'speaker-1', label: 'Speaker 1', text: 'Hi!' },
      { id: 'speaker-2', label: 'Speaker 2', text: 'Ready to start?' },
      { id: 'speaker-local', label: 'You', text: 'Sounds good.' }
    ])
  })

  it('skips transcribing a silent remote track so we do not pay for silence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-dual-silent-'))
    dirs.push(dir)
    const sourcePath = join(dir, 'audio.mp3')
    const localPath = join(dir, 'local.mp3')
    const remotePath = join(dir, 'remote.mp3')
    writeFileSync(sourcePath, 'stereo')
    writeFileSync(localPath, 'local-mp3')
    writeFileSync(remotePath, 'remote-silence')

    const uploadedNames: string[] = []
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      const file = form.get('file') as File
      uploadedNames.push(file.name)
      return new Response(
        JSON.stringify({
          text: 'Solo voice note.',
          language: 'en',
          segments: [{ speaker: 'A', start: 0, end: 2, text: 'Solo voice note.' }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as unknown as typeof fetch

    const doc = await transcribeWithAuth({
      auth: { provider: 'openai', token: 'sk-test', model: 'gpt-4o-transcribe-diarize' },
      audioPath: sourcePath,
      audioChannels: 'dual-track',
      fetchImpl: fetchMock,
      probeDurationSec: async () => 5,
      prepareDualTrack: async () => ({
        local: {
          path: localPath,
          fileName: 'local.mp3',
          silent: false,
          energy: { meanVolumeDb: -20, maxVolumeDb: -4 }
        },
        remote: {
          path: remotePath,
          fileName: 'remote.mp3',
          silent: true,
          energy: { meanVolumeDb: -91, maxVolumeDb: -91 }
        },
        mimeType: STT_MIME,
        bitrate: STT_BITRATE,
        cleanup: async () => undefined
      })
    })

    expect(uploadedNames).toEqual(['local.mp3'])
    expect(doc.segments).toHaveLength(1)
    expect(doc.segments[0]?.speakerId).toBe('speaker-local')
    expect(doc.segments[0]?.speakerLabel).toBe('You')
  })
})
