import { rm, stat } from 'node:fs/promises'
import type { AudioChannels, CaptureMode, CaptureStopResult } from '../../capture'
import type { RecordingStopResult } from '../../shared/ipc-contract'
import { encodeWavToLibraryMp3 } from './encode-mp3'
import { CAPTURE_AUDIO_FILE, LIBRARY_AUDIO_FILE, recordingLayout } from './layout'
import { emptyMeta, type RecordingCalendarLink, type RecordingMeta } from './meta'
import {
  finalizeSegmentsToMp3,
  listNonEmptySegments,
  type FinalizeSegmentsOptions,
  type FinalizeSegmentsResult
} from './segment-concat'
import type { ActiveSession } from './session'
import { removeSessionJournal, writeSessionJournal, type SessionJournal } from './session-journal'
import { readMeta, wavFileDurationMs, writeMeta } from './store'

export type FinalizeSegmentsFn = (
  options: FinalizeSegmentsOptions
) => Promise<FinalizeSegmentsResult>

export interface FinalizeDeps {
  recordingsDir: string
  encodeMp3?: (wavPath: string, mp3Path: string) => Promise<void>
  finalizeSegments?: FinalizeSegmentsFn
  probeDurationMs?: (mp3Path: string) => Promise<number | null>
  writeMeta?: (recordingsDir: string, meta: RecordingMeta) => Promise<void>
}

/**
 * Finalize a normal stop: assemble segments into `audio.mp3`, probe real duration,
 * commit `meta.json`, and only then delete `session.json` and `segments/`.
 */
export async function finalizeStoppedRecording(input: {
  session: ActiveSession
  stopped: CaptureStopResult
  endedAt: string
  journal?: SessionJournal | null
  deps: FinalizeDeps
}): Promise<RecordingStopResult> {
  const { session, stopped, endedAt, journal, deps } = input
  const layout = recordingLayout(deps.recordingsDir, session.id)
  if (journal) {
    await writeSessionJournal(layout.dir, {
      ...journal,
      lastSeenAt: endedAt,
      status: 'finalizing'
    }).catch(() => undefined)
  }
  const prior = await readMeta(deps.recordingsDir, session.id)
  const base =
    prior ??
    emptyMeta({
      id: session.id,
      startedAt: new Date(session.startedAtMs).toISOString(),
      captureMode: session.captureMode,
      note: session.note
    })
  const saveMeta = deps.writeMeta ?? writeMeta
  const segments = await listNonEmptySegments(layout.segmentsDir)

  if (segments.length > 0) {
    const finalize = deps.finalizeSegments ?? finalizeSegmentsToMp3
    const result = await finalize({
      segmentsDir: layout.segmentsDir,
      outputPath: layout.audioPath,
      probeDurationMs: deps.probeDurationMs
    })
    const durationMs =
      result.durationMs !== null && result.durationMs > 0 ? result.durationMs : stopped.durationMs
    await saveMeta(deps.recordingsDir, {
      ...base,
      endedAt,
      durationMs,
      captureMode: session.captureMode,
      ...(session.audioChannels ? { audioChannels: session.audioChannels } : {}),
      note: session.note,
      paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
    })
    await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
    return {
      outPath: layout.audioPath,
      id: session.id,
      durationMs,
      bytes: result.bytes,
      captureMode: session.captureMode
    }
  }

  // Backward-compatible fallback for legacy single-file WAV capture mocks/recordings.
  const finished = {
    ...base,
    endedAt,
    durationMs: stopped.durationMs,
    captureMode: session.captureMode,
    note: session.note
  }
  const encode = deps.encodeMp3 ?? encodeWavToLibraryMp3
  try {
    await encode(stopped.outPath, layout.audioPath)
  } catch (error) {
    await saveMeta(deps.recordingsDir, {
      ...finished,
      paths: { ...base.paths, audio: CAPTURE_AUDIO_FILE }
    })
    throw error
  }
  const mp3 = await stat(layout.audioPath)
  await saveMeta(deps.recordingsDir, {
    ...finished,
    paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
  })
  await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
  return {
    outPath: layout.audioPath,
    id: session.id,
    durationMs: stopped.durationMs,
    bytes: mp3.size,
    captureMode: session.captureMode
  }
}

/**
 * Salvage audio after an unexpected mid-meeting capture exit.
 * Prefers surviving MP3 segments and falls back to legacy WAV if present.
 */
export async function salvageStoppedRecording(input: {
  session: ActiveSession
  endedAt: string
  message: string
  deps: FinalizeDeps
}): Promise<{ salvaged: boolean }> {
  const { session, endedAt, message, deps } = input
  const layout = recordingLayout(deps.recordingsDir, session.id)
  const prior = await readMeta(deps.recordingsDir, session.id)
  const base =
    prior ??
    emptyMeta({
      id: session.id,
      startedAt: new Date(session.startedAtMs).toISOString(),
      captureMode: session.captureMode,
      note: session.note
    })
  const saveMeta = deps.writeMeta ?? writeMeta
  const note = session.note ? `${session.note} ${message}` : message

  const segments = await listNonEmptySegments(layout.segmentsDir)
  if (segments.length > 0) {
    const finalize = deps.finalizeSegments ?? finalizeSegmentsToMp3
    try {
      const result = await finalize({
        segmentsDir: layout.segmentsDir,
        outputPath: layout.audioPath,
        probeDurationMs: deps.probeDurationMs
      })
      const durationMs =
        result.durationMs !== null && result.durationMs > 0
          ? result.durationMs
          : Math.max(0, Date.parse(endedAt) - session.startedAtMs)
      await saveMeta(deps.recordingsDir, {
        ...base,
        endedAt,
        durationMs,
        captureMode: session.captureMode,
        ...(session.audioChannels ? { audioChannels: session.audioChannels } : {}),
        note,
        paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
      })
      await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
      return { salvaged: true }
    } catch {
      await saveMeta(deps.recordingsDir, {
        ...base,
        endedAt,
        durationMs: 0,
        captureMode: session.captureMode,
        note
      })
      return { salvaged: false }
    }
  }

  const wavPath = session.outPath.endsWith('.wav') ? session.outPath : layout.captureAudioPath
  const wavInfo = await stat(wavPath).catch(() => null)
  const hasWav = Boolean(wavInfo?.isFile() && wavInfo.size >= 44)
  const actualDurationMs = hasWav ? await wavFileDurationMs(wavPath) : 0
  const finished = {
    ...base,
    endedAt,
    durationMs: actualDurationMs,
    captureMode: session.captureMode,
    note
  }
  if (hasWav) {
    const encode = deps.encodeMp3 ?? encodeWavToLibraryMp3
    try {
      await encode(wavPath, layout.audioPath)
      await saveMeta(deps.recordingsDir, {
        ...finished,
        paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
      })
      await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
      return { salvaged: true }
    } catch {
      await saveMeta(deps.recordingsDir, {
        ...finished,
        paths: { ...base.paths, audio: CAPTURE_AUDIO_FILE }
      })
      await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
      return { salvaged: true }
    }
  }

  await saveMeta(deps.recordingsDir, {
    ...finished,
    paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
  })
  await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
  return { salvaged: false }
}

export async function persistStartedSession(input: {
  recordingsDir: string
  id: string
  startedAt: string
  segmentsDir: string
  captureMode: CaptureMode
  audioChannels?: AudioChannels
  note: string | null
  pid: number | null
  title?: string | null
  calendar?: RecordingCalendarLink | null
  writeMeta?: (recordingsDir: string, meta: RecordingMeta) => Promise<void>
}): Promise<SessionJournal> {
  const layout = recordingLayout(input.recordingsDir, input.id)
  const journal: SessionJournal = {
    recordingId: input.id,
    startedAt: input.startedAt,
    lastSeenAt: input.startedAt,
    segmentDir: input.segmentsDir,
    format: 'mp3-segments',
    ...(input.audioChannels ? { audioChannels: input.audioChannels } : {}),
    pid: input.pid ?? process.pid,
    status: 'recording'
  }
  await writeSessionJournal(layout.dir, journal)
  const saveMeta = input.writeMeta ?? writeMeta
  await saveMeta(input.recordingsDir, {
    ...emptyMeta({
      id: input.id,
      startedAt: input.startedAt,
      captureMode: input.captureMode,
      audioChannels: input.audioChannels,
      note: input.note,
      title: input.title ?? null,
      calendar: input.calendar ?? null
    }),
    paths: {
      audio: LIBRARY_AUDIO_FILE,
      transcript: 'transcript.json',
      summary: 'summary.md'
    }
  })
  return journal
}

export async function cleanupSessionArtifacts(
  recordingDir: string,
  segmentsDir: string
): Promise<void> {
  await removeSessionJournal(recordingDir)
  await rm(segmentsDir, { recursive: true, force: true }).catch(() => undefined)
}
