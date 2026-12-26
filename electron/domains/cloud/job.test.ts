import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyMeta } from '../recording/meta'
import { readMeta, writeMeta } from '../recording/store'
import { withFileChunkSource } from './chunk-reader'
import { uploadDriveFile } from './google-drive'
import { uploadRecording, type CloudStatusChangeEvent } from './job'
import { uploadOneDriveFile } from './onedrive'
import { sanitizeCloudError } from './retry'

const dirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meetrec-cloud-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('withFileChunkSource', () => {
  it('reads bounded byte slices via fs.open + read without loading the full file', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'sample.bin')
    const raw = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    writeFileSync(file, raw)

    await withFileChunkSource(file, async (source) => {
      expect(source.size).toBe(raw.byteLength)
      const first = await source.readSlice(0, 10)
      const middle = await source.readSlice(10, 6)
      const tail = await source.readSlice(30, 20)
      expect(Buffer.from(first).toString('utf8')).toBe('0123456789')
      expect(Buffer.from(middle).toString('utf8')).toBe('abcdef')
      expect(Buffer.from(tail).toString('utf8')).toBe('uvwxyz')
    })
  })
})

describe('chunked cloud upload retry', () => {
  it('retries Google Drive chunk PUTs on 429 and 503 with bounded backoff and succeeds on attempt 3', async () => {
    const delays: number[] = []
    let putAttempts = 0
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('uploadType=resumable')) {
        return new Response('', {
          status: 200,
          headers: { location: 'https://upload.example/session-1' }
        })
      }
      if (init?.method === 'PUT') {
        putAttempts += 1
        if (putAttempts === 1) {
          return new Response('{}', { status: 429, headers: { 'retry-after': '1' } })
        }
        if (putAttempts === 2) {
          return new Response('{}', { status: 503 })
        }
        return new Response(JSON.stringify({ id: 'drive-file-42' }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${url}`)
    }) as typeof fetch

    const id = await uploadDriveFile({
      accessToken: 'tok',
      folderId: 'folder-1',
      name: 'meeting.mp3',
      mimeType: 'audio/mpeg',
      body: new Uint8Array([1, 2, 3, 4]),
      fetchImpl,
      retry: {
        maxAttempts: 3,
        baseDelayMs: 50,
        sleep: async (ms) => {
          delays.push(ms)
        }
      }
    })

    expect(id).toBe('drive-file-42')
    expect(putAttempts).toBe(3)
    expect(delays).toEqual([1000, 100])
  })

  it('retries OneDrive chunk PUTs on transient network error and succeeds', async () => {
    const delays: number[] = []
    let putAttempts = 0
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('createUploadSession')) {
        return new Response(JSON.stringify({ uploadUrl: 'https://onedrive.example/upload-1' }), {
          status: 200
        })
      }
      if (init?.method === 'PUT') {
        putAttempts += 1
        if (putAttempts === 1) {
          throw new TypeError('fetch failed: ECONNRESET')
        }
        return new Response(JSON.stringify({ id: 'od-item-7' }), { status: 201 })
      }
      throw new Error(`Unexpected request: ${url}`)
    }) as typeof fetch

    const id = await uploadOneDriveFile({
      accessToken: 'tok',
      name: 'meeting.mp3',
      body: new Uint8Array([9, 8, 7]),
      fetchImpl,
      retry: {
        maxAttempts: 3,
        baseDelayMs: 25,
        sleep: async (ms) => {
          delays.push(ms)
        }
      }
    })

    expect(id).toBe('od-item-7')
    expect(putAttempts).toBe(2)
    expect(delays).toEqual([25])
  })
})

describe('uploadRecording status persistence', () => {
  it('persists uploading -> failed with sanitized error on failure, then uploaded on retry', async () => {
    const root = makeTempDir()
    const id = '2026-11-15T10-00-00-000Z-cloud1'
    const folder = join(root, id)
    mkdirSync(folder, { recursive: true })
    await writeMeta(root, {
      ...emptyMeta({ id, startedAt: '2026-11-15T10:00:00.000Z', title: 'Sync' }),
      paths: { audio: 'audio.mp3', transcript: 'transcript.json', summary: 'summary.md' }
    })
    writeFileSync(join(folder, 'audio.mp3'), Buffer.from('fake-mp3-bytes'))

    const events: CloudStatusChangeEvent[] = []
    const failingFetch = (async () => new Response('{}', { status: 503 })) as typeof fetch

    const failed = await uploadRecording({
      recordingsRoot: root,
      recordingId: id,
      provider: 'google',
      getAccess: async () => 'secret-token',
      fetchImpl: failingFetch,
      retry: { maxAttempts: 2, baseDelayMs: 0, sleep: async () => undefined },
      onStatusChange: (ev) => events.push(ev)
    })

    expect(failed.ok).toBe(false)
    expect(failed.message).toBe(
      'Cloud service is temporarily unavailable. Please retry in a moment.'
    )

    const failedMeta = await readMeta(root, id)
    expect(failedMeta?.cloudStatus).toBe('failed')
    expect(failedMeta?.cloudProvider).toBe('google')
    expect(failedMeta?.cloudError).toBe(failed.message)
    expect(events.map((e) => e.cloudStatus)).toEqual(['uploading', 'failed'])

    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [{ id: 'folder-99' }] }), { status: 200 })
      }
      if (url.includes('uploadType=resumable')) {
        return new Response('', {
          status: 200,
          headers: { location: 'https://upload.example/resumable-1' }
        })
      }
      if (init?.method === 'PUT') {
        return new Response(JSON.stringify({ id: 'drive-audio-1' }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const retried = await uploadRecording({
      recordingsRoot: root,
      recordingId: id,
      provider: 'google',
      getAccess: async () => 'secret-token',
      fetchImpl: okFetch,
      retry: { maxAttempts: 2, baseDelayMs: 0, sleep: async () => undefined },
      onStatusChange: (ev) => events.push(ev)
    })

    expect(retried).toEqual({ ok: true, message: 'Uploaded.' })
    const uploadedMeta = await readMeta(root, id)
    expect(uploadedMeta?.cloudStatus).toBe('uploaded')
    expect(uploadedMeta?.cloudError).toBeNull()
    expect(uploadedMeta?.cloudProvider).toBe('google')
    expect(uploadedMeta?.uploads?.google?.files.audio).toBe('drive-audio-1')
    expect(events.map((e) => e.cloudStatus)).toEqual([
      'uploading',
      'failed',
      'uploading',
      'uploaded'
    ])
  })

  it('re-reads fresh meta.json before each cloud patch so mid-upload speaker and topic updates survive', async () => {
    const root = makeTempDir()
    const id = '2026-11-15T11-00-00-000Z-merge1'
    const folder = join(root, id)
    mkdirSync(folder, { recursive: true })
    await writeMeta(root, {
      ...emptyMeta({ id, startedAt: '2026-11-15T11:00:00.000Z', title: 'Standup' }),
      speakers: [{ id: 'speaker-1', label: 'Speaker 1', name: '' }],
      topic: null,
      paths: { audio: 'audio.mp3', transcript: 'transcript.json', summary: 'summary.md' }
    })
    writeFileSync(join(folder, 'audio.mp3'), Buffer.from('fake-mp3-bytes'))
    writeFileSync(join(folder, 'summary.md'), 'Summary text')

    let mutatedMidUpload = false
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [{ id: 'folder-55' }] }), { status: 200 })
      }
      if (url.includes('uploadType=resumable')) {
        return new Response('', {
          status: 200,
          headers: { location: 'https://upload.example/resumable-merge' }
        })
      }
      if (init?.method === 'PUT') {
        if (!mutatedMidUpload) {
          mutatedMidUpload = true
          // Simulate concurrent speaker rename and summary topic update while upload is in flight.
          const current = (await readMeta(root, id))!
          await writeMeta(root, {
            ...current,
            speakers: [{ id: 'speaker-1', label: 'Speaker 1', name: 'Dr. Kavita' }],
            topic: 'Clinic Vaccine Plan'
          })
        }
        return new Response(JSON.stringify({ id: `drive-file-${Math.random()}` }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const result = await uploadRecording({
      recordingsRoot: root,
      recordingId: id,
      provider: 'google',
      getAccess: async () => 'token-1',
      fetchImpl,
      retry: { maxAttempts: 1, baseDelayMs: 0, sleep: async () => undefined }
    })

    expect(result).toEqual({ ok: true, message: 'Uploaded.' })
    const finalMeta = await readMeta(root, id)
    expect(finalMeta?.speakers).toEqual([
      { id: 'speaker-1', label: 'Speaker 1', name: 'Dr. Kavita' }
    ])
    expect(finalMeta?.topic).toBe('Clinic Vaccine Plan')
    expect(finalMeta?.cloudStatus).toBe('uploaded')
    expect(finalMeta?.cloudError).toBeNull()
    expect(finalMeta?.uploads?.google?.files.audio).toBeTruthy()
    expect(finalMeta?.uploads?.google?.files.summary).toBeTruthy()
  })

  it('sanitizes raw network and bearer token errors into safe plain English', () => {
    expect(sanitizeCloudError(new Error('fetch failed ENOTFOUND graph.microsoft.com'))).toBe(
      'Network error while uploading. Check your connection and retry.'
    )
    const redacted = sanitizeCloudError(new Error('Upload rejected Bearer sk-secret-1234567890'))
    expect(redacted).not.toContain('sk-secret-1234567890')
  })
})
