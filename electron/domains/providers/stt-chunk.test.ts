import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  STT_CHUNK_MAX_SECONDS,
  STT_CHUNK_OVERLAP_SECONDS,
  STT_CHUNK_TARGET_BYTES,
  STT_UPLOAD_MAX_BYTES,
  needsSttSplit,
  planSttChunkWindows,
  splitPreparedMp3,
  sttBytesPerSecond,
  sttChunkSliceArgs,
  sttSegmentSeconds,
  transcribeChunks
} from './stt-chunk'

describe('STT upload size and duration thresholds', () => {
  it('enforces both 20 MB size cap and 1,200 s duration cap', () => {
    expect(STT_UPLOAD_MAX_BYTES).toBe(20_000_000)
    expect(STT_CHUNK_MAX_SECONDS).toBe(1200)
    expect(STT_CHUNK_OVERLAP_SECONDS).toBe(8)

    expect(needsSttSplit(20_000_000, 1200)).toBe(false)
    expect(needsSttSplit(20_000_001, 600)).toBe(true)
    // A 25-33 minute 48 kbps MP3 is only ~9-12 MB (< 20 MB) but > 1,200 s: must split!
    expect(needsSttSplit(9_000_000, 1500)).toBe(true)
    expect(needsSttSplit(11_880_000, 1980)).toBe(true)
    expect(needsSttSplit(7_200_000, 1200)).toBe(false)
  })

  it('bounds planned chunk seconds by both target bytes and 1,200 s duration cap', () => {
    expect(sttBytesPerSecond('48k')).toBe(6000)
    expect(sttSegmentSeconds()).toBe(1200)
    expect(sttSegmentSeconds(STT_CHUNK_TARGET_BYTES, '96k')).toBe(1200)
    expect(sttSegmentSeconds(STT_CHUNK_TARGET_BYTES, '256k')).toBe(562)
  })
})

describe('planSttChunkWindows', () => {
  it('generates overlapping windows bounded by 1,200 s with 8 s overlap', () => {
    // 25-minute recording (1500 s) -> 2 overlapping chunks
    const windows25m = planSttChunkWindows(1500)
    expect(windows25m).toEqual([
      { index: 0, startSec: 0, endSec: 1192, overlapSec: 0 },
      { index: 1, startSec: 1184, endSec: 1500, overlapSec: 8 }
    ])

    // 2-hour recording (7200 s) -> all chunks <= 1200 s and overlap previous by 8 s
    const windows2h = planSttChunkWindows(7200)
    expect(windows2h.length).toBeGreaterThanOrEqual(6)
    for (let i = 0; i < windows2h.length; i += 1) {
      const win = windows2h[i]!
      expect(win.endSec - win.startSec).toBeLessThanOrEqual(STT_CHUNK_MAX_SECONDS)
      if (i === 0) {
        expect(win.startSec).toBe(0)
        expect(win.overlapSec).toBe(0)
      } else {
        const prev = windows2h[i - 1]!
        expect(win.overlapSec).toBe(STT_CHUNK_OVERLAP_SECONDS)
        expect(prev.endSec - win.startSec).toBe(STT_CHUNK_OVERLAP_SECONDS)
      }
    }
    expect(windows2h[windows2h.length - 1]?.endSec).toBe(7200)
  })
})

describe('sttChunkSliceArgs', () => {
  it('stream-copies an overlapping window to an explicit mp3 output', () => {
    expect(sttChunkSliceArgs('/tmp/in.mp3', '/tmp/chunk-001.mp3', 1184, 1200)).toEqual([
      '-hide_banner',
      '-y',
      '-ss',
      '1184',
      '-i',
      '/tmp/in.mp3',
      '-t',
      '1200',
      '-map',
      '0:a:0',
      '-c',
      'copy',
      '-f',
      'mp3',
      '/tmp/chunk-001.mp3'
    ])
  })
})

describe('splitPreparedMp3', () => {
  it('slices overlapping windows inside the prepared directory for a 25-minute recording', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-stt-split-'))
    const prepared = join(dir, 'audio.mp3')
    await writeFile(prepared, Buffer.from('mp3'))
    const seen: string[][] = []
    try {
      const result = await splitPreparedMp3(prepared, {
        resolveFfmpeg: async () => 'ffmpeg',
        durationSec: 1500,
        runFfmpeg: async (_ffmpeg, args) => {
          seen.push(args)
          await writeFile(args[args.length - 1]!, Buffer.from('chunk'))
        }
      })
      expect(seen).toEqual([
        sttChunkSliceArgs(prepared, join(dir, 'chunk-000.mp3'), 0, 1192),
        sttChunkSliceArgs(prepared, join(dir, 'chunk-001.mp3'), 1184, 316)
      ])
      expect(result.chunks.map((chunk) => chunk.offsetSec)).toEqual([0, 1184])
      expect(result.chunks.map((chunk) => chunk.overlapSec)).toEqual([0, 8])
      expect(result.chunks.map((chunk) => chunk.fileName)).toEqual([
        'chunk-000.mp3',
        'chunk-001.mp3'
      ])
      expect(result.timelineEndSec).toBe(1500)
      const root = resolve(dir)
      for (const chunk of result.chunks) {
        const rel = relative(root, chunk.path)
        expect(rel.startsWith('..')).toBe(false)
        expect(isAbsolute(rel)).toBe(false)
        expect(dirname(chunk.path)).toBe(root)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('throws before any upload when a split piece is still over the 20 MB limit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-stt-split-'))
    const prepared = join(dir, 'audio.mp3')
    await writeFile(prepared, Buffer.from('mp3'))
    let posted = false
    try {
      await expect(async () => {
        const split = await splitPreparedMp3(prepared, {
          resolveFfmpeg: async () => 'ffmpeg',
          durationSec: 1500,
          runFfmpeg: async (_ffmpeg, args) => {
            await writeFile(args[args.length - 1]!, Buffer.from('chunk'))
          },
          stat: async (path) => ({
            size: path === prepared ? 9_000_000 : STT_UPLOAD_MAX_BYTES + 1
          })
        })
        await transcribeChunks({
          chunks: split.chunks,
          model: 'm',
          createdAt: '2026-09-25T00:00:00.000Z',
          timelineEndSec: split.timelineEndSec,
          post: async () => {
            posted = true
            return {}
          },
          toPiece: () => ({ text: '', language: null, segments: [], words: [] })
        })
      }).rejects.toThrow('A split piece is still over the 20 MB upload limit.')
      expect(posted).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
