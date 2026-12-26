import { stat } from 'node:fs/promises'
import type { AudioChannels } from '../../capture/types'
import type { TranscribeStage } from '../../shared/ipc-contract'
import type { ChatMessage, MinutesDraft } from '../minutes/markdown'
import { probeMp3DurationMs } from '../recording/segment-concat'
import type { TranscriptDocument } from '../transcript/parse'
import type { ActiveAuth } from './auth'
import { completeChatOpenAi, completeMinutesOpenAi } from './openai-chat'
import { postOpenAiTranscription, transcribeWavOpenAi } from './openai-stt'
import {
  STT_CHUNK_MAX_SECONDS,
  STT_CHUNK_OVERLAP_SECONDS,
  needsSttSplit,
  splitPreparedMp3,
  sttBytesPerSecond,
  transcribeChunks,
  type SttChunkProgressPhase
} from './stt-chunk'
import {
  STT_BITRATE,
  prepareDualTrackSttUpload,
  prepareSttUpload,
  type PreparedDualTrackSttAudio,
  type PreparedSttAudio
} from './stt-prepare'
import {
  pieceFromDiarizedPayload,
  pieceFromWordPayload,
  type SttPiece,
  type SttTrackChannel
} from './stt-stitch'
import { completeChatXai, completeMinutes } from './xai-chat'
import { postXaiTranscription, transcribeWav } from './xai-stt'

type StageReport = (stage: Exclude<TranscribeStage, 'saving'>, message?: string) => void

export interface TranscribeWithAuthInput {
  auth: ActiveAuth
  audioPath: string
  audioChannels?: AudioChannels | null
  checkpointPath?: string
  fetchImpl?: typeof fetch
  onStage?: StageReport
  probeDurationSec?: (path: string) => Promise<number | null>
  prepareDualTrack?: (audioPath: string) => Promise<PreparedDualTrackSttAudio>
}

export async function transcribeWithAuth(
  input: TranscribeWithAuthInput
): Promise<TranscriptDocument> {
  if (input.audioChannels === 'dual-track') {
    return transcribeDualTrack(input)
  }
  input.onStage?.('preparing')
  const sourceStat = await stat(input.audioPath).catch(() => null)
  const prepared = await prepareSttUpload(input.audioPath)
  try {
    const durationSec = await resolveTrackDurationSec(
      prepared.path,
      prepared.bitrate || STT_BITRATE,
      input.probeDurationSec
    )
    const info = await stat(prepared.path)

    if (!needsSttSplit(info.size, durationSec)) {
      return await transcribeSingle(input, prepared)
    }
    const split = await splitPreparedMp3(prepared.path, {
      bitrate: prepared.bitrate,
      durationSec
    })
    const createdAt = new Date().toISOString()
    const checkpoint = buildCheckpoint(input, sourceStat, split.chunks.length)
    return await transcribeChunks({
      chunks: split.chunks,
      model: input.auth.model,
      createdAt,
      timelineEndSec: split.timelineEndSec,
      post: (chunk, onWaiting) => postChunk(input, prepared.mimeType, chunk, onWaiting),
      toPiece: (payload) => pieceFor(input.auth, payload),
      onProgress: (event) => reportChunk(input.onStage, event),
      checkpoint
    })
  } finally {
    await prepared.cleanup()
  }
}

async function transcribeDualTrack(input: TranscribeWithAuthInput): Promise<TranscriptDocument> {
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
    }> = []
    let timelineEndSec = 0

    for (const track of activeTracks) {
      const info = await stat(track.path)
      const durationSec = await resolveTrackDurationSec(track.path, bitrate, input.probeDurationSec)
      timelineEndSec = Math.max(timelineEndSec, durationSec)

      if (needsSttSplit(info.size, durationSec)) {
        const split = await splitPreparedMp3(track.path, {
          bitrate,
          durationSec,
          filePrefix: track.prefix
        })
        timelineEndSec = Math.max(timelineEndSec, split.timelineEndSec)
        for (const chunk of split.chunks) {
          combinedChunks.push({
            path: chunk.path,
            fileName: chunk.fileName,
            offsetSec: chunk.offsetSec,
            overlapSec: chunk.overlapSec,
            channel: track.channel,
            ...(track.fixedSpeakerLabel ? { fixedSpeakerLabel: track.fixedSpeakerLabel } : {})
          })
        }
      } else {
        combinedChunks.push({
          path: track.path,
          fileName: track.fileName,
          offsetSec: 0,
          overlapSec: 0,
          channel: track.channel,
          ...(track.fixedSpeakerLabel ? { fixedSpeakerLabel: track.fixedSpeakerLabel } : {})
        })
      }
    }

    const checkpoint = buildCheckpoint(input, sourceStat, combinedChunks.length)
    return await transcribeChunks({
      chunks: combinedChunks,
      model: input.auth.model,
      createdAt,
      timelineEndSec,
      post: (chunk, onWaiting) => postChunk(input, prepared.mimeType, chunk, onWaiting),
      toPiece: (payload) => pieceFor(input.auth, payload),
      onProgress: (event) => reportChunk(input.onStage, event),
      checkpoint
    })
  } finally {
    await prepared.cleanup()
  }
}

async function resolveTrackDurationSec(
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

function buildCheckpoint(
  input: TranscribeWithAuthInput,
  sourceStat: { size: number; mtimeMs: number } | null,
  totalChunks: number
) {
  if (!input.checkpointPath || !sourceStat) return undefined
  return {
    path: input.checkpointPath,
    fingerprint: {
      audioSize: sourceStat.size,
      audioMtimeMs: sourceStat.mtimeMs,
      provider: input.auth.provider,
      model: input.auth.model,
      chunkMaxSeconds: STT_CHUNK_MAX_SECONDS,
      overlapSeconds: STT_CHUNK_OVERLAP_SECONDS,
      totalChunks
    }
  }
}

async function transcribeSingle(
  input: {
    auth: ActiveAuth
    fetchImpl?: typeof fetch
    onStage?: StageReport
  },
  prepared: PreparedSttAudio
): Promise<TranscriptDocument> {
  input.onStage?.('uploading')
  const onWaiting = (): void => {
    input.onStage?.('waiting')
  }
  if (input.auth.provider === 'openai') {
    return transcribeWavOpenAi({
      apiKey: input.auth.token,
      audioPath: prepared.path,
      mimeType: prepared.mimeType,
      fileName: prepared.fileName,
      model: input.auth.model,
      fetchImpl: input.fetchImpl,
      onWaiting
    })
  }
  if (isXai(input.auth)) {
    return transcribeWav({
      apiKey: input.auth.token,
      audioPath: prepared.path,
      mimeType: prepared.mimeType,
      fileName: prepared.fileName,
      model: input.auth.model,
      fetchImpl: input.fetchImpl,
      onWaiting
    })
  }
  throw new Error('This provider is not available.')
}

function postChunk(
  input: { auth: ActiveAuth; fetchImpl?: typeof fetch },
  mimeType: string,
  chunk: { path: string; fileName: string },
  onWaiting: () => void
): Promise<unknown> {
  if (input.auth.provider === 'openai') {
    return postOpenAiTranscription({
      apiKey: input.auth.token,
      audioPath: chunk.path,
      mimeType,
      fileName: chunk.fileName,
      model: input.auth.model,
      fetchImpl: input.fetchImpl,
      onWaiting
    })
  }
  if (isXai(input.auth)) {
    return postXaiTranscription({
      apiKey: input.auth.token,
      audioPath: chunk.path,
      mimeType,
      fileName: chunk.fileName,
      model: input.auth.model,
      fetchImpl: input.fetchImpl,
      onWaiting
    })
  }
  throw new Error('This provider is not available.')
}

function pieceFor(auth: ActiveAuth, payload: unknown): SttPiece {
  if (auth.provider === 'openai') return pieceFromDiarizedPayload(payload)
  if (isXai(auth)) return pieceFromWordPayload(payload)
  throw new Error('This provider is not available.')
}

function reportChunk(
  onStage: StageReport | undefined,
  event: { index: number; count: number; phase: SttChunkProgressPhase }
): void {
  if (event.count < 2) {
    if (event.phase !== 'cached') onStage?.(event.phase)
    return
  }
  const shown = event.index + 1
  if (event.phase === 'cached') {
    onStage?.('preparing', `Resumed chunk ${shown} of ${event.count}`)
    return
  }
  const message =
    event.phase === 'uploading'
      ? `Uploading chunk ${shown} of ${event.count}`
      : `Waiting for model (chunk ${shown} of ${event.count})`
  onStage?.(event.phase, message)
}

function isXai(auth: ActiveAuth): boolean {
  return auth.provider === 'xai-oauth' || auth.provider === 'xai-key'
}

export async function completeChatWithAuth(input: {
  auth: ActiveAuth
  messages: ChatMessage[]
  jsonMode?: boolean
  fetchImpl?: typeof fetch
}): Promise<string> {
  if (input.auth.provider === 'openai') {
    return completeChatOpenAi({
      apiKey: input.auth.token,
      model: input.auth.model,
      messages: input.messages,
      jsonMode: input.jsonMode,
      fetchImpl: input.fetchImpl
    })
  }
  if (isXai(input.auth)) {
    return completeChatXai({
      apiKey: input.auth.token,
      model: input.auth.model,
      messages: input.messages,
      jsonMode: input.jsonMode,
      fetchImpl: input.fetchImpl
    })
  }
  throw new Error('This provider is not available.')
}

export async function summarizeWithAuth(input: {
  auth: ActiveAuth
  prompt: string
  jsonMode?: boolean
  fetchImpl?: typeof fetch
  onStage?: (stage: 'waiting') => void
}): Promise<{ draft: MinutesDraft; markdown: string }> {
  input.onStage?.('waiting')
  if (input.auth.provider === 'openai') {
    return completeMinutesOpenAi({
      apiKey: input.auth.token,
      prompt: input.prompt,
      model: input.auth.model,
      jsonMode: input.jsonMode,
      fetchImpl: input.fetchImpl
    })
  }
  if (isXai(input.auth)) {
    return completeMinutes({
      apiKey: input.auth.token,
      prompt: input.prompt,
      model: input.auth.model,
      jsonMode: input.jsonMode,
      fetchImpl: input.fetchImpl
    })
  }
  throw new Error('This provider is not available.')
}
