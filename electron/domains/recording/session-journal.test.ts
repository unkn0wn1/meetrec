import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hasSessionJournal,
  readSessionJournal,
  removeSessionJournal,
  SESSION_JOURNAL_TMP_FILE,
  sessionJournalPath,
  startSessionHeartbeat,
  writeSessionJournal,
  type SessionJournal
} from './session-journal'

describe('session journal', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-journal-'))
    dirs.push(dir)
    return dir
  }

  it('writes and reads session.json atomically with no leftover temp file', async () => {
    const dir = tempDir()
    const journal: SessionJournal = {
      recordingId: '2026-09-25T10-00-00-000Z-abc123',
      startedAt: '2026-09-25T10:00:00.000Z',
      lastSeenAt: '2026-09-25T10:00:00.000Z',
      segmentDir: join(dir, 'segments'),
      format: 'mp3-segments',
      pid: 4242,
      status: 'recording'
    }

    expect(await hasSessionJournal(dir)).toBe(false)
    await writeSessionJournal(dir, journal)
    expect(await hasSessionJournal(dir)).toBe(true)
    expect(existsSync(join(dir, SESSION_JOURNAL_TMP_FILE))).toBe(false)
    expect(await readSessionJournal(dir)).toEqual(journal)

    await removeSessionJournal(dir)
    expect(await hasSessionJournal(dir)).toBe(false)
    expect(existsSync(sessionJournalPath(dir))).toBe(false)
  })

  it('updates lastSeenAt on heartbeat ticks and awaits in-flight write on stop()', async () => {
    const dir = tempDir()
    let now = Date.parse('2026-09-25T10:00:00.000Z')
    let triggerBeat = (): void => undefined
    let releaseWrite!: () => void
    let resolveFirstWrite!: () => void
    const firstWriteDone = new Promise<void>((resolve) => {
      resolveFirstWrite = resolve
    })
    let blockNextWrite = false
    let writeCount = 0

    const initial: SessionJournal = {
      recordingId: '2026-09-25T10-00-00-000Z-abc123',
      startedAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      segmentDir: join(dir, 'segments'),
      format: 'mp3-segments',
      pid: 1234,
      status: 'recording'
    }
    await writeSessionJournal(dir, initial)

    const heartbeat = startSessionHeartbeat({
      recordingDir: dir,
      journal: initial,
      intervalMs: 10_000,
      now: () => now,
      schedule: (fn) => {
        triggerBeat = fn
        return () => {
          triggerBeat = () => undefined
        }
      },
      write: async (targetDir, next) => {
        writeCount += 1
        if (blockNextWrite) {
          await new Promise<void>((resolve) => {
            releaseWrite = resolve
          })
        }
        await writeSessionJournal(targetDir, next)
        if (writeCount === 1) resolveFirstWrite()
      }
    })

    now += 15_000
    triggerBeat()
    await firstWriteDone
    await new Promise((resolve) => setTimeout(resolve, 0))
    const afterFirst = JSON.parse(readFileSync(sessionJournalPath(dir), 'utf8')) as SessionJournal
    expect(afterFirst.lastSeenAt).toBe('2026-09-25T10:00:15.000Z')

    blockNextWrite = true
    now += 15_000
    triggerBeat()
    let stopResolved = false
    const stopping = heartbeat.stop().then(() => {
      stopResolved = true
    })
    await Promise.resolve()
    expect(stopResolved).toBe(false)

    releaseWrite()
    await stopping
    expect(stopResolved).toBe(true)

    const countBeforeExtra = writeCount
    now += 15_000
    triggerBeat()
    expect(writeCount).toBe(countBeforeExtra)
  })
})
