import { stat } from 'node:fs/promises'
import type { AudioChannels } from '../../capture/types'
import type { ChatMessage, MinutesDraft } from '../minutes/markdown'
import type { TranscriptDocument } from '../transcript/parse'
import type { ActiveAuth } from './auth'
import { completeChatOpenAi, completeMinutesOpenAi } from './openai-chat'
import { postOpenAiTranscription, transcribeWavOpenAi } from './openai-stt'
import {
  needsSttSplit,
  splitPreparedMp3,
  transcribeChunks,
  type SttChunkProgressPhase
} from './stt-chunk'
import {
  buildSttCheckpoint,
  resolveTrackDurationSec,
  transcribeDualTrackAudio,
  type SttStageReport
} from './stt-dual-track'
import {
  STT_BITRATE,
  prepareSttUpload,
  type PreparedDualTrackSttAudio,
  type PreparedSttAudio
} from './stt-prepare'
import { pieceFromDiarizedPayload, pieceFromWordPayload, type SttPiece } from './stt-stitch'
import { completeChatXai, completeMinutes } from './xai-chat'
import { postXaiTranscription, transcribeWav } from './xai-stt'

export interface TranscribeWithAuthInput {
  auth: ActiveAuth
  audioPath: string
  audioChannels?: AudioChannels | null
  checkpointPath?: string
  fetchImpl?: typeof fetch
  onStage?: SttStageReport
  probeDurationSec?: (path: string) => Promise<number | null>
  prepareDualTrack?: (audioPath: string) => Promise<PreparedDualTrackSttAudio>
}

export async function transcribeWithAuth(
  input: TranscribeWithAuthInput
): Promise<TranscriptDocument> {
  if (input.audioChannels === 'dual-track') {
    return transcribeDualTrackAudio({
      auth: input.auth,
      audioPath: input.audioPath,
      checkpointPath: input.checkpointPath,
      onStage: input.onStage,
      probeDurationSec: input.probeDurationSec,
      prepareDualTrack: input.prepareDualTrack,
      postChunk: (mimeType, chunk, onWaiting) => postChunk(input, mimeType, chunk, onWaiting),
      toPiece: (payload) => pieceFor(input.auth, payload),
      onProgress: (event) => reportChunk(input.onStage, event)
    })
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
    const limits = input.auth.proxyCapabilities

    if (!needsSttSplit(info.size, durationSec, limits)) {
      return await transcribeSingle(input, prepared)
    }
    const split = await splitPreparedMp3(prepared.path, {
      bitrate: prepared.bitrate,
      durationSec,
      maxUploadBytes: limits?.maxUploadBytes,
      maxChunkSec: limits?.maxChunkSeconds
    })
    const createdAt = new Date().toISOString()
    const checkpoint = buildSttCheckpoint({
      checkpointPath: input.checkpointPath,
      sourceStat,
      auth: input.auth,
      totalChunks: split.chunks.length,
      audioChannels: input.audioChannels ?? null,
      tracks: [{ track: 'single', silent: false, chunkCount: split.chunks.length }]
    })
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

async function transcribeSingle(
  input: {
    auth: ActiveAuth
    fetchImpl?: typeof fetch
    onStage?: SttStageReport
  },
  prepared: PreparedSttAudio
): Promise<TranscriptDocument> {
  input.onStage?.('uploading')
  const onWaiting = (): void => {
    input.onStage?.('waiting')
  }
  if (isOpenAiCompatible(input.auth)) {
    return transcribeWavOpenAi({
      apiKey: input.auth.token,
      audioPath: prepared.path,
      mimeType: prepared.mimeType,
      fileName: prepared.fileName,
      model: input.auth.model,
      ...openAiProxyOptions(input.auth, input.fetchImpl),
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
  if (isOpenAiCompatible(input.auth)) {
    return postOpenAiTranscription({
      apiKey: input.auth.token,
      audioPath: chunk.path,
      mimeType,
      fileName: chunk.fileName,
      model: input.auth.model,
      ...openAiProxyOptions(input.auth, input.fetchImpl),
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
  if (isOpenAiCompatible(auth)) return pieceFromDiarizedPayload(payload)
  if (isXai(auth)) return pieceFromWordPayload(payload)
  throw new Error('This provider is not available.')
}

function reportChunk(
  onStage: SttStageReport | undefined,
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

function isOpenAiCompatible(auth: ActiveAuth): boolean {
  return auth.provider === 'openai' || auth.provider === 'org-proxy'
}

function openAiProxyOptions(
  auth: ActiveAuth,
  overrideFetch?: typeof fetch
): {
  baseUrl?: string
  diarize?: boolean
  providerLabel?: string
  fetchImpl?: typeof fetch
  onUnauthorized?: (failedToken: string) => Promise<string | null>
} {
  if (auth.provider !== 'org-proxy') {
    return { fetchImpl: overrideFetch ?? auth.fetchImpl }
  }
  if (!auth.baseUrl) {
    throw new Error('Organization proxy URL is not configured.')
  }
  return {
    baseUrl: auth.baseUrl,
    diarize: auth.proxyCapabilities?.diarize,
    providerLabel: 'Organization proxy',
    fetchImpl: overrideFetch ?? auth.fetchImpl,
    onUnauthorized: auth.refreshToken
      ? async (failedToken: string) => {
          const refreshed = await auth.refreshToken!(failedToken)
          if (refreshed) auth.token = refreshed
          return refreshed
        }
      : undefined
  }
}

export async function completeChatWithAuth(input: {
  auth: ActiveAuth
  messages: ChatMessage[]
  jsonMode?: boolean
  fetchImpl?: typeof fetch
}): Promise<string> {
  if (isOpenAiCompatible(input.auth)) {
    const proxy = openAiProxyOptions(input.auth, input.fetchImpl)
    return completeChatOpenAi({
      apiKey: input.auth.token,
      model: input.auth.model,
      messages: input.messages,
      jsonMode: input.jsonMode,
      baseUrl: proxy.baseUrl,
      providerLabel: proxy.providerLabel,
      fetchImpl: proxy.fetchImpl,
      onUnauthorized: proxy.onUnauthorized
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
  if (isOpenAiCompatible(input.auth)) {
    const proxy = openAiProxyOptions(input.auth, input.fetchImpl)
    return completeMinutesOpenAi({
      apiKey: input.auth.token,
      prompt: input.prompt,
      model: input.auth.model,
      jsonMode: input.jsonMode,
      baseUrl: proxy.baseUrl,
      providerLabel: proxy.providerLabel,
      fetchImpl: proxy.fetchImpl,
      onUnauthorized: proxy.onUnauthorized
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
