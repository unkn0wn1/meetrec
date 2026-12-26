import { copyFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveFfmpegBinary } from '../../capture/ffmpeg-binary'
import { runFfmpeg, runFfmpegStderr } from '../../capture/ffmpeg-run'
import { LIBRARY_AUDIO_TMP_FILE } from './layout'

export const CONCAT_MANIFEST_FILE = 'concat-list.txt'
export const SEGMENT_CONCAT_FAILURE = 'Could not finalize the recorded audio segments.'
const SEGMENT_FILE_RE = /^seg-(\d+)\.mp3$/
const TIME_RE = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g
const DURATION_RE = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/

export interface SegmentEntry {
  name: string
  path: string
  size: number
  mtimeMs: number
}

export interface FinalizeSegmentsResult {
  outputPath: string
  bytes: number
  segmentCount: number
  durationMs: number | null
}

type RunFfmpegFn = (ffmpeg: string, args: string[]) => Promise<void>
type RunFfmpegTextFn = (ffmpeg: string, args: string[]) => Promise<string>

export interface FinalizeSegmentsOptions {
  segmentsDir: string
  outputPath: string
  resolveFfmpeg?: () => Promise<string>
  runFfmpeg?: RunFfmpegFn
  probeDurationMs?: (mp3Path: string) => Promise<number | null>
}

/** List non-empty `seg-*.mp3` files in sorted segment order. */
export async function listNonEmptySegments(segmentsDir: string): Promise<SegmentEntry[]> {
  let names: string[]
  try {
    names = await readdir(segmentsDir)
  } catch {
    return []
  }
  const matched: { name: string; index: number }[] = []
  for (const name of names) {
    const match = SEGMENT_FILE_RE.exec(name)
    if (!match) continue
    matched.push({ name, index: Number(match[1]) })
  }
  matched.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name))

  const segments: SegmentEntry[] = []
  for (const item of matched) {
    const path = join(segmentsDir, item.name)
    const info = await stat(path).catch(() => null)
    if (info?.isFile() && info.size > 0) {
      segments.push({ name: item.name, path, size: info.size, mtimeMs: info.mtimeMs })
    }
  }
  return segments
}

/** Escape a file path for FFmpeg's concat demuxer single-quoted `file '...'` syntax. */
export function escapeConcatPath(filePath: string): string {
  if (/[\r\n]/.test(filePath)) {
    throw new Error('Segment path contains invalid newline characters.')
  }
  return filePath.replaceAll("'", "'\\''")
}

export function formatConcatManifest(segmentPaths: string[]): string {
  return `${segmentPaths.map((path) => `file '${escapeConcatPath(path)}'`).join('\n')}\n`
}

export function concatMp3Args(manifestPath: string, tmpOutputPath: string): string[] {
  return [
    '-hide_banner',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    manifestPath,
    '-c',
    'copy',
    '-f',
    'mp3',
    tmpOutputPath
  ]
}

export function probeMp3DurationArgs(mp3Path: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'info',
    '-stats',
    '-i',
    mp3Path,
    '-c',
    'copy',
    '-f',
    'null',
    '-'
  ]
}

/**
 * Parse real audio duration in milliseconds from ffmpeg stderr output.
 * Prefers the final `time=HH:MM:SS.xx` stream-copy progress timestamp over the
 * header `Duration:` field so concatenated MP3 streams report true total length.
 */
export function parseFfmpegDurationMs(stderr: string): number | null {
  let lastTimeMs: number | null = null
  TIME_RE.lastIndex = 0
  for (;;) {
    const match = TIME_RE.exec(stderr)
    if (!match) break
    const parsed = hmsToMs(match[1], match[2], match[3])
    if (parsed !== null && parsed > 0) lastTimeMs = parsed
  }
  if (lastTimeMs !== null) return lastTimeMs

  const durationMatch = DURATION_RE.exec(stderr)
  if (!durationMatch) return null
  const headerMs = hmsToMs(durationMatch[1], durationMatch[2], durationMatch[3])
  return headerMs !== null && headerMs > 0 ? headerMs : null
}

/** Probe actual MP3 duration using the bundled ffmpeg binary (`-c copy -f null -`). */
export async function probeMp3DurationMs(
  mp3Path: string,
  options?: {
    resolveFfmpeg?: () => Promise<string>
    runFfmpegText?: RunFfmpegTextFn
  }
): Promise<number | null> {
  try {
    const resolveFfmpeg = options?.resolveFfmpeg ?? (() => resolveFfmpegBinary())
    const runText =
      options?.runFfmpegText ??
      ((ffmpeg, args) => runFfmpegStderr(ffmpeg, args, 'Could not probe audio duration.'))
    const ffmpeg = await resolveFfmpeg()
    const stderr = await runText(ffmpeg, probeMp3DurationArgs(mp3Path))
    return parseFfmpegDurationMs(stderr)
  } catch {
    return null
  }
}

/** Estimate MP3 duration from byte size at the configured CBR bitrate (default 96 kbps). */
export function estimateMp3DurationMs(bytes: number, bitrateKbps = 96): number {
  if (!Number.isFinite(bytes) || bytes <= 0 || bitrateKbps <= 0) return 0
  return Math.max(1000, Math.round((bytes * 8) / bitrateKbps))
}

/**
 * Atomically finalize sorted MP3 segments into `outputPath` (`audio.mp3.tmp` -> `audio.mp3`).
 * - Single segment: direct atomic copy + rename without invoking ffmpeg concat.
 * - Multiple segments: fast zero-reencode stream-copy concat (`-f concat -safe 0 -c copy`).
 * Leaves `segmentsDir` untouched so callers delete it only after `meta.json` is committed.
 */
export async function finalizeSegmentsToMp3(
  options: FinalizeSegmentsOptions
): Promise<FinalizeSegmentsResult> {
  const segments = await listNonEmptySegments(options.segmentsDir)
  if (segments.length === 0) {
    throw new Error('No recorded audio segments found.')
  }

  const tmpPath = join(dirname(options.outputPath), LIBRARY_AUDIO_TMP_FILE)
  const manifestPath = join(options.segmentsDir, CONCAT_MANIFEST_FILE)
  await rm(tmpPath, { force: true }).catch(() => undefined)

  try {
    if (segments.length === 1) {
      await copyFile(segments[0]!.path, tmpPath)
    } else {
      const resolveFfmpeg = options.resolveFfmpeg ?? (() => resolveFfmpegBinary())
      const run =
        options.runFfmpeg ?? ((ffmpeg, args) => runFfmpeg(ffmpeg, args, SEGMENT_CONCAT_FAILURE))
      const ffmpeg = await resolveFfmpeg()
      await writeFile(
        manifestPath,
        formatConcatManifest(segments.map((segment) => segment.path)),
        'utf8'
      )
      await run(ffmpeg, concatMp3Args(manifestPath, tmpPath))
    }

    const staged = await stat(tmpPath).catch(() => null)
    if (!staged?.isFile() || staged.size === 0) {
      throw new Error(SEGMENT_CONCAT_FAILURE)
    }
    await rename(tmpPath, options.outputPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error instanceof Error ? error : new Error(SEGMENT_CONCAT_FAILURE)
  } finally {
    await rm(manifestPath, { force: true }).catch(() => undefined)
  }

  const finalInfo = await stat(options.outputPath)
  const probe =
    options.probeDurationMs ??
    ((path: string) => probeMp3DurationMs(path, { resolveFfmpeg: options.resolveFfmpeg }))
  const durationMs = await probe(options.outputPath)
  return {
    outputPath: options.outputPath,
    bytes: finalInfo.size,
    segmentCount: segments.length,
    durationMs
  }
}

function hmsToMs(hoursRaw?: string, minsRaw?: string, secsRaw?: string): number | null {
  if (!hoursRaw || !minsRaw || !secsRaw) return null
  const hours = Number(hoursRaw)
  const mins = Number(minsRaw)
  const secs = Number(secsRaw)
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs)) return null
  return Math.round((hours * 3600 + mins * 60 + secs) * 1000)
}
