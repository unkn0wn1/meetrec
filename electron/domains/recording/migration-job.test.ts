import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recordingLayout } from './layout'
import { emptyMeta } from './meta'
import { createLibraryMigrationJob } from './migration-job'
import { writeMeta } from './store'

describe('createLibraryMigrationJob', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  it('deduplicates concurrent triggers and skips the active recording', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-migjob-'))
    dirs.push(root)
    const activeId = '2026-09-24T10-00-00-000Z-act001'
    const idleId = '2026-09-24T09-00-00-000Z-idl001'
    const activeLayout = recordingLayout(root, activeId)
    const idleLayout = recordingLayout(root, idleId)
    await writeMeta(root, emptyMeta({ id: activeId, startedAt: '2026-09-24T10:00:00.000Z' }))
    await writeMeta(root, emptyMeta({ id: idleId, startedAt: '2026-09-24T09:00:00.000Z' }))
    writeFileSync(activeLayout.captureAudioPath, Buffer.alloc(64, 1))
    writeFileSync(idleLayout.captureAudioPath, Buffer.alloc(64, 2))

    let active: string | null = activeId
    let encodeCalls = 0
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const job = createLibraryMigrationJob({
      recordingsDir: () => root,
      getActiveRecordingId: () => active,
      encode: async (wav, mp3) => {
        encodeCalls += 1
        if (encodeCalls === 1) await firstBlocked
        writeFileSync(mp3, 'mp3')
        rmSync(wav)
      }
    })

    const first = job.trigger()
    // Second trigger while in-flight shares the promise and queues a follow-up pass.
    active = null
    const second = job.trigger()
    expect(second).toBe(first)
    releaseFirst()
    await first

    expect(encodeCalls).toBe(2)
    expect(readFileSync(idleLayout.audioPath, 'utf8')).toBe('mp3')
    expect(readFileSync(activeLayout.audioPath, 'utf8')).toBe('mp3')
    job.stop()
  })
})
