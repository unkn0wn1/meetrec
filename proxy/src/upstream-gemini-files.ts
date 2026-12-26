import {
  STT_TIMEOUT_MS,
  mapUpstreamError,
  safeJsonParse,
  upstreamNetworkError,
  type UpstreamResult
} from './upstream-common.js'
import { geminiInvalidJsonError, geminiRedirectError } from './upstream-gemini.js'

const GEMINI_FILE_DELETE_TIMEOUT_MS = 10_000
export const GEMINI_FILE_NAME_RE = /^files\/[A-Za-z0-9._-]+$/

export async function uploadGeminiFileResumable(input: {
  baseUrl: string
  apiKey: string
  allowInsecureHttp: boolean
  audioBuffer: Buffer
  mimeType: string
  fetchImpl: typeof fetch
  secrets: string[]
}): Promise<
  { ok: true; fileName: string; fileUri: string } | { ok: false; error: UpstreamResult }
> {
  const startUrl = `${input.baseUrl}/upload/v1beta/files`
  let startRes: Response
  try {
    startRes = await input.fetchImpl(startUrl, {
      method: 'POST',
      headers: {
        'x-goog-api-key': input.apiKey,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(input.audioBuffer.byteLength),
        'X-Goog-Upload-Header-Content-Type': input.mimeType,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ file: { display_name: 'audio' } }),
      redirect: 'error',
      signal: AbortSignal.timeout(STT_TIMEOUT_MS)
    })
  } catch (err) {
    return { ok: false, error: upstreamNetworkError(err) }
  }

  if (startRes.status >= 300 && startRes.status < 400) {
    void startRes.body?.cancel().catch(() => {})
    return { ok: false, error: geminiRedirectError() }
  }

  if (!startRes.ok) {
    return {
      ok: false,
      error: mapUpstreamError(startRes.status, await startRes.text(), input.secrets)
    }
  }

  const uploadUrl = startRes.headers.get('x-goog-upload-url')?.trim() ?? ''
  if (!isSameOriginGeminiUrl(uploadUrl, input.baseUrl, input.allowInsecureHttp)) {
    return {
      ok: false,
      error: geminiInvalidJsonError(
        'Upstream speech-to-text returned an invalid resumable upload URL.'
      )
    }
  }

  let uploadRes: Response
  try {
    uploadRes = await input.fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        'x-goog-api-key': input.apiKey,
        'Content-Length': String(input.audioBuffer.byteLength),
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize',
        'Content-Type': input.mimeType
      },
      body: new Uint8Array(input.audioBuffer),
      redirect: 'error',
      signal: AbortSignal.timeout(STT_TIMEOUT_MS)
    })
  } catch (err) {
    return { ok: false, error: upstreamNetworkError(err) }
  }

  if (uploadRes.status >= 300 && uploadRes.status < 400) {
    void uploadRes.body?.cancel().catch(() => {})
    return { ok: false, error: geminiRedirectError() }
  }

  const raw = await uploadRes.text()
  if (!uploadRes.ok) {
    return { ok: false, error: mapUpstreamError(uploadRes.status, raw, input.secrets) }
  }

  const parsed = safeJsonParse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: geminiInvalidJsonError('Upstream speech-to-text file upload returned invalid JSON.')
    }
  }

  const root = parsed as Record<string, unknown>
  const fileObj =
    root.file && typeof root.file === 'object' && !Array.isArray(root.file)
      ? (root.file as Record<string, unknown>)
      : root
  const fileName = typeof fileObj.name === 'string' ? fileObj.name.trim() : ''
  const fileUri = typeof fileObj.uri === 'string' ? fileObj.uri.trim() : ''

  if (!GEMINI_FILE_NAME_RE.test(fileName)) {
    return {
      ok: false,
      error: geminiInvalidJsonError(
        'Upstream speech-to-text file upload returned an invalid file name.'
      )
    }
  }

  return { ok: true, fileName, fileUri }
}

export async function deleteGeminiFile(
  baseUrl: string,
  apiKey: string,
  fileName: string,
  fetchImpl: typeof fetch
): Promise<void> {
  if (!GEMINI_FILE_NAME_RE.test(fileName)) return
  try {
    const res = await fetchImpl(`${baseUrl}/v1beta/${fileName}`, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': apiKey },
      redirect: 'error',
      signal: AbortSignal.timeout(GEMINI_FILE_DELETE_TIMEOUT_MS)
    })
    void res.body?.cancel().catch(() => {})
  } catch {
    // Cleanup is best-effort; never mask the primary transcription result or error.
  }
}

export function isAllowedGeminiUrl(raw: string, allowInsecureHttp: boolean): boolean {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password) return false
    return parsed.protocol === 'https:' || (allowInsecureHttp && parsed.protocol === 'http:')
  } catch {
    return false
  }
}

export function isSameOriginGeminiUrl(
  raw: string,
  baseUrl: string,
  allowInsecureHttp: boolean
): boolean {
  if (!isAllowedGeminiUrl(raw, allowInsecureHttp)) return false
  try {
    return new URL(raw).origin === new URL(baseUrl).origin
  } catch {
    return false
  }
}
