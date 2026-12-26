import { isSafeModelId } from './config-env.js'
import {
  STT_TIMEOUT_MS,
  mapUpstreamError,
  safeJsonParse,
  upstreamNetworkError,
  type SttForwardInput,
  type UpstreamResult
} from './upstream-common.js'
import {
  deleteGeminiFile,
  isSameOriginGeminiUrl,
  uploadGeminiFileResumable
} from './upstream-gemini-files.js'
import {
  extractGeminiCandidateText,
  geminiInvalidJsonError,
  geminiInvalidModelError,
  geminiRedirectError
} from './upstream-gemini.js'

export const GEMINI_INLINE_MAX_BYTES = 14 * 1024 * 1024

const STT_SYSTEM_INSTRUCTION =
  'You are a verbatim meeting transcription and speaker diarization engine. ' +
  'Transcribe every spoken utterance accurately in chronological order. ' +
  'Assign consistent speaker labels ("Speaker 1", "Speaker 2", etc.) across the recording. ' +
  'Provide accurate utterance start and end timestamps in seconds (end >= start). ' +
  'Preserve the spoken language(s) and natural code-switching without translating. ' +
  'If the audio contains only silence or no intelligible speech, return {"segments": [], "text": ""}. ' +
  'Return strictly valid JSON matching the provided schema.'

const STT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    segments: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          speaker: { type: 'STRING' },
          start: { type: 'NUMBER' },
          end: { type: 'NUMBER' },
          text: { type: 'STRING' }
        },
        required: ['speaker', 'start', 'end', 'text']
      }
    },
    text: { type: 'STRING' }
  },
  required: ['segments']
}

export async function forwardGeminiTranscription(
  input: SttForwardInput,
  fetchImpl: typeof fetch,
  secrets: string[]
): Promise<UpstreamResult> {
  if (!isSafeModelId(input.model)) {
    return geminiInvalidModelError()
  }

  const audioBuffer = Buffer.from(await input.file.arrayBuffer())
  const mimeType = normalizeAudioMimeType(input.file.type, input.fileName)
  const userPrompt = buildSttUserPrompt(input.language, input.prompt)

  if (audioBuffer.byteLength <= GEMINI_INLINE_MAX_BYTES) {
    return await executeGeminiSttGenerate(
      input,
      { inlineData: { mimeType, data: audioBuffer.toString('base64') } },
      userPrompt,
      fetchImpl,
      secrets
    )
  }

  const uploaded = await uploadGeminiFileResumable({
    baseUrl: input.config.voice.baseUrl,
    apiKey: input.config.voice.apiKey,
    allowInsecureHttp: input.config.allowInsecureHttp,
    audioBuffer,
    mimeType,
    fetchImpl,
    secrets
  })
  if (!uploaded.ok) {
    return uploaded.error
  }

  try {
    if (
      !isSameOriginGeminiUrl(
        uploaded.fileUri,
        input.config.voice.baseUrl,
        input.config.allowInsecureHttp
      )
    ) {
      return geminiInvalidJsonError(
        'Upstream speech-to-text file upload returned an invalid file URI.'
      )
    }
    return await executeGeminiSttGenerate(
      input,
      { fileData: { mimeType, fileUri: uploaded.fileUri } },
      userPrompt,
      fetchImpl,
      secrets
    )
  } finally {
    await deleteGeminiFile(
      input.config.voice.baseUrl,
      input.config.voice.apiKey,
      uploaded.fileName,
      fetchImpl
    )
  }
}

export function normalizeAudioMimeType(fileType: string | undefined, fileName: string): string {
  const baseType = (fileType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (baseType && baseType !== 'application/octet-stream' && baseType.startsWith('audio/')) {
    return baseType === 'audio/mp3' ? 'audio/mpeg' : baseType
  }
  const trimmed = fileName.trim().toLowerCase()
  const dot = trimmed.lastIndexOf('.')
  const ext = dot >= 0 ? trimmed.slice(dot) : ''
  switch (ext) {
    case '.mp3':
      return 'audio/mpeg'
    case '.wav':
      return 'audio/wav'
    case '.ogg':
      return 'audio/ogg'
    case '.m4a':
      return 'audio/mp4'
    case '.webm':
      return 'audio/webm'
    default:
      return 'audio/mpeg'
  }
}

async function executeGeminiSttGenerate(
  input: SttForwardInput,
  audioPart: Record<string, unknown>,
  userPrompt: string,
  fetchImpl: typeof fetch,
  secrets: string[]
): Promise<UpstreamResult> {
  const url = `${input.config.voice.baseUrl}/v1beta/models/${encodeURIComponent(input.model)}:generateContent`
  const body = {
    systemInstruction: { parts: [{ text: STT_SYSTEM_INSTRUCTION }] },
    contents: [{ role: 'user', parts: [audioPart, { text: userPrompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: STT_RESPONSE_SCHEMA
    }
  }

  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': input.config.voice.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(STT_TIMEOUT_MS)
    })
  } catch (err) {
    return upstreamNetworkError(err)
  }

  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {})
    return geminiRedirectError()
  }

  const raw = await response.text()
  if (!response.ok) {
    return mapUpstreamError(response.status, raw, secrets)
  }

  const parsed = safeJsonParse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return geminiInvalidJsonError('Upstream speech-to-text returned invalid JSON.')
  }

  return normalizeGeminiSttResponse(parsed as Record<string, unknown>)
}

function normalizeGeminiSttResponse(parsed: Record<string, unknown>): UpstreamResult {
  const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : null
  const firstCandidate =
    candidates && candidates[0] && typeof candidates[0] === 'object'
      ? (candidates[0] as Record<string, unknown>)
      : null
  if (!firstCandidate) {
    return geminiInvalidJsonError('Upstream speech-to-text returned invalid JSON.')
  }

  const rawText = stripCodeFences(extractGeminiCandidateText(firstCandidate))
  const sttPayload = safeJsonParse(rawText)
  if (!sttPayload || typeof sttPayload !== 'object' || Array.isArray(sttPayload)) {
    return geminiInvalidJsonError('Upstream speech-to-text returned invalid JSON.')
  }

  const rec = sttPayload as Record<string, unknown>
  if (!Array.isArray(rec.segments) && typeof rec.text !== 'string') {
    return geminiInvalidJsonError('Upstream speech-to-text returned invalid JSON.')
  }

  const segments: { speaker: string; start: number; end: number; text: string }[] = []
  if (Array.isArray(rec.segments)) {
    for (const item of rec.segments) {
      if (!item || typeof item !== 'object') continue
      const seg = item as Record<string, unknown>
      const text = typeof seg.text === 'string' ? seg.text.trim() : ''
      if (!text) continue
      const speaker =
        typeof seg.speaker === 'string' && seg.speaker.trim() ? seg.speaker.trim() : 'Speaker 1'
      const start =
        typeof seg.start === 'number' && Number.isFinite(seg.start) && seg.start >= 0
          ? seg.start
          : 0
      const end =
        typeof seg.end === 'number' && Number.isFinite(seg.end) && seg.end >= start
          ? seg.end
          : start
      segments.push({ speaker, start, end, text })
    }
  }

  const topText = typeof rec.text === 'string' ? rec.text.trim() : ''
  const joinedText = segments
    .map((s) => s.text)
    .join(' ')
    .trim()
  const text = topText || joinedText
  const duration = segments.reduce((max, s) => Math.max(max, s.end), 0)

  return {
    status: 200,
    body: { text, segments, duration },
    durationSec: duration > 0 ? duration : undefined
  }
}

function buildSttUserPrompt(language?: string, prompt?: string): string {
  const parts = [
    'Transcribe this audio recording verbatim with speaker diarization and timestamps in seconds.'
  ]
  if (language?.trim()) {
    parts.push(
      `Primary spoken language hint: ${language.trim().slice(0, 64)} (still preserve any code-switching).`
    )
  }
  if (prompt?.trim()) {
    parts.push(`Vocabulary/context hint: ${prompt.trim().slice(0, 1000)}.`)
  }
  return parts.join(' ')
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim()
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  return match?.[1]?.trim() ?? trimmed
}
