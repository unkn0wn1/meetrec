import { createReadStream, type ReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { isSafeRecordingId } from '../../capture/paths'
import { libraryAudioContentType, recordingLayout } from './layout'

export interface ByteRange {
  start: number
  end: number
}

export interface LibraryAudioStreamDeps {
  createStream?: (path: string, options?: { start?: number; end?: number }) => ReadStream
}

/**
 * Parse a single HTTP byte Range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
 * Returns null when the header is malformed, multi-range, or unsatisfiable for `total`.
 */
export function parseByteRange(header: string, total: number): ByteRange | null {
  if (!Number.isSafeInteger(total) || total <= 0) return null
  const prefix = /^bytes=(.+)$/i.exec(header.trim())
  if (!prefix?.[1]) return null
  const spec = prefix[1].trim()
  if (!spec || spec.includes(',')) return null

  const closed = /^(\d+)-(\d+)$/.exec(spec)
  if (closed) {
    const start = Number(closed[1])
    const end = Number(closed[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
    if (start > end || start >= total) return null
    return { start, end: Math.min(end, total - 1) }
  }

  const open = /^(\d+)-$/.exec(spec)
  if (open) {
    const start = Number(open[1])
    if (!Number.isSafeInteger(start) || start >= total) return null
    return { start, end: total - 1 }
  }

  const suffixMatch = /^-(\d+)$/.exec(spec)
  if (suffixMatch) {
    const suffix = Number(suffixMatch[1])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    return { start: Math.max(0, total - suffix), end: total - 1 }
  }

  return null
}

/**
 * Stream a recording audio file for `meetrec://recording/<id>/<file>` with
 * HTTP 200 and 206 Partial Content Range support.
 */
export async function handleLibraryAudioRequest(
  recordingsDir: () => string,
  request: Request,
  deps?: LibraryAudioStreamDeps
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 })
  }

  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return new Response('Not found', { status: 404 })
  }

  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length !== 2) {
    return new Response('Not found', { status: 404 })
  }

  let id: string
  try {
    id = decodeURIComponent(parts[0] ?? '')
  } catch {
    return new Response('Not found', { status: 404 })
  }
  const file = parts[1] ?? ''
  const mime = libraryAudioContentType(file)
  if (!isSafeRecordingId(id) || !mime) {
    return new Response('Not found', { status: 404 })
  }

  const root = resolve(recordingsDir())
  const layout = recordingLayout(root, id)
  const filePath = resolve(layout.dir, file)
  if (!filePath.startsWith(`${root}${sep}`)) {
    return new Response('Not found', { status: 404 })
  }

  const info = await stat(filePath).catch(() => null)
  if (!info?.isFile()) {
    return new Response('Not found', { status: 404 })
  }
  const total = info.size
  const rangeHeader = request.headers.get('range')
  const openStream = deps?.createStream ?? createReadStream

  if (rangeHeader !== null) {
    const range = parseByteRange(rangeHeader, total)
    if (!range) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${total}`
        }
      })
    }
    const length = range.end - range.start + 1
    const headers = {
      'Accept-Ranges': 'bytes',
      'Content-Type': mime,
      'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
      'Content-Length': String(length)
    }
    if (request.method === 'HEAD') {
      return new Response(null, { status: 206, headers })
    }
    const stream = openStream(filePath, { start: range.start, end: range.end })
    return new Response(toAbortableWebStream(stream, request.signal), { status: 206, headers })
  }

  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': mime,
    'Content-Length': String(total)
  }
  if (request.method === 'HEAD' || total === 0) {
    return new Response(null, { status: 200, headers })
  }
  const stream = openStream(filePath)
  return new Response(toAbortableWebStream(stream, request.signal), { status: 200, headers })
}

function toAbortableWebStream(
  readStream: ReadStream,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const destroy = (): void => {
    if (!readStream.destroyed) readStream.destroy()
  }
  const detachAbort = (): void => {
    signal?.removeEventListener('abort', destroy)
  }
  if (signal?.aborted) {
    destroy()
  } else {
    signal?.addEventListener('abort', destroy, { once: true })
  }
  readStream.once('close', detachAbort)

  const webStream = Readable.toWeb(readStream) as ReadableStream<Uint8Array>
  const reader = webStream.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          detachAbort()
          controller.close()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        detachAbort()
        destroy()
        controller.error(error)
      }
    },
    async cancel(reason) {
      detachAbort()
      destroy()
      await reader.cancel(reason).catch(() => undefined)
    }
  })
}
