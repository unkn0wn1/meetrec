import { stat } from 'node:fs/promises'
import type { TranscribeStage } from '../../shared/ipc-contract'
import { probeMp3DurationMs } from '../recording/segment-concat'
import type { TranscriptDocument } from '../transcript/parse'
import type { ActiveAuth } from './auth'
import type { SttCheckpointFingerprint, SttCheckpointTrackLayout } from './stt-checkpoint'
import {
  STT_CHUNK_OVERLAP_SECONDS,
  effectiveSttChunkMaxSeconds,
  needsSttSplit,
  splitPreparedMp3,
  sttBytesPerSecond,
  transcribeChunks,
  type SttChunkProgressPhase
} from './stt-chunk'
import {
  STT_BITRATE,
  prepareDualTrackSttUpload,
  type PreparedDualTrackSttAudio
} from './stt-prepare'
import type { SttPiece, SttTrackChannel } from './stt-stitch'

export type SttStageReport = (stage: Exclude<TranscribeStage, 'saving'>, message?: string) => void

export interface DualTrackTranscribeInput {
  auth: ActiveAuth
  audioPath: string
  checkpointPath?: string
  onStage?: SttStageReport
  probeDurationSec?: (path: string) => Promise<number | null>
  prepareDualTrack?: (audioPath: string) => Promise<PreparedDualTrackSttAudio>
  postChunk: (
    mimeType: string,
    chunk: { path: string; fileName: string },
    onWaiting: () => void
  ) => Promise<unknown>
  toPiece: (payload: unknown) => SttPiece
  onProgress: (event: { index: number; count: number; phase: SttChunkProgressPhase }) => void
}

export async function resolveTrackDurationSec(
  path: string,
  bitrate: string,
  probeDurationSec?: (path: string) => Promise<number | null>
): Promise<number> {
  const info = await stat(path)
  const probedSec = probeDurationSec
    ? await probeDurationSec(path)
    : await probeMp3DurationMs(path).then((ms) => (ms !== null && ms > 0 ? ms / 1000 : null))
  return probedSec !== null && Number.isFinite(probedSec) && probedSec > 0
    ? probedSec
    : info.size / sttBytesPerSecond(bitrate)
}

export function buildSttCheckpoint(input: {
  checkpointPath?: string
  sourceStat: { size: number; mtimeMs: number } | null
  auth: ActiveAuth
  totalChunks: number
  audioChannels: 'dual-track' | 'mix' | 'mic-only' | null
  tracks: SttCheckpointTrackLayout[]
}): { path: string; fingerprint: SttCheckpointFingerprint } | undefined {
  if (!input.checkpointPath || !input.sourceStat) return undefined
  return {
    path: input.checkpointPath,
    fingerprint: {
      audioSize: input.sourceStat.size,
      audioMtimeMs: input.sourceStat.mtimeMs,
      provider: input.auth.provider,
      model: input.auth.model,
      chunkMaxSeconds: effectiveSttChunkMaxSeconds(input.auth.proxyCapabilities?.maxChunkSeconds),
      overlapSeconds: STT_CHUNK_OVERLAP_SECONDS,
      totalChunks: input.totalChunks,
      audioChannels: input.audioChannels,
      tracks: input.tracks
    }
  }
}

export async function transcribeDualTrackAudio(
  input: DualTrackTranscribeInput
): Promise<TranscriptDocument> {
  input.onStage?.('preparing')
  const sourceStat = await stat(input.audioPath).catch(() => null)
  const prepareDual = input.prepareDualTrack ?? ((path: string) => prepareDualTrackSttUpload(path))
  const prepared = await prepareDual(input.audioPath)
  try {
    const bitrate = prepared.bitrate || STT_BITRATE
    const tracks: Array<{
      channel: SttTrackChannel
      fixedSpeakerLabel?: string
      prefix: string
      path: string
      fileName: string
      silent: boolean
    }> = [
      {
        channel: 'local',
        fixedSpeakerLabel: 'You',
        prefix: 'local',
        path: prepared.local.path,
        fileName: prepared.local.fileName,
        silent: prepared.local.silent
      },
      {
        channel: 'remote',
        prefix: 'remote',
        path: prepared.remote.path,
        fileName: prepared.remote.fileName,
        silent: prepared.remote.silent
      }
    ]

    const activeTracks = tracks.filter((track) => !track.silent)
    const createdAt = new Date().toISOString()
    if (activeTracks.length === 0) {
      const durationSec = await resolveTrackDurationSec(
        prepared.local.path,
        bitrate,
        input.probeDurationSec
      ).catch(() => 0)
      return {
        text: '',
        language: null,
        durationSec,
        words: [],
        segments: [],
        model: input.auth.model,
        createdAt
      }
    }

    const combinedChunks: Array<{
      path: string
      fileName: string
      offsetSec: number
      overlapSec: number
      channel: SttTrackChannel
      fixedSpeakerLabel?: string
      trackIndex: number
    }> = []
    const trackLayouts: SttCheckpointTrackLayout[] = []
    let timelineEndSec = 0

    for (const track of tracks) {
      if (track.silent) {
        trackLayouts.push({ track: track.channel, silent: true, chunkCount: 0 })
        continue
      }
      const info = await stat(track.path)
      const durationSec = await resolveTrackDurationSec(track.path, bitrate, input.probeDurationSec)
      timelineEndSec = Math.max(timelineEndSec, durationSec)

      const limits = input.auth.proxyCapabilities
      if (needsSttSplit(info.size, durationSec, limits)) {
        const split = await splitPreparedMp3(track.path, {
          bitrate,
          durationSec,
          maxUploadBytes: limits?.maxUploadBytes,
          maxChunkSec: limits?.maxChunkSeconds,
          filePrefix: track.prefix
        })
        timelineEndSec = Math.max(timelineEndSec, split.timelineEndSec)
        trackLayouts.push({
          track: track.channel,
          silent: false,
          chunkCount: split.chunks.length
        })
        split.chunks.forEach((chunk, trackIndex) => {
          combinedChunks.push({
            path: chunk.path,
            fileName: chunk.fileName,
            offsetSec: chunk.offsetSec,
            overlapSec: chunk.overlapSec,
            channel: track.channel,
            trackIndex,
            ...(track.fixedSpeakerLabel ? { fixedSpeakerLabel: track.fixedSpeakerLabel } : {})
          })
        })
      } else {
        trackLayouts.push({ track: track.channel, silent: false, chunkCount: 1 })
        combinedChunks.push({
          path: track.path,
          fileName: track.fileName,
          offsetSec: 0,
          overlapSec: 0,
          channel: track.channel,
          trackIndex: 0,
          ...(track.fixedSpeakerLabel ? { fixedSpeakerLabel: track.fixedSpeakerLabel } : {})
        })
      }
    }

    const checkpoint = buildSttCheckpoint({
      checkpointPath: input.checkpointPath,
      sourceStat,
      auth: input.auth,
      totalChunks: combinedChunks.length,
      audioChannels: 'dual-track',
      tracks: trackLayouts
    })
    return await transcribeChunks({
      chunks: combinedChunks,
      model: input.auth.model,
      createdAt,
      timelineEndSec,
      post: (chunk, onWaiting) => input.postChunk(prepared.mimeType, chunk, onWaiting),
      toPiece: input.toPiece,
      onProgress: input.onProgress,
      checkpoint
    })
  } finally {
    await prepared.cleanup()
  }
}
