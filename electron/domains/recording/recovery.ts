import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isSafeRecordingId } from '../../capture/paths'
import type { CloudStatusChangeEvent } from '../../shared/cloud-contract'
import { cleanupSessionArtifacts, type FinalizeSegmentsFn } from './finalize-recording'
import {
  LIBRARY_AUDIO_FILE,
  LIBRARY_AUDIO_TMP_FILE,
  recordingLayout,
  startedAtFromRecordingId
} from './layout'
import { displayTitle, emptyMeta } from './meta'
import {
  estimateMp3DurationMs,
  finalizeSegmentsToMp3,
  listNonEmptySegments,
  probeMp3DurationMs
} from './segment-concat'
import { readSessionJournal, type SessionJournal } from './session-journal'
import { readMeta, writeMeta } from './store'

export const INTERRUPTED_UPLOAD_ERROR = 'Upload was interrupted before finishing.'

export interface RecoveredRecordingItem {
  id: string
  title: string
  durationMs: number
  segmentCount: number
}

export interface RecoverySummary {
  recovered: RecoveredRecordingItem[]
  cleanedEmpty: string[]
  uploadsReset: CloudStatusChangeEvent[]
  failed: { id: string; error: string }[]
}

export interface RecoveryOptions {
  excludeRecordingId?: string | null
  getActiveRecordingId?: () => string | null
  finalizeSegments?: FinalizeSegmentsFn
  probeDurationMs?: (mp3Path: string) => Promise<number | null>
  now?: () => number
}

/**
 * Startup crash-recovery scanner.
 * Finds leftover `session.json` journals or orphaned `segments/` folders without `audio.mp3`,
 * finalizes surviving segments atomically into `audio.mp3`, updates `meta.json` (`recovered: true`),
 * and cleans up `session.json` + `segments/` (or empty broken folders with 0 audio).
 */
export async function recoverInterruptedRecordings(
  recordingsDir: string,
  options?: RecoveryOptions
): Promise<RecoverySummary> {
  const summary: RecoverySummary = {
    recovered: [],
    cleanedEmpty: [],
    uploadsReset: [],
    failed: []
  }
  let entries
  try {
    entries = await readdir(recordingsDir, { withFileTypes: true })
  } catch {
    return summary
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const id = entry.name
    if (!isSafeRecordingId(id)) continue
    if (isExcluded(id, options)) continue

    try {
      await recoverFolder(recordingsDir, id, summary, options)
    } catch (error) {
      summary.failed.push({
        id,
        error: error instanceof Error ? error.message : 'Recovery failed.'
      })
    }
  }

  return summary
}

async function recoverFolder(
  recordingsDir: string,
  id: string,
  summary: RecoverySummary,
  options?: RecoveryOptions
): Promise<void> {
  const layout = recordingLayout(recordingsDir, id)
  const journal = await readSessionJournal(layout.dir)
  const mp3Info = await stat(layout.audioPath).catch(() => null)
  const hasMp3 = Boolean(mp3Info?.isFile() && mp3Info.size > 0)
  const segDirInfo = await stat(layout.segmentsDir).catch(() => null)
  const hasSegmentsDir = Boolean(segDirInfo?.isDirectory())

  if (!journal && (!hasSegmentsDir || hasMp3)) {
    await recoverInterruptedUpload(recordingsDir, id, summary, options)
    return
  }

  if (isExcluded(id, options)) return
  const nowMs = options?.now?.() ?? Date.now()
  const probe = options?.probeDurationMs ?? ((path: string) => probeMp3DurationMs(path))

  // Crash happened right after atomic audio.mp3 rename, before meta/cleanup completed.
  if (hasMp3 && mp3Info) {
    const existing = await readMeta(recordingsDir, id)
    const startedAt = resolveStartedAt(id, existing?.startedAt, journal, nowMs)
    const endedAt = resolveEndedAt(journal, mp3Info.mtimeMs, nowMs)
    const probed = await probe(layout.audioPath)
    const durationMs = resolveDurationMs(probed, startedAt, endedAt, mp3Info.size)
    const base =
      existing ??
      emptyMeta({
        id,
        startedAt,
        audioChannels: journal?.audioChannels ?? null
      })
    const updated = {
      ...base,
      endedAt: base.endedAt ?? endedAt,
      durationMs: base.durationMs > 0 ? base.durationMs : durationMs,
      recovered: true,
      ...(base.cloudStatus === 'uploading'
        ? { cloudStatus: 'failed' as const, cloudError: INTERRUPTED_UPLOAD_ERROR }
        : {}),
      paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
    }
    await writeMeta(recordingsDir, updated)
    if (base.cloudStatus === 'uploading') {
      summary.uploadsReset.push({
        recordingId: id,
        cloudStatus: 'failed',
        cloudError: INTERRUPTED_UPLOAD_ERROR,
        cloudProvider: base.cloudProvider ?? null
      })
    }
    await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
    await rm(join(layout.dir, LIBRARY_AUDIO_TMP_FILE), { force: true }).catch(() => undefined)
    summary.recovered.push({
      id,
      title: displayTitle(updated),
      durationMs: updated.durationMs,
      segmentCount: 0
    })
    return
  }

  const segments = await listNonEmptySegments(layout.segmentsDir)
  if (isExcluded(id, options)) return

  if (segments.length === 0) {
    await cleanupEmptyInterruptedFolder(layout)
    summary.cleanedEmpty.push(id)
    return
  }

  const finalize = options?.finalizeSegments ?? finalizeSegmentsToMp3
  const result = await finalize({
    segmentsDir: layout.segmentsDir,
    outputPath: layout.audioPath,
    probeDurationMs: probe
  })

  const existing = await readMeta(recordingsDir, id)
  const startedAt = resolveStartedAt(id, existing?.startedAt, journal, nowMs)
  const latestSegMtime = segments.reduce((max, seg) => Math.max(max, seg.mtimeMs), 0)
  const endedAt = resolveEndedAt(journal, latestSegMtime || null, nowMs)
  const durationMs = resolveDurationMs(result.durationMs, startedAt, endedAt, result.bytes)
  const base =
    existing ?? emptyMeta({ id, startedAt, audioChannels: journal?.audioChannels ?? null })
  const updated = {
    ...base,
    endedAt,
    durationMs,
    recovered: true,
    ...(base.cloudStatus === 'uploading'
      ? { cloudStatus: 'failed' as const, cloudError: INTERRUPTED_UPLOAD_ERROR }
      : {}),
    paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
  }
  await writeMeta(recordingsDir, updated)
  if (base.cloudStatus === 'uploading') {
    summary.uploadsReset.push({
      recordingId: id,
      cloudStatus: 'failed',
      cloudError: INTERRUPTED_UPLOAD_ERROR,
      cloudProvider: base.cloudProvider ?? null
    })
  }
  await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
  summary.recovered.push({
    id,
    title: displayTitle(updated),
    durationMs,
    segmentCount: result.segmentCount
  })
}

async function recoverInterruptedUpload(
  recordingsDir: string,
  id: string,
  summary: RecoverySummary,
  options?: RecoveryOptions
): Promise<void> {
  if (isExcluded(id, options)) return
  const existing = await readMeta(recordingsDir, id)
  if (!existing || existing.cloudStatus !== 'uploading') return
  if (isExcluded(id, options)) return
  await writeMeta(recordingsDir, {
    ...existing,
    cloudStatus: 'failed',
    cloudError: INTERRUPTED_UPLOAD_ERROR
  })
  summary.uploadsReset.push({
    recordingId: id,
    cloudStatus: 'failed',
    cloudError: INTERRUPTED_UPLOAD_ERROR,
    cloudProvider: existing.cloudProvider ?? null
  })
}

async function cleanupEmptyInterruptedFolder(
  layout: ReturnType<typeof recordingLayout>
): Promise<void> {
  await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
  await rm(join(layout.dir, LIBRARY_AUDIO_TMP_FILE), { force: true }).catch(() => undefined)
  const [wav, transcript, summary] = await Promise.all([
    stat(layout.captureAudioPath).catch(() => null),
    stat(layout.transcriptPath).catch(() => null),
    stat(layout.summaryPath).catch(() => null)
  ])
  const hasDurableArtifact =
    Boolean(wav?.isFile() && wav.size > 0) ||
    Boolean(transcript?.isFile() && transcript.size > 0) ||
    Boolean(summary?.isFile() && summary.size > 0)
  if (!hasDurableArtifact) {
    await rm(layout.dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function isExcluded(id: string, options?: RecoveryOptions): boolean {
  if (!options) return false
  if (options.excludeRecordingId && options.excludeRecordingId === id) return true
  const active = options.getActiveRecordingId?.()
  return Boolean(active && active === id)
}

function resolveStartedAt(
  id: string,
  metaStartedAt: string | undefined,
  journal: SessionJournal | null,
  nowMs: number
): string {
  if (metaStartedAt && !Number.isNaN(Date.parse(metaStartedAt))) return metaStartedAt
  if (journal?.startedAt && !Number.isNaN(Date.parse(journal.startedAt))) return journal.startedAt
  return startedAtFromRecordingId(id) ?? new Date(nowMs).toISOString()
}

function resolveEndedAt(
  journal: SessionJournal | null,
  fallbackMtimeMs: number | null,
  nowMs: number
): string {
  if (journal?.lastSeenAt && !Number.isNaN(Date.parse(journal.lastSeenAt))) {
    return journal.lastSeenAt
  }
  if (fallbackMtimeMs && Number.isFinite(fallbackMtimeMs) && fallbackMtimeMs > 0) {
    return new Date(fallbackMtimeMs).toISOString()
  }
  return new Date(nowMs).toISOString()
}

function resolveDurationMs(
  probedMs: number | null,
  startedAt: string,
  endedAt: string,
  mp3Bytes: number
): number {
  if (probedMs !== null && Number.isFinite(probedMs) && probedMs > 0) {
    return Math.round(probedMs)
  }
  const delta = Date.parse(endedAt) - Date.parse(startedAt)
  if (Number.isFinite(delta) && delta > 0) {
    return Math.round(delta)
  }
  return estimateMp3DurationMs(mp3Bytes)
}
