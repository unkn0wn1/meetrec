import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recordingLayout } from './layout'
import { emptyMeta } from './meta'
import { INTERRUPTED_UPLOAD_ERROR, recoverInterruptedRecordings } from './recovery'
import { hasSessionJournal, writeSessionJournal } from './session-journal'
import { readMeta, writeMeta } from './store'

describe('recoverInterruptedRecordings', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function makeRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-recover-'))
    dirs.push(root)
    return root
  }

  it('recovers a crashed session with session.json + segments, sets recovered: true, and cleans up', async () => {
    const root = makeRoot()
    const id = '2026-09-25T10-00-00-000Z-crash1'
    const layout = recordingLayout(root, id)
    mkdirSync(layout.segmentsDir, { recursive: true })
    writeFileSync(join(layout.segmentsDir, 'seg-00000.mp3'), 'seg-0')
    writeFileSync(join(layout.segmentsDir, 'seg-00001.mp3'), 'seg-1')
    await writeMeta(
      root,
      emptyMeta({
        id,
        startedAt: '2026-09-25T10:00:00.000Z',
        title: 'Product Sync',
        captureMode: 'mix'
      })
    )
    await writeSessionJournal(layout.dir, {
      recordingId: id,
      startedAt: '2026-09-25T10:00:00.000Z',
      lastSeenAt: '2026-09-25T10:00:22.000Z',
      segmentDir: layout.segmentsDir,
      format: 'mp3-segments',
      pid: 9999,
      status: 'recording'
    })

    const summary = await recoverInterruptedRecordings(root, {
      finalizeSegments: async ({ outputPath }) => {
        writeFileSync(outputPath, 'concat-mp3')
        return { outputPath, bytes: 10, segmentCount: 2, durationMs: 21_500 }
      }
    })

    expect(summary.failed).toEqual([])
    expect(summary.cleanedEmpty).toEqual([])
    expect(summary.recovered).toEqual([
      { id, title: 'Product Sync', durationMs: 21_500, segmentCount: 2 }
    ])

    const meta = await readMeta(root, id)
    expect(meta?.recovered).toBe(true)
    expect(meta?.endedAt).toBe('2026-09-25T10:00:22.000Z')
    expect(meta?.durationMs).toBe(21_500)
    expect(meta?.paths.audio).toBe('audio.mp3')
    expect(readFileSync(layout.audioPath, 'utf8')).toBe('concat-mp3')
    expect(await hasSessionJournal(layout.dir)).toBe(false)
    expect(existsSync(layout.segmentsDir)).toBe(false)
  })

  it('recovers orphaned segments/ folder without session.json using single-segment fast path', async () => {
    const root = makeRoot()
    const id = '2026-09-25T11-00-00-000Z-orphan'
    const layout = recordingLayout(root, id)
    mkdirSync(layout.segmentsDir, { recursive: true })
    writeFileSync(join(layout.segmentsDir, 'seg-00000.mp3'), Buffer.alloc(120_000, 0xaa))

    const summary = await recoverInterruptedRecordings(root, {
      probeDurationMs: async () => null,
      now: () => Date.parse('2026-09-25T11:00:10.000Z')
    })

    expect(summary.recovered).toHaveLength(1)
    expect(summary.recovered[0]?.id).toBe(id)
    expect(summary.recovered[0]?.durationMs).toBeGreaterThan(0)
    expect(existsSync(layout.audioPath)).toBe(true)
    expect(existsSync(layout.segmentsDir)).toBe(false)
    const meta = await readMeta(root, id)
    expect(meta?.recovered).toBe(true)
    expect(meta?.durationMs).toBeGreaterThan(0)
  })

  it('finishes recovery when crash occurred after audio.mp3 rename before meta/cleanup', async () => {
    const root = makeRoot()
    const id = '2026-09-25T12-00-00-000Z-postrn'
    const layout = recordingLayout(root, id)
    mkdirSync(layout.segmentsDir, { recursive: true })
    writeFileSync(layout.audioPath, 'already-renamed-mp3')
    await writeMeta(root, emptyMeta({ id, startedAt: '2026-09-25T12:00:00.000Z' }))
    await writeSessionJournal(layout.dir, {
      recordingId: id,
      startedAt: '2026-09-25T12:00:00.000Z',
      lastSeenAt: '2026-09-25T12:01:00.000Z',
      segmentDir: layout.segmentsDir,
      format: 'mp3-segments',
      pid: 777,
      status: 'finalizing'
    })

    const summary = await recoverInterruptedRecordings(root, {
      probeDurationMs: async () => 59_800
    })

    expect(summary.recovered).toHaveLength(1)
    expect(summary.recovered[0]?.durationMs).toBe(59_800)
    const meta = await readMeta(root, id)
    expect(meta?.recovered).toBe(true)
    expect(meta?.durationMs).toBe(59_800)
    expect(await hasSessionJournal(layout.dir)).toBe(false)
    expect(existsSync(layout.segmentsDir)).toBe(false)
  })

  it('removes empty broken folders with 0 audio segments instead of leaving durationMs: 0', async () => {
    const root = makeRoot()
    const id = '2026-09-25T13-00-00-000Z-empty1'
    const layout = recordingLayout(root, id)
    mkdirSync(layout.segmentsDir, { recursive: true })
    writeFileSync(join(layout.segmentsDir, 'seg-00000.mp3'), '')
    await writeMeta(root, emptyMeta({ id, startedAt: '2026-09-25T13:00:00.000Z' }))
    await writeSessionJournal(layout.dir, {
      recordingId: id,
      startedAt: '2026-09-25T13:00:00.000Z',
      lastSeenAt: '2026-09-25T13:00:01.000Z',
      segmentDir: layout.segmentsDir,
      format: 'mp3-segments',
      pid: 555,
      status: 'recording'
    })

    const summary = await recoverInterruptedRecordings(root)

    expect(summary.recovered).toEqual([])
    expect(summary.cleanedEmpty).toEqual([id])
    expect(existsSync(layout.dir)).toBe(false)
  })

  it('excludes any currently active recording from recovery', async () => {
    const root = makeRoot()
    const activeId = '2026-09-25T14-00-00-000Z-active'
    const layout = recordingLayout(root, activeId)
    mkdirSync(layout.segmentsDir, { recursive: true })
    writeFileSync(join(layout.segmentsDir, 'seg-00000.mp3'), 'live-audio')
    await writeSessionJournal(layout.dir, {
      recordingId: activeId,
      startedAt: '2026-09-25T14:00:00.000Z',
      lastSeenAt: '2026-09-25T14:00:10.000Z',
      segmentDir: layout.segmentsDir,
      format: 'mp3-segments',
      pid: process.pid,
      status: 'recording'
    })

    const summary = await recoverInterruptedRecordings(root, {
      getActiveRecordingId: () => activeId
    })

    expect(summary.recovered).toEqual([])
    expect(summary.cleanedEmpty).toEqual([])
    expect(await hasSessionJournal(layout.dir)).toBe(true)
    expect(existsSync(join(layout.segmentsDir, 'seg-00000.mp3'))).toBe(true)
  })

  it('rewrites interrupted cloudStatus uploading to failed with retry message on startup, excluding active recordings', async () => {
    const root = makeRoot()
    const stuckId = '2026-09-25T15-00-00-000Z-stuck1'
    const activeId = '2026-09-25T16-00-00-000Z-activ2'

    for (const id of [stuckId, activeId]) {
      const layout = recordingLayout(root, id)
      mkdirSync(layout.dir, { recursive: true })
      writeFileSync(layout.audioPath, 'valid-mp3')
      await writeMeta(root, {
        ...emptyMeta({ id, startedAt: '2026-09-25T15:00:00.000Z', title: 'Sync' }),
        cloudStatus: 'uploading',
        cloudError: null,
        cloudProvider: 'google',
        paths: { audio: 'audio.mp3', transcript: 'transcript.json', summary: 'summary.md' }
      })
    }

    const summary = await recoverInterruptedRecordings(root, {
      getActiveRecordingId: () => activeId
    })

    expect(summary.failed).toEqual([])
    expect(summary.uploadsReset).toEqual([
      {
        recordingId: stuckId,
        cloudStatus: 'failed',
        cloudError: INTERRUPTED_UPLOAD_ERROR,
        cloudProvider: 'google'
      }
    ])
    const stuckMeta = await readMeta(root, stuckId)
    expect(stuckMeta?.cloudStatus).toBe('failed')
    expect(stuckMeta?.cloudError).toBe(INTERRUPTED_UPLOAD_ERROR)
    expect(stuckMeta?.cloudProvider).toBe('google')

    const activeMeta = await readMeta(root, activeId)
    expect(activeMeta?.cloudStatus).toBe('uploading')
    expect(activeMeta?.cloudError).toBeNull()
  })
})
