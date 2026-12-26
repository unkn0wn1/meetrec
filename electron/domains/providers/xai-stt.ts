import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { documentFromStt, type TranscriptDocument } from '../transcript/parse'
import { STT_TIMEOUT_MS, fetchWithRetry } from './http-retry'
import { XAI_STT_URL } from './models'

export const STT_URL = XAI_STT_URL

export async function transcribeWav(input: {
  apiKey: string
  audioPath: string
  model: string
  language?: string
  mimeType?: string
  fileName?: string
  fetchImpl?: typeof fetch
  onWaiting?: () => void
}): Promise<TranscriptDocument> {
  const payload = await postXaiTranscription(input)
  return documentFromStt(payload, input.model, new Date().toISOString())
}

export async function postXaiTranscription(input: {
  apiKey: string
  audioPath: string
  model: string
  language?: string
  mimeType?: string
  fileName?: string
  fetchImpl?: typeof fetch
  onWaiting?: () => void
}): Promise<unknown> {
  const bytes = await readFile(input.audioPath)
  const mimeType = input.mimeType ?? 'audio/wav'
  const fileName = input.fileName ?? basename(input.audioPath)
  const language = input.language?.trim()

  const buildInit = (): RequestInit => {
    const form = new FormData()
    form.append('model', input.model)
    form.append('diarize', 'true')
    if (language) form.append('language', language)
    form.append('format', 'true')
    form.append('file', new Blob([bytes], { type: mimeType }), fileName)
    return {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.apiKey}` },
      body: form
    }
  }

  input.onWaiting?.()
  const response = await fetchWithRetry(STT_URL, buildInit, {
    fetchImpl: input.fetchImpl,
    timeoutMs: STT_TIMEOUT_MS
  })
  const raw = await response.text()
  if (!response.ok) {
    throw new Error(sttErrorMessage(response.status, raw))
  }
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new Error('Speech-to-text returned a response that was not JSON.')
  }
}

export function sttErrorMessage(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return 'xAI rejected the credentials. Open Settings and sign in or save a working key.'
  }
  if (status === 413) {
    return (
      'Speech-to-text rejected the upload as too large (HTTP 413). ' +
      'MeetRec compresses audio before upload; try a shorter recording if this persists.'
    )
  }
  const detail = sanitizeApiError(body)
  return detail
    ? `Speech-to-text failed (${status}): ${detail}`
    : `Speech-to-text failed (${status}).`
}

export function sanitizeApiError(body: string): string {
  const extracted = extractJsonError(body) ?? body
  return extracted
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

function extractJsonError(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body)
    if (!parsed || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    if (typeof record.error === 'string') return record.error
    if (record.error && typeof record.error === 'object') {
      const nested = (record.error as Record<string, unknown>).message
      if (typeof nested === 'string') return nested
    }
    if (typeof record.message === 'string') return record.message
  } catch {
    return null
  }
  return null
}
