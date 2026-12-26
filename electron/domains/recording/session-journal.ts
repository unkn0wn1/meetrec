import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AudioChannels } from '../../shared/capture-contract'
import { SESSION_JOURNAL_FILE } from './layout'

export const SESSION_JOURNAL_TMP_FILE = 'session.json.tmp'
export const SESSION_HEARTBEAT_INTERVAL_MS = 10_000

export type SessionJournalFormat = 'mp3-segments'
export type SessionJournalStatus = 'recording' | 'finalizing'

export interface SessionJournal {
  recordingId: string
  startedAt: string
  lastSeenAt: string
  segmentDir: string
  format: SessionJournalFormat
  audioChannels?: AudioChannels | null
  pid: number | null
  status: SessionJournalStatus
}

export function sessionJournalPath(recordingDir: string): string {
  return join(recordingDir, SESSION_JOURNAL_FILE)
}

/** Write `session.json` atomically via temp file + rename. */
export async function writeSessionJournal(
  recordingDir: string,
  journal: SessionJournal
): Promise<void> {
  await mkdir(recordingDir, { recursive: true })
  const tmpPath = join(recordingDir, SESSION_JOURNAL_TMP_FILE)
  const targetPath = sessionJournalPath(recordingDir)
  await writeFile(tmpPath, `${JSON.stringify(journal, null, 2)}\n`, 'utf8')
  await rename(tmpPath, targetPath)
}

export async function readSessionJournal(recordingDir: string): Promise<SessionJournal | null> {
  try {
    const raw = await readFile(sessionJournalPath(recordingDir), 'utf8')
    return parseSessionJournal(raw)
  } catch {
    return null
  }
}

export function parseSessionJournal(raw: string): SessionJournal | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.recordingId !== 'string' || !record.recordingId.trim()) return null
  if (typeof record.startedAt !== 'string' || Number.isNaN(Date.parse(record.startedAt))) {
    return null
  }
  if (typeof record.segmentDir !== 'string' || !record.segmentDir.trim()) return null
  if (record.format !== 'mp3-segments') return null
  const status: SessionJournalStatus = record.status === 'finalizing' ? 'finalizing' : 'recording'
  const lastSeenAt =
    typeof record.lastSeenAt === 'string' && !Number.isNaN(Date.parse(record.lastSeenAt))
      ? record.lastSeenAt
      : record.startedAt
  const pid =
    typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0
      ? record.pid
      : null
  const audioChannels =
    record.audioChannels === 'dual-track' ||
    record.audioChannels === 'mix' ||
    record.audioChannels === 'mic-only'
      ? record.audioChannels
      : undefined
  return {
    recordingId: record.recordingId,
    startedAt: record.startedAt,
    lastSeenAt,
    segmentDir: record.segmentDir,
    format: 'mp3-segments',
    ...(audioChannels ? { audioChannels } : {}),
    pid,
    status
  }
}

export async function hasSessionJournal(recordingDir: string): Promise<boolean> {
  const info = await stat(sessionJournalPath(recordingDir)).catch(() => null)
  return Boolean(info?.isFile())
}

export async function removeSessionJournal(recordingDir: string): Promise<void> {
  await rm(sessionJournalPath(recordingDir), { force: true }).catch(() => undefined)
  await rm(join(recordingDir, SESSION_JOURNAL_TMP_FILE), { force: true }).catch(() => undefined)
}

export interface SessionHeartbeat {
  stop(): Promise<void>
}

/**
 * Periodically update `lastSeenAt` in `session.json` so crash recovery has an
 * accurate fallback end timestamp. `stop()` awaits any in-flight write so
 * deleting `session.json` on finalize never races with a heartbeat tick.
 */
export function startSessionHeartbeat(input: {
  recordingDir: string
  journal: SessionJournal
  intervalMs?: number
  now?: () => number
  write?: (recordingDir: string, journal: SessionJournal) => Promise<void>
  schedule?: (fn: () => void, ms: number) => () => void
  onError?: (error: unknown) => void
}): SessionHeartbeat {
  const now = input.now ?? ((): number => Date.now())
  const write = input.write ?? writeSessionJournal
  const schedule = input.schedule ?? defaultInterval
  const intervalMs = input.intervalMs ?? SESSION_HEARTBEAT_INTERVAL_MS
  let current = { ...input.journal }
  let stopped = false
  let inflight: Promise<void> | null = null

  const beat = (): void => {
    if (stopped || inflight) return
    const next: SessionJournal = {
      ...current,
      lastSeenAt: new Date(now()).toISOString()
    }
    current = next
    inflight = write(input.recordingDir, next)
      .catch((error) => {
        input.onError?.(error)
      })
      .finally(() => {
        inflight = null
      })
  }

  let cancel = schedule(beat, intervalMs)

  return {
    async stop(): Promise<void> {
      stopped = true
      const stopTimer = cancel
      cancel = () => undefined
      stopTimer()
      if (inflight) {
        await inflight
      }
    }
  }
}

function defaultInterval(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms)
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref()
  }
  return () => {
    clearInterval(timer)
  }
}
