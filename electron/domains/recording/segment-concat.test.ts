import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveFfmpegBinary } from '../../capture/ffmpeg-binary'
import { runFfmpeg } from '../../capture/ffmpeg-run'
import { LIBRARY_AUDIO_TMP_FILE } from './layout'
import {
  CONCAT_MANIFEST_FILE,
  concatMp3Args,
  escapeConcatPath,
  estimateMp3DurationMs,
  finalizeSegmentsToMp3,
  formatConcatManifest,
  listNonEmptySegments,
  parseFfmpegDurationMs
} from './segment-concat'

describe('segment concat helpers', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-concat-'))
    dirs.push(dir)
    return dir
  }

  it('lists non-empty seg-*.mp3 files in sorted numeric order', async () => {
    const segDir = tempDir()
    writeFileSync(join(segDir, 'seg-00010.mp3'), 'ten')
    writeFileSync(join(segDir, 'seg-00002.mp3'), 'two')
    writeFileSync(join(segDir, 'seg-00000.mp3'), 'zero')
    writeFileSync(join(segDir, 'seg-00001.mp3'), '')
    writeFileSync(join(segDir, 'notes.txt'), 'ignored')

    const listed = await listNonEmptySegments(segDir)
    expect(listed.map((item) => item.name)).toEqual([
      'seg-00000.mp3',
      'seg-00002.mp3',
      'seg-00010.mp3'
    ])
  })

  it('escapes single quotes and spaces safely in concat manifests', () => {
    expect(escapeConcatPath("/tmp/alice's meeting/seg-00000.mp3")).toBe(
      "/tmp/alice'\\''s meeting/seg-00000.mp3"
    )
    expect(
      formatConcatManifest([
        "/tmp/alice's meeting/seg-00000.mp3",
        'C:\\Users\\Bob\\segments\\seg-00001.mp3'
      ])
    ).toBe(
      "file '/tmp/alice'\\''s meeting/seg-00000.mp3'\n" +
        "file 'C:\\Users\\Bob\\segments\\seg-00001.mp3'\n"
    )
    expect(() => escapeConcatPath('/tmp/bad\npath/seg-00000.mp3')).toThrow()
  })

  it('builds stream-copy concat args with explicit mp3 format and zero re-encoding', () => {
    expect(concatMp3Args('/rec/segments/concat-list.txt', '/rec/audio.mp3.tmp')).toEqual([
      '-hide_banner',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      '/rec/segments/concat-list.txt',
      '-c',
      'copy',
      '-f',
      'mp3',
      '/rec/audio.mp3.tmp'
    ])
  })

  it('parses real duration preferring final stream-copy time= over header Duration:', () => {
    const stderr = `
Input #0, mp3, from 'audio.mp3':
  Duration: 00:00:10.00, start: 0.000000, bitrate: 96 kb/s
size=N/A time=00:01:20.50 bitrate=N/A speed=800x
size=N/A time=02:03:04.25 bitrate=N/A speed=950x
`
    expect(parseFfmpegDurationMs(stderr)).toBe((2 * 3600 + 3 * 60 + 4.25) * 1000)
    expect(parseFfmpegDurationMs('  Duration: 00:00:12.50, bitrate: 96 kb/s')).toBe(12_500)
    expect(parseFfmpegDurationMs('no timestamps here')).toBeNull()
    expect(estimateMp3DurationMs(120_000, 96)).toBe(10_000)
  })

  it('uses atomic copy+rename fast path for a single segment without calling ffmpeg concat', async () => {
    const dir = tempDir()
    const segDir = join(dir, 'segments')
    mkdirSync(segDir, { recursive: true })
    writeFileSync(join(segDir, 'seg-00000.mp3'), 'single-segment-mp3')
    const outPath = join(dir, 'audio.mp3')
    const runFfmpeg = vi.fn()

    const result = await finalizeSegmentsToMp3({
      segmentsDir: segDir,
      outputPath: outPath,
      runFfmpeg,
      probeDurationMs: async () => 9800
    })

    expect(runFfmpeg).not.toHaveBeenCalled()
    expect(result).toEqual({
      outputPath: outPath,
      bytes: 'single-segment-mp3'.length,
      segmentCount: 1,
      durationMs: 9800
    })
    expect(readFileSync(outPath, 'utf8')).toBe('single-segment-mp3')
    expect(existsSync(join(dir, LIBRARY_AUDIO_TMP_FILE))).toBe(false)
    // Segments remain until caller commits meta.json and cleans up.
    expect(existsSync(join(segDir, 'seg-00000.mp3'))).toBe(true)
  })

  it('concatenates multiple segments via stream-copy into audio.mp3.tmp then renames atomically', async () => {
    const dir = tempDir()
    const segDir = join(dir, 'segments')
    mkdirSync(segDir, { recursive: true })
    const s0 = join(segDir, 'seg-00000.mp3')
    const s1 = join(segDir, 'seg-00001.mp3')
    writeFileSync(s0, 'part-0')
    writeFileSync(s1, 'part-1')
    const outPath = join(dir, 'audio.mp3')

    let seenManifest = ''
    let seenArgs: string[] = []
    const result = await finalizeSegmentsToMp3({
      segmentsDir: segDir,
      outputPath: outPath,
      resolveFfmpeg: async () => '/usr/bin/ffmpeg',
      runFfmpeg: async (_ffmpeg, args) => {
        seenArgs = args
        const listPath = args[args.indexOf('-i') + 1]!
        seenManifest = readFileSync(listPath, 'utf8')
        const tmpOut = args.at(-1)!
        expect(tmpOut).toBe(join(dir, LIBRARY_AUDIO_TMP_FILE))
        writeFileSync(tmpOut, 'part-0+part-1')
      },
      probeDurationMs: async () => 20_400
    })

    expect(seenArgs).toContain('-f')
    expect(seenArgs).toContain('concat')
    expect(seenArgs).toContain('-c')
    expect(seenArgs).toContain('copy')
    expect(seenManifest).toContain(`file '${s0}'`)
    expect(seenManifest).toContain(`file '${s1}'`)
    expect(result).toEqual({
      outputPath: outPath,
      bytes: 'part-0+part-1'.length,
      segmentCount: 2,
      durationMs: 20_400
    })
    expect(readFileSync(outPath, 'utf8')).toBe('part-0+part-1')
    expect(existsSync(join(dir, LIBRARY_AUDIO_TMP_FILE))).toBe(false)
    expect(existsSync(join(segDir, CONCAT_MANIFEST_FILE))).toBe(false)
  })

  it('cleans up temp output and preserves segments when concat fails', async () => {
    const dir = tempDir()
    const segDir = join(dir, 'segments')
    mkdirSync(segDir, { recursive: true })
    writeFileSync(join(segDir, 'seg-00000.mp3'), 'part-0')
    writeFileSync(join(segDir, 'seg-00001.mp3'), 'part-1')
    const outPath = join(dir, 'audio.mp3')

    await expect(
      finalizeSegmentsToMp3({
        segmentsDir: segDir,
        outputPath: outPath,
        resolveFfmpeg: async () => '/usr/bin/ffmpeg',
        runFfmpeg: async (_ffmpeg, args) => {
          writeFileSync(args.at(-1)!, 'partial')
          throw new Error('concat boom')
        }
      })
    ).rejects.toThrow('concat boom')

    expect(existsSync(outPath)).toBe(false)
    expect(existsSync(join(dir, LIBRARY_AUDIO_TMP_FILE))).toBe(false)
    expect(existsSync(join(segDir, 'seg-00000.mp3'))).toBe(true)
    expect(existsSync(join(segDir, 'seg-00001.mp3'))).toBe(true)
  })

  it('concatenates real MP3 segments via real ffmpeg into audio.mp3.tmp -> audio.mp3 with probed duration > 0', async () => {
    const ffmpeg = await findTestFfmpeg()
    if (!ffmpeg) {
      throw new Error(
        'ffmpeg binary is required for real segment-concat test (install ffmpeg on PATH, fetch into vendor/ffmpeg, or set FFMPEG_PATH).'
      )
    }

    const dir = tempDir()
    const segDir = join(dir, 'segments')
    mkdirSync(segDir, { recursive: true })
    const outPath = join(dir, 'audio.mp3')

    for (const index of [0, 1, 2]) {
      const segPath = join(segDir, `seg-0000${index}.mp3`)
      await runFfmpeg(
        ffmpeg,
        [
          '-hide_banner',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=48000:cl=stereo',
          '-t',
          '0.5',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '96k',
          segPath
        ],
        'Failed to generate test MP3 segment'
      )
    }

    const result = await finalizeSegmentsToMp3({
      segmentsDir: segDir,
      outputPath: outPath,
      resolveFfmpeg: async () => ffmpeg
    })

    expect(existsSync(outPath)).toBe(true)
    expect(statSync(outPath).size).toBeGreaterThan(0)
    expect(existsSync(join(dir, LIBRARY_AUDIO_TMP_FILE))).toBe(false)
    expect(existsSync(join(segDir, CONCAT_MANIFEST_FILE))).toBe(false)
    expect(result.segmentCount).toBe(3)
    expect(result.bytes).toBe(statSync(outPath).size)
    expect(result.durationMs).not.toBeNull()
    expect(result.durationMs ?? 0).toBeGreaterThan(0)
  })
})

async function findTestFfmpeg(): Promise<string | null> {
  const candidates: string[] = []
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH)
  const repoRoot = join(new URL('../../..', import.meta.url).pathname)
  candidates.push(
    join(
      repoRoot,
      'vendor',
      'ffmpeg',
      process.platform === 'win32' ? 'win-x64' : 'linux-x64',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    )
  )
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  try {
    return await resolveFfmpegBinary()
  } catch {
    return null
  }
}
