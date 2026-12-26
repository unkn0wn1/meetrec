import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  type ReadStream
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleLibraryAudioRequest, parseByteRange } from './audio-stream'
import { recordingLayout } from './layout'

describe('meetrec:// streaming audio protocol', () => {
  const dirs: string[] = []
  const ID = '2026-09-24T10-00-00-000Z-abcdef'
  const PAYLOAD = Buffer.from('0123456789abcdefghij') // 20 bytes

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function seedAudio(fileName: 'audio.mp3' | 'audio.wav' = 'audio.mp3'): string {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-proto-'))
    dirs.push(root)
    const layout = recordingLayout(root, ID)
    mkdirSync(layout.dir, { recursive: true })
    writeFileSync(join(layout.dir, fileName), PAYLOAD)
    return root
  }

  it('streams full file with 200 OK and Accept-Ranges', async () => {
    const root = seedAudio('audio.mp3')
    const req = new Request(`meetrec://recording/${encodeURIComponent(ID)}/audio.mp3`)
    const res = await handleLibraryAudioRequest(() => root, req)

    expect(res.status).toBe(200)
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('content-type')).toBe('audio/mpeg')
    expect(res.headers.get('content-length')).toBe('20')
    expect(await res.text()).toBe('0123456789abcdefghij')
  })

  it('serves 206 Partial Content for closed, open-ended, and suffix ranges', async () => {
    const root = seedAudio('audio.wav')
    const baseUrl = `meetrec://recording/${encodeURIComponent(ID)}/audio.wav`

    const closed = await handleLibraryAudioRequest(
      () => root,
      new Request(baseUrl, { headers: { Range: 'bytes=4-9' } })
    )
    expect(closed.status).toBe(206)
    expect(closed.headers.get('content-type')).toBe('audio/wav')
    expect(closed.headers.get('content-range')).toBe('bytes 4-9/20')
    expect(closed.headers.get('content-length')).toBe('6')
    expect(await closed.text()).toBe('456789')

    const clamped = await handleLibraryAudioRequest(
      () => root,
      new Request(baseUrl, { headers: { Range: 'bytes=15-999' } })
    )
    expect(clamped.status).toBe(206)
    expect(clamped.headers.get('content-range')).toBe('bytes 15-19/20')
    expect(clamped.headers.get('content-length')).toBe('5')
    expect(await clamped.text()).toBe('fghij')

    const open = await handleLibraryAudioRequest(
      () => root,
      new Request(baseUrl, { headers: { Range: 'bytes=10-' } })
    )
    expect(open.status).toBe(206)
    expect(open.headers.get('content-range')).toBe('bytes 10-19/20')
    expect(open.headers.get('content-length')).toBe('10')
    expect(await open.text()).toBe('abcdefghij')

    const suffix = await handleLibraryAudioRequest(
      () => root,
      new Request(baseUrl, { headers: { Range: 'bytes=-5' } })
    )
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes 15-19/20')
    expect(suffix.headers.get('content-length')).toBe('5')
    expect(await suffix.text()).toBe('fghij')
  })

  it('returns 416 Range Not Satisfiable on out-of-bounds or malformed ranges', async () => {
    const root = seedAudio('audio.mp3')
    const baseUrl = `meetrec://recording/${encodeURIComponent(ID)}/audio.mp3`

    for (const badRange of [
      'bytes=20-25',
      'bytes=100-',
      'bytes=9-4',
      'bytes=-0',
      'bytes=0-1, 2-3',
      'bytes=abc-def',
      'items=0-5',
      'bytes='
    ]) {
      const res = await handleLibraryAudioRequest(
        () => root,
        new Request(baseUrl, { headers: { Range: badRange } })
      )
      expect(res.status, badRange).toBe(416)
      expect(res.headers.get('content-range'), badRange).toBe('bytes */20')
    }
    expect(parseByteRange('bytes=0-0', 0)).toBeNull()
  })

  it('rejects path traversal and non-allowlisted filenames with 404', async () => {
    const root = seedAudio('audio.mp3')
    writeFileSync(join(root, 'secret.txt'), 'nope')
    writeFileSync(join(recordingLayout(root, ID).dir, 'audio.mp3.partial'), 'partial')
    writeFileSync(join(recordingLayout(root, ID).dir, 'meta.json'), '{}')

    for (const badUrl of [
      'meetrec://recording/..%2Fsecret/audio.mp3',
      'meetrec://recording/../../etc/passwd',
      `meetrec://recording/${encodeURIComponent(ID)}/audio.mp3.partial`,
      `meetrec://recording/${encodeURIComponent(ID)}/meta.json`,
      `meetrec://recording/${encodeURIComponent(ID)}/nested/audio.mp3`,
      'meetrec://recording/not-safe/audio.mp3'
    ]) {
      const res = await handleLibraryAudioRequest(() => root, new Request(badUrl))
      expect(res.status, badUrl).toBe(404)
    }
  })

  it('destroys the underlying ReadStream when request.signal aborts', async () => {
    const root = seedAudio('audio.mp3')
    let created: ReadStream | null = null
    let destroySpy: { mock: { calls: unknown[][] } } | null = null
    const abortController = new AbortController()
    const req = new Request(`meetrec://recording/${encodeURIComponent(ID)}/audio.mp3`, {
      signal: abortController.signal
    })

    const res = await handleLibraryAudioRequest(() => root, req, {
      createStream: (path, options) => {
        const stream = createReadStream(path, options)
        created = stream
        destroySpy = vi.spyOn(stream, 'destroy')
        return stream
      }
    })

    expect(res.status).toBe(200)
    expect(created).not.toBeNull()
    abortController.abort()
    expect(destroySpy).toHaveBeenCalled()
    expect(created!.destroyed).toBe(true)
  })
})
