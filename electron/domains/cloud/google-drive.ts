import { readJson, shortTokenError } from '../calendar/redact'
import { memoryChunkSource, type ChunkSource } from './chunk-reader'
import { byteRanges, DRIVE_CHUNK_BYTES, type ByteRange } from './ranges'
import { fetchWithRetry, type CloudRetryOptions } from './retry'

const FOLDER_MIME = 'application/vnd.google-apps.folder'

export class CloudHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'CloudHttpError'
  }
}

export function folderQuery(): string {
  return [
    "name = 'meetrec'",
    `mimeType = '${FOLDER_MIME}'`,
    'trashed = false',
    "'root' in parents"
  ].join(' and ')
}

export function folderListUrl(): string {
  const url = new URL('https://www.googleapis.com/drive/v3/files')
  url.searchParams.set('q', folderQuery())
  url.searchParams.set('fields', 'files(id,name)')
  url.searchParams.set('pageSize', '10')
  return url.toString()
}

export function folderCreateBody(): { name: string; mimeType: string; parents: string[] } {
  return { name: 'meetrec', mimeType: FOLDER_MIME, parents: ['root'] }
}

export function resumableTarget(fileId?: string): { method: 'POST' | 'PATCH'; url: string } {
  if (fileId) {
    return {
      method: 'PATCH',
      url: `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable`
    }
  }
  return {
    method: 'POST',
    url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable'
  }
}

export function resumableMetadata(
  name: string,
  folderId: string,
  fileId?: string
): { name: string; parents?: string[] } {
  if (fileId) return { name }
  return { name, parents: [folderId] }
}

export function driveChunkRanges(size: number): ByteRange[] {
  return byteRanges(size, DRIVE_CHUNK_BYTES)
}

export async function ensureMeetrecFolder(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  retry?: CloudRetryOptions
): Promise<string> {
  const listed = await driveJson(folderListUrl(), accessToken, fetchImpl, undefined, retry)
  const files = filesFrom(listed)
  const existing = files.find((file) => file.id)
  if (existing?.id) return existing.id
  const created = await driveJson(
    'https://www.googleapis.com/drive/v3/files',
    accessToken,
    fetchImpl,
    {
      method: 'POST',
      body: JSON.stringify(folderCreateBody())
    },
    retry
  )
  const id = textId(created)
  if (!id) throw new Error('Google Drive did not return a folder.')
  return id
}

export async function uploadDriveFile(input: {
  accessToken: string
  folderId: string
  name: string
  mimeType: string
  body?: Uint8Array
  source?: ChunkSource
  fileId?: string
  fetchImpl?: typeof fetch
  retry?: CloudRetryOptions
}): Promise<string> {
  const fetchImpl = input.fetchImpl ?? fetch
  const source = input.source ?? memoryChunkSource(input.body ?? new Uint8Array(0))
  const target = resumableTarget(input.fileId)
  const started = await fetchWithRetry(
    target.url,
    {
      method: target.method,
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': input.mimeType,
        'X-Upload-Content-Length': String(source.size)
      },
      body: JSON.stringify(resumableMetadata(input.name, input.folderId, input.fileId))
    },
    fetchImpl,
    input.retry
  )
  const location = started.headers.get('location')
  if (!started.ok || !location) {
    const payload = await readJson(started)
    throw new CloudHttpError(
      started.status,
      shortTokenError(payload, `Google Drive did not start the upload (${started.status}).`)
    )
  }
  const finished = await putDriveChunks(location, source, input.accessToken, fetchImpl, input.retry)
  const id = textId(finished)
  if (!id) throw new Error('Google Drive did not return a file id.')
  return id
}

export async function trashDriveFile(input: {
  accessToken: string
  fileId: string
  fetchImpl?: typeof fetch
}): Promise<void> {
  const fetchImpl = input.fetchImpl ?? fetch
  const response = await fetchImpl(driveTrashUrl(input.fileId), {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ trashed: true })
  })
  if (response.ok || response.status === 404) return
  const payload = await readJson(response)
  throw new CloudHttpError(
    response.status,
    shortTokenError(payload, `Google Drive returned ${response.status}.`)
  )
}

export function driveTrashUrl(fileId: string): string {
  return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`
}

async function putDriveChunks(
  location: string,
  source: ChunkSource,
  accessToken: string,
  fetchImpl: typeof fetch,
  retry?: CloudRetryOptions
): Promise<unknown> {
  const ranges = driveChunkRanges(source.size)
  let last: unknown = null
  const slices = ranges.length > 0 ? ranges : [{ start: 0, end: -1 }]
  for (const range of slices) {
    const slice =
      range.end >= range.start
        ? await source.readSlice(range.start, range.end - range.start + 1)
        : new Uint8Array(0)
    const contentRange =
      source.size === 0 ? 'bytes */0' : `bytes ${range.start}-${range.end}/${source.size}`
    const response = await fetchWithRetry(
      location,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Length': String(slice.byteLength),
          'Content-Range': contentRange
        },
        body: Buffer.from(slice)
      },
      fetchImpl,
      retry
    )
    if (response.status === 308) continue
    const payload = await readJson(response)
    if (!response.ok) {
      throw new CloudHttpError(
        response.status,
        shortTokenError(payload, `Google Drive upload failed (${response.status}).`)
      )
    }
    last = payload
  }
  return last
}

async function driveJson(
  url: string,
  accessToken: string,
  fetchImpl: typeof fetch,
  init?: { method?: string; body?: string },
  retry?: CloudRetryOptions
): Promise<unknown> {
  const response = await fetchWithRetry(
    url,
    {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {})
      },
      body: init?.body
    },
    fetchImpl,
    retry
  )
  const payload = await readJson(response)
  if (!response.ok) {
    throw new CloudHttpError(
      response.status,
      shortTokenError(payload, `Google Drive returned ${response.status}.`)
    )
  }
  return payload
}

function filesFrom(payload: unknown): { id?: string }[] {
  if (!payload || typeof payload !== 'object') return []
  const files = (payload as Record<string, unknown>).files
  return Array.isArray(files) ? (files as { id?: string }[]) : []
}

function textId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const id = (payload as Record<string, unknown>).id
  return typeof id === 'string' && id ? id : null
}
