import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordingLayout } from '../recording/layout'
import { emptyMeta } from '../recording/meta'
import { migrateLibraryWavs, scanRecordings, writeMeta } from '../recording/store'
import { saveTranscript } from '../transcript/job'
import {
  STT_CHECKPOINT_VERSION,
  loadSttCheckpoint,
  saveSttCheckpoint,
  sttCheckpointKey,
  type SttCheckpointFingerprint
} from './stt-checkpoint'
import { transcribeChunks } from './stt-chunk'
import { pieceFromDiarizedPayload } from './stt-stitch'

describe('stt-checkpoint persistence, resume, and invalidation', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-ckpt-'))
    dirs.push(dir)
    return dir
  }

  function makeFingerprint(patch?: Partial<SttCheckpointFingerprint>): SttCheckpointFingerprint {
    return {
      audioSize: 43_200_000,
      audioMtimeMs: 1_700_000_000_000,
      provider: 'openai',
      model: 'gpt-4o-transcribe-diarize',
      chunkMaxSeconds: 1200,
      overlapSeconds: 8,
      totalChunks: 6,
      ...patch
    }
  }

  it('persists per-chunk progress and resumes cleanly after chunk 4 of 6 fails', async () => {
    const dir = tempDir()
    const checkpointPath = join(dir, 'stt-checkpoint.json')
    const fingerprint = makeFingerprint()
    const chunks = Array.from({ length: 6 }, (_, index) => ({
      path: join(dir, `chunk-00${index}.mp3`),
      fileName: `chunk-00${index}.mp3`,
      offsetSec: index === 0 ? 0 : index * 1192 - 8,
      overlapSec: index === 0 ? 0 : 8
    }))

    const firstAttemptPosted: string[] = []
    await expect(
      transcribeChunks({
        chunks,
        model: fingerprint.model,
        createdAt: '2026-10-01T00:00:00.000Z',
        timelineEndSec: 7152,
        checkpoint: { path: checkpointPath, fingerprint },
        toPiece: pieceFromDiarizedPayload,
        post: async (chunk, onWaiting) => {
          firstAttemptPosted.push(chunk.fileName)
          onWaiting()
          if (chunk.fileName === 'chunk-003.mp3') {
            throw new Error('Wi-Fi dropped')
          }
          return {
            text: `Chunk ${chunk.fileName}`,
            segments: [{ speaker: 'A', start: 0, end: 10, text: `Line ${chunk.fileName}` }]
          }
        }
      })
    ).rejects.toThrow('Wi-Fi dropped')

    expect(firstAttemptPosted).toEqual([
      'chunk-000.mp3',
      'chunk-001.mp3',
      'chunk-002.mp3',
      'chunk-003.mp3'
    ])
    expect(existsSync(checkpointPath)).toBe(true)

    const saved = await loadSttCheckpoint(checkpointPath, fingerprint)
    expect(Array.from(saved.keys())).toEqual(['single:0', 'single:1', 'single:2'])

    const retryPosted: string[] = []
    const progressEvents: Array<{ index: number; phase: string }> = []
    const doc = await transcribeChunks({
      chunks,
      model: fingerprint.model,
      createdAt: '2026-10-01T00:00:00.000Z',
      timelineEndSec: 7152,
      checkpoint: { path: checkpointPath, fingerprint },
      toPiece: pieceFromDiarizedPayload,
      onProgress: (event) => progressEvents.push({ index: event.index, phase: event.phase }),
      post: async (chunk, onWaiting) => {
        retryPosted.push(chunk.fileName)
        onWaiting()
        return {
          text: `Chunk ${chunk.fileName}`,
          segments: [{ speaker: 'A', start: 0, end: 10, text: `Line ${chunk.fileName}` }]
        }
      }
    })

    // Already-completed chunks 0, 1, 2 are skipped; only 3, 4, 5 are transcribed.
    expect(retryPosted).toEqual(['chunk-003.mp3', 'chunk-004.mp3', 'chunk-005.mp3'])
    expect(progressEvents.slice(0, 3)).toEqual([
      { index: 0, phase: 'cached' },
      { index: 1, phase: 'cached' },
      { index: 2, phase: 'cached' }
    ])
    expect(progressEvents[3]).toEqual({ index: 3, phase: 'uploading' })
    expect(doc.segments).toHaveLength(6)
    // Checkpoint remains until saveTranscript atomically writes transcript.json.
    expect(existsSync(checkpointPath)).toBe(true)
  })

  it('invalidates stale checkpoints when fingerprint fields change or JSON is corrupt', async () => {
    const dir = tempDir()
    const checkpointPath = join(dir, 'stt-checkpoint.json')
    const base = makeFingerprint({ totalChunks: 2 })
    await saveSttCheckpoint(
      checkpointPath,
      base,
      new Map([
        [
          sttCheckpointKey('single', 0),
          {
            track: 'single',
            trackIndex: 0,
            index: 0,
            offsetMs: 0,
            overlapMs: 0,
            piece: { text: 'Hi', language: 'en', segments: [], words: [] }
          }
        ]
      ])
    )

    expect((await loadSttCheckpoint(checkpointPath, base)).size).toBe(1)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, audioSize: 99 }))).size
    ).toBe(0)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, audioMtimeMs: 123 })))
        .size
    ).toBe(0)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, provider: 'xai-key' })))
        .size
    ).toBe(0)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, model: 'whisper-1' })))
        .size
    ).toBe(0)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, chunkMaxSeconds: 600 })))
        .size
    ).toBe(0)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, overlapSeconds: 4 })))
        .size
    ).toBe(0)
    expect(
      (await loadSttCheckpoint(checkpointPath, makeFingerprint({ ...base, totalChunks: 3 }))).size
    ).toBe(0)

    writeFileSync(checkpointPath, '{not valid json', 'utf8')
    expect((await loadSttCheckpoint(checkpointPath, base)).size).toBe(0)

    writeFileSync(
      checkpointPath,
      JSON.stringify({ version: STT_CHECKPOINT_VERSION + 1, fingerprint: base, completed: [] }),
      'utf8'
    )
    expect((await loadSttCheckpoint(checkpointPath, base)).size).toBe(0)
  })

  it('removes stt-checkpoint.json only after atomic transcript.json write and is ignored by library scan/migration', async () => {
    const recordingsDir = tempDir()
    const id = '2026-10-01T10-00-00-000Z'
    const layout = recordingLayout(recordingsDir, id)
    mkdirSync(layout.dir, { recursive: true })
    writeFileSync(layout.audioPath, 'mp3-data')
    const meta = emptyMeta({ id, startedAt: '2026-10-01T10:00:00.000Z', durationMs: 60_000 })
    await writeMeta(recordingsDir, meta)
    await saveSttCheckpoint(
      layout.sttCheckpointPath,
      makeFingerprint({ totalChunks: 2 }),
      new Map()
    )

    // scanRecordings and migrateLibraryWavs ignore stt-checkpoint.json cleanly.
    const encode = vi.fn(async () => {})
    await migrateLibraryWavs(recordingsDir, { encode })
    expect(encode).not.toHaveBeenCalled()
    expect(existsSync(layout.sttCheckpointPath)).toBe(true)

    const listed = await scanRecordings(recordingsDir, { migrate: false })
    expect(listed).toHaveLength(1)
    expect(listed[0]?.flags.hasTranscript).toBe(false)
    expect(existsSync(layout.sttCheckpointPath)).toBe(true)

    // saveTranscript atomically writes transcript.json and then deletes stt-checkpoint.json.
    await saveTranscript({
      recordingsDir,
      meta,
      document: {
        text: 'Hello world',
        language: 'en',
        durationSec: 60,
        words: [],
        segments: [
          {
            speakerId: 'speaker-1',
            speakerLabel: 'Speaker 1',
            start: 0,
            end: 5,
            text: 'Hello world'
          }
        ],
        model: 'gpt-4o-transcribe-diarize',
        createdAt: '2026-10-01T10:01:00.000Z'
      }
    })

    expect(existsSync(layout.transcriptPath)).toBe(true)
    expect(JSON.parse(readFileSync(layout.transcriptPath, 'utf8')).text).toBe('Hello world')
    expect(existsSync(layout.sttCheckpointPath)).toBe(false)
  })

  it('resumes dual-track checkpoints across local and remote tracks using composite keys', async () => {
    const dir = tempDir()
    const checkpointPath = join(dir, 'stt-checkpoint.json')
    const fingerprint = makeFingerprint({
      totalChunks: 2,
      audioChannels: 'dual-track',
      tracks: [
        { track: 'local', silent: false, chunkCount: 1 },
        { track: 'remote', silent: false, chunkCount: 1 }
      ]
    })
    const chunks = [
      {
        path: join(dir, 'local.mp3'),
        fileName: 'local.mp3',
        offsetSec: 0,
        overlapSec: 0,
        channel: 'local' as const,
        fixedSpeakerLabel: 'You',
        trackIndex: 0
      },
      {
        path: join(dir, 'remote.mp3'),
        fileName: 'remote.mp3',
        offsetSec: 0,
        overlapSec: 0,
        channel: 'remote' as const,
        trackIndex: 0
      }
    ]

    await expect(
      transcribeChunks({
        chunks,
        model: fingerprint.model,
        createdAt: '2026-10-01T00:00:00.000Z',
        timelineEndSec: 10,
        checkpoint: { path: checkpointPath, fingerprint },
        toPiece: pieceFromDiarizedPayload,
        post: async (chunk) => {
          if (chunk.fileName === 'remote.mp3') throw new Error('network blip')
          return {
            text: 'Local intro',
            segments: [{ speaker: 'A', start: 0, end: 2, text: 'Local intro' }]
          }
        }
      })
    ).rejects.toThrow('network blip')

    const saved = await loadSttCheckpoint(checkpointPath, fingerprint)
    expect(Array.from(saved.keys())).toEqual(['local:0'])

    const retryPosted: string[] = []
    const doc = await transcribeChunks({
      chunks,
      model: fingerprint.model,
      createdAt: '2026-10-01T00:00:00.000Z',
      timelineEndSec: 10,
      checkpoint: { path: checkpointPath, fingerprint },
      toPiece: pieceFromDiarizedPayload,
      post: async (chunk) => {
        retryPosted.push(chunk.fileName)
        return {
          text: 'Remote reply',
          segments: [{ speaker: 'A', start: 2.5, end: 5, text: 'Remote reply' }]
        }
      }
    })

    expect(retryPosted).toEqual(['remote.mp3'])
    expect(
      doc.segments.map((s) => ({ id: s.speakerId, label: s.speakerLabel, text: s.text }))
    ).toEqual([
      { id: 'speaker-local', label: 'You', text: 'Local intro' },
      { id: 'speaker-1', label: 'Speaker 1', text: 'Remote reply' }
    ])
  })

  it('invalidates dual-track checkpoint when track layout changes even with identical totalChunks', async () => {
    const dir = tempDir()
    const checkpointPath = join(dir, 'stt-checkpoint.json')
    const oldFingerprint = makeFingerprint({
      totalChunks: 2,
      audioChannels: 'dual-track',
      tracks: [
        { track: 'local', silent: false, chunkCount: 1 },
        { track: 'remote', silent: false, chunkCount: 1 }
      ]
    })
    await saveSttCheckpoint(
      checkpointPath,
      oldFingerprint,
      new Map([
        [
          sttCheckpointKey('local', 0),
          {
            track: 'local',
            trackIndex: 0,
            index: 0,
            offsetMs: 0,
            overlapMs: 0,
            piece: {
              text: 'Cached local line',
              language: 'en',
              segments: [{ speakerKey: 'A', start: 0, end: 2, text: 'Cached local line' }],
              words: []
            }
          }
        ]
      ])
    )

    // Same totalChunks (2), but now local is silent and remote has 2 chunks: must discard stale checkpoint!
    const newFingerprint = makeFingerprint({
      totalChunks: 2,
      audioChannels: 'dual-track',
      tracks: [
        { track: 'local', silent: true, chunkCount: 0 },
        { track: 'remote', silent: false, chunkCount: 2 }
      ]
    })
    expect((await loadSttCheckpoint(checkpointPath, newFingerprint)).size).toBe(0)

    const posted: string[] = []
    const doc = await transcribeChunks({
      chunks: [
        {
          path: join(dir, 'remote-chunk-000.mp3'),
          fileName: 'remote-chunk-000.mp3',
          offsetSec: 0,
          overlapSec: 0,
          channel: 'remote',
          trackIndex: 0
        },
        {
          path: join(dir, 'remote-chunk-001.mp3'),
          fileName: 'remote-chunk-001.mp3',
          offsetSec: 1184,
          overlapSec: 8,
          channel: 'remote',
          trackIndex: 1
        }
      ],
      model: newFingerprint.model,
      createdAt: '2026-10-01T00:00:00.000Z',
      timelineEndSec: 1500,
      checkpoint: { path: checkpointPath, fingerprint: newFingerprint },
      toPiece: pieceFromDiarizedPayload,
      post: async (chunk) => {
        posted.push(chunk.fileName)
        return {
          text: `Fresh ${chunk.fileName}`,
          segments: [{ speaker: 'A', start: 0, end: 5, text: `Fresh ${chunk.fileName}` }]
        }
      }
    })

    expect(posted).toEqual(['remote-chunk-000.mp3', 'remote-chunk-001.mp3'])
    expect(doc.segments.every((s) => s.speakerId !== 'speaker-local')).toBe(true)
    expect(doc.text).not.toContain('Cached local line')
  })
})
