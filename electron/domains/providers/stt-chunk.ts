import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveFfmpegBinary } from '../../capture/ffmpeg-binary'
import { probeMp3DurationMs } from '../recording/segment-concat'
import type { TranscriptDocument } from '../transcript/parse'
import {
  loadSttCheckpoint,
  saveSttCheckpoint,
  sttCheckpointKey,
  type SttCheckpointEntry,
  type SttCheckpointFingerprint,
  type SttCheckpointTrack
} from './stt-checkpoint'
import { STT_BITRATE, runSttFfmpeg } from './stt-prepare'
import { stitchSttPieces, type SttPiece, type SttPieceAt, type SttTrackChannel } from './stt-stitch'

/** Max upload size per STT request (20 MB, safely below OpenAI's 25 MB limit). */
export const STT_UPLOAD_MAX_BYTES = 20_000_000

/** Planned media size of each piece. Lower than the max so frame variance cannot cross 20 MB. */
export const STT_CHUNK_TARGET_BYTES = 18_000_000

/** Max duration per STT request (20 min, safely below OpenAI's 1,400s diarization cap). */
export const STT_CHUNK_MAX_SECONDS = 1200

/** Overlap window between adjacent chunks so boundary words and speakers stay continuous. */
export const STT_CHUNK_OVERLAP_SECONDS = 8

const SPLIT_FAILURE = 'Could not split the recording for speech-to-text.'
const PIECE_TOO_LARGE = 'A split piece is still over the 20 MB upload limit.'

export interface SttChunkWindow {
  index: number
  startSec: number
  endSec: number
  overlapSec: number
}

export interface SttChunkFile {
  index: number
  path: string
  fileName: string
  offsetSec: number
  overlapSec: number
  endSec: number
}

export interface SttSplitResult {
  chunks: SttChunkFile[]
  timelineEndSec: number
}

export type SttChunkProgressPhase = 'uploading' | 'waiting' | 'cached'

export interface SttChunkLimits {
  maxUploadBytes?: number
  maxChunkSeconds?: number
}

export function effectiveSttUploadMaxBytes(maxUploadBytes?: number): number {
  if (
    typeof maxUploadBytes === 'number' &&
    Number.isFinite(maxUploadBytes) &&
    maxUploadBytes >= 1024
  ) {
    return Math.min(STT_UPLOAD_MAX_BYTES, Math.floor(maxUploadBytes))
  }
  return STT_UPLOAD_MAX_BYTES
}

export function effectiveSttChunkMaxSeconds(maxChunkSeconds?: number): number {
  if (
    typeof maxChunkSeconds === 'number' &&
    Number.isFinite(maxChunkSeconds) &&
    maxChunkSeconds >= 10
  ) {
    return Math.min(STT_CHUNK_MAX_SECONDS, Math.floor(maxChunkSeconds))
  }
  return STT_CHUNK_MAX_SECONDS
}

export function needsSttSplit(
  size: number,
  durationSec?: number | null,
  limits?: SttChunkLimits
): boolean {
  const maxBytes = effectiveSttUploadMaxBytes(limits?.maxUploadBytes)
  const maxSeconds = effectiveSttChunkMaxSeconds(limits?.maxChunkSeconds)
  if (size > maxBytes) return true
  if (typeof durationSec === 'number' && Number.isFinite(durationSec)) {
    return durationSec > maxSeconds
  }
  return false
}

export function sttBytesPerSecond(bitrate: string): number {
  const match = /^(\d+)k$/i.exec(bitrate)
  const kilo = match?.[1]
  if (!kilo) {
    throw new Error(`Unsupported speech bitrate: ${bitrate}`)
  }
  return (Number(kilo) * 1_000) / 8
}

export function sttSegmentSeconds(
  targetBytes = STT_CHUNK_TARGET_BYTES,
  bitrate = STT_BITRATE,
  maxSeconds = STT_CHUNK_MAX_SECONDS
): number {
  const byBytes = Math.floor(targetBytes / sttBytesPerSecond(bitrate))
  return Math.max(1, Math.min(byBytes, maxSeconds))
}

/**
 * Plan overlapping chunk windows `[start_i, end_i]` where `start_i = max(0, i * step - overlap)`
 * and every chunk's duration is bounded by `maxChunkSec` (default 1,200 s).
 */
export function planSttChunkWindows(
  totalDurationSec: number,
  options?: { maxChunkSec?: number; overlapSec?: number }
): SttChunkWindow[] {
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    throw new Error(SPLIT_FAILURE)
  }
  const maxChunkSec = Math.max(1, options?.maxChunkSec ?? STT_CHUNK_MAX_SECONDS)
  const requestedOverlap = Math.max(0, options?.overlapSec ?? STT_CHUNK_OVERLAP_SECONDS)
  const overlap = Math.min(requestedOverlap, Math.floor(maxChunkSec / 4))
  if (totalDurationSec <= maxChunkSec) {
    return [{ index: 0, startSec: 0, endSec: roundSec(totalDurationSec), overlapSec: 0 }]
  }
  const step = Math.max(1, maxChunkSec - overlap)
  const windows: SttChunkWindow[] = []
  for (let index = 0; ; index += 1) {
    const startSec = roundSec(Math.max(0, index * step - overlap))
    const endSec = roundSec(Math.min(totalDurationSec, (index + 1) * step))
    const prevEnd = index === 0 ? 0 : windows[index - 1]!.endSec
    const overlapSec = index === 0 ? 0 : Math.max(0, roundSec(prevEnd - startSec))
    windows.push({ index, startSec, endSec, overlapSec })
    if (endSec >= totalDurationSec - 1e-6) break
  }
  return windows
}

export function sttChunkSliceArgs(
  inputPath: string,
  outputPath: string,
  startSec: number,
  durationSec: number
): string[] {
  return [
    '-hide_banner',
    '-y',
    '-ss',
    formatSec(startSec),
    '-i',
    inputPath,
    '-t',
    formatSec(durationSec),
    '-map',
    '0:a:0',
    '-c',
    'copy',
    '-f',
    'mp3',
    outputPath
  ]
}

export async function splitPreparedMp3(
  preparedPath: string,
  options?: {
    resolveFfmpeg?: () => Promise<string>
    runFfmpeg?: (ffmpeg: string, args: string[]) => Promise<void>
    stat?: (path: string) => Promise<{ size: number }>
    probeDurationSec?: (path: string) => Promise<number | null>
    bitrate?: string
    durationSec?: number | null
    maxUploadBytes?: number
    maxChunkSec?: number
    overlapSec?: number
    filePrefix?: string
  }
): Promise<SttSplitResult> {
  const resolveFfmpeg = options?.resolveFfmpeg ?? (() => resolveFfmpegBinary())
  const runFfmpeg =
    options?.runFfmpeg ??
    ((ffmpeg: string, args: string[]) => runSttFfmpeg(ffmpeg, args, SPLIT_FAILURE))
  const statFile = options?.stat ?? stat
  const bitrate = options?.bitrate ?? STT_BITRATE
  const dir = dirname(preparedPath)
  const ffmpeg = await resolveFfmpeg()

  const preparedInfo = await statFile(preparedPath)
  const durationSec = await resolveDurationSec(preparedPath, preparedInfo.size, bitrate, {
    durationSec: options?.durationSec,
    probeDurationSec: options?.probeDurationSec,
    resolveFfmpeg: async () => ffmpeg
  })
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(SPLIT_FAILURE)
  }

  const maxUploadBytes = effectiveSttUploadMaxBytes(options?.maxUploadBytes)
  const targetBytes = Math.min(
    STT_CHUNK_TARGET_BYTES,
    Math.max(1024, Math.floor(maxUploadBytes * 0.9))
  )
  const requestedMaxSec = effectiveSttChunkMaxSeconds(options?.maxChunkSec)
  let maxChunkSec = sttSegmentSeconds(targetBytes, bitrate, requestedMaxSec)
  if (preparedInfo.size > maxUploadBytes) {
    const byActualRate = Math.floor((targetBytes / preparedInfo.size) * durationSec)
    if (byActualRate > 0) maxChunkSec = Math.min(maxChunkSec, byActualRate)
  }

  const windows = planSttChunkWindows(durationSec, {
    maxChunkSec,
    overlapSec: options?.overlapSec ?? STT_CHUNK_OVERLAP_SECONDS
  })

  const chunks: SttChunkFile[] = []
  const prefix = options?.filePrefix ? `${options.filePrefix}-` : ''
  for (const win of windows) {
    const fileName = `${prefix}chunk-${String(win.index).padStart(3, '0')}.mp3`
    const chunkPath = join(dir, fileName)
    const sliceDuration = Math.max(0.05, roundSec(win.endSec - win.startSec))
    await runFfmpeg(ffmpeg, sttChunkSliceArgs(preparedPath, chunkPath, win.startSec, sliceDuration))
    const info = await statFile(chunkPath)
    if (info.size > maxUploadBytes) throw new Error(PIECE_TOO_LARGE)
    chunks.push({
      index: win.index,
      path: chunkPath,
      fileName,
      offsetSec: win.startSec,
      overlapSec: win.overlapSec,
      endSec: win.endSec
    })
  }
  if (chunks.length === 0) throw new Error(SPLIT_FAILURE)
  return {
    chunks,
    timelineEndSec: roundSec(durationSec)
  }
}

export async function transcribeChunks(input: {
  chunks: Array<
    Pick<SttChunkFile, 'path' | 'fileName' | 'offsetSec'> & {
      overlapSec?: number
      channel?: SttTrackChannel
      fixedSpeakerLabel?: string
      trackIndex?: number
    }
  >
  model: string
  createdAt: string
  timelineEndSec: number
  post: (chunk: { path: string; fileName: string }, onWaiting: () => void) => Promise<unknown>
  toPiece: (payload: unknown) => SttPiece
  onProgress?: (event: { index: number; count: number; phase: SttChunkProgressPhase }) => void
  checkpoint?: {
    path: string
    fingerprint: SttCheckpointFingerprint
  }
}): Promise<TranscriptDocument> {
  const count = input.chunks.length
  const completed: Map<string, SttCheckpointEntry> = input.checkpoint
    ? await loadSttCheckpoint(input.checkpoint.path, input.checkpoint.fingerprint)
    : new Map()

  const trackCounters = new Map<SttCheckpointTrack, number>()
  const chunkKeys: Array<{ track: SttCheckpointTrack; trackIndex: number; key: string }> =
    input.chunks.map((chunk) => {
      const track: SttCheckpointTrack = chunk.channel ?? 'single'
      const nextCount = trackCounters.get(track) ?? 0
      const trackIndex =
        typeof chunk.trackIndex === 'number' && Number.isInteger(chunk.trackIndex)
          ? chunk.trackIndex
          : nextCount
      trackCounters.set(track, Math.max(nextCount + 1, trackIndex + 1))
      return { track, trackIndex, key: sttCheckpointKey(track, trackIndex) }
    })

  for (let index = 0; index < count; index += 1) {
    const chunk = input.chunks[index]
    const meta = chunkKeys[index]
    if (!chunk || !meta) continue
    if (completed.has(meta.key)) {
      input.onProgress?.({ index, count, phase: 'cached' })
      continue
    }
    input.onProgress?.({ index, count, phase: 'uploading' })
    const payload = await input.post({ path: chunk.path, fileName: chunk.fileName }, () => {
      input.onProgress?.({ index, count, phase: 'waiting' })
    })
    const piece = input.toPiece(payload)
    completed.set(meta.key, {
      track: meta.track,
      trackIndex: meta.trackIndex,
      index,
      offsetMs: Math.round(chunk.offsetSec * 1000),
      overlapMs: Math.round((chunk.overlapSec ?? 0) * 1000),
      piece
    })
    if (input.checkpoint) {
      await saveSttCheckpoint(input.checkpoint.path, input.checkpoint.fingerprint, completed)
    }
  }

  const pieces: SttPieceAt[] = []
  for (let index = 0; index < count; index += 1) {
    const chunk = input.chunks[index]
    const meta = chunkKeys[index]
    const entry = meta ? completed.get(meta.key) : undefined
    if (!chunk || !entry) continue
    pieces.push({
      ...entry.piece,
      offsetSec: chunk.offsetSec,
      overlapSec: chunk.overlapSec ?? entry.overlapMs / 1000,
      ...(chunk.channel ? { channel: chunk.channel } : {}),
      ...(chunk.fixedSpeakerLabel ? { fixedSpeakerLabel: chunk.fixedSpeakerLabel } : {})
    })
  }

  return stitchSttPieces(pieces, {
    model: input.model,
    createdAt: input.createdAt,
    timelineEndSec: input.timelineEndSec
  })
}

async function resolveDurationSec(
  preparedPath: string,
  sizeBytes: number,
  bitrate: string,
  options: {
    durationSec?: number | null
    probeDurationSec?: (path: string) => Promise<number | null>
    resolveFfmpeg: () => Promise<string>
  }
): Promise<number> {
  if (
    typeof options.durationSec === 'number' &&
    Number.isFinite(options.durationSec) &&
    options.durationSec > 0
  ) {
    return options.durationSec
  }
  const probed = options.probeDurationSec
    ? await options.probeDurationSec(preparedPath)
    : await probeMp3DurationMs(preparedPath, { resolveFfmpeg: options.resolveFfmpeg }).then((ms) =>
        ms !== null && ms > 0 ? ms / 1000 : null
      )
  if (typeof probed === 'number' && Number.isFinite(probed) && probed > 0) {
    return probed
  }
  if (sizeBytes > 0) {
    return sizeBytes / sttBytesPerSecond(bitrate)
  }
  return 0
}

function roundSec(value: number): number {
  return Math.round(value * 1000) / 1000
}

function formatSec(value: number): string {
  return String(roundSec(Math.max(0, value)))
}
