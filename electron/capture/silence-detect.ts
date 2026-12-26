import { constants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CaptureLevelsEvent, CaptureSilenceEvent } from './types'

export const DEFAULT_SEGMENT_TIME_SEC = 10
export const LIVE_MP3_BITRATE = '96k'
export const SILENCE_DETECT_FILTER = 'silencedetect=n=-45dB:d=2'

const SILENCE_START_RE = /silence_start:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/
const SILENCE_END_RE =
  /silence_end:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:\s*\|\s*silence_duration:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))?/
const AMETADATA_TAG_RE = /\[ametadata@(mic|sys)\s+@/
const AMETADATA_RMS_RE = /lavfi\.astats\.Overall\.RMS_level=(-inf|-?\d+(?:\.\d+)?)/
const AMETADATA_TIME_RE = /pts_time:(\d+(?:\.\d+)?)/
const SEGMENT_FILE_RE = /^seg-\d+\.mp3$/
const MAX_STDERR_LINES = 40

/**
 * Parse one stderr line from ffmpeg's `silencedetect` filter.
 * Returns null for unrelated lines.
 */
export function parseSilenceDetectLine(line: string): CaptureSilenceEvent | null {
  if (!line.includes('silencedetect')) return null
  const endMatch = SILENCE_END_RE.exec(line)
  if (endMatch) {
    const atSec = Number(endMatch[1])
    if (!Number.isFinite(atSec)) return null
    const rawDuration = endMatch[2]
    const parsedDuration = rawDuration !== undefined ? Number(rawDuration) : Number.NaN
    return {
      type: 'silence-end',
      atSec: Math.max(0, atSec),
      durationSec: Number.isFinite(parsedDuration) ? Math.max(0, parsedDuration) : null
    }
  }
  const startMatch = SILENCE_START_RE.exec(line)
  if (startMatch) {
    const atSec = Number(startMatch[1])
    if (!Number.isFinite(atSec)) return null
    return {
      type: 'silence-start',
      atSec: Math.max(0, atSec),
      durationSec: null
    }
  }
  return null
}

/**
 * Parse an `[ametadata@mic ...]` or `[ametadata@sys ...]` line from ffmpeg's `astats` filter.
 * Converts dBFS RMS (`-inf` or negative dB) into normalized linear amplitude in `[0, 1]`.
 */
export function parseAstatsMetadataLine(
  line: string
):
  | { channel: 'mic' | 'sys'; kind: 'rms'; rms: number }
  | { channel: 'mic' | 'sys'; kind: 'time'; sec: number }
  | null {
  const tag = AMETADATA_TAG_RE.exec(line)
  if (!tag) return null
  const channel = tag[1] as 'mic' | 'sys'
  const rmsMatch = AMETADATA_RMS_RE.exec(line)
  if (rmsMatch) {
    const raw = rmsMatch[1]
    if (raw === '-inf') return { channel, kind: 'rms', rms: 0 }
    const db = Number(raw)
    if (!Number.isFinite(db)) return null
    const linear = Math.min(1, Math.max(0, 10 ** (db / 20)))
    return { channel, kind: 'rms', rms: linear }
  }
  const timeMatch = AMETADATA_TIME_RE.exec(line)
  if (timeMatch) {
    const sec = Number(timeMatch[1])
    if (!Number.isFinite(sec)) return null
    return { channel, kind: 'time', sec: Math.max(0, sec) }
  }
  return null
}

export interface StderrMonitor {
  push(chunk: Buffer | string): void
  readTail(): string
}

/**
 * Consume ffmpeg stderr chunks, emit live silencedetect + astats level callbacks,
 * and retain a bounded tail of diagnostic lines for startup or crash reporting.
 */
export function createStderrMonitor(
  onSilenceEvent?: (event: CaptureSilenceEvent) => void,
  onLevels?: (event: CaptureLevelsEvent) => void
): StderrMonitor {
  const lines: string[] = []
  let remainder = ''
  let micRms = 0
  let sysRms = 0
  let writtenSec = 0

  const handleLine = (raw: string): void => {
    const trimmed = raw.trim()
    if (!trimmed) return
    const silence = parseSilenceDetectLine(trimmed)
    if (silence) {
      onSilenceEvent?.(silence)
      return
    }
    const astats = parseAstatsMetadataLine(trimmed)
    if (astats) {
      if (astats.kind === 'time') {
        writtenSec = Math.max(writtenSec, astats.sec)
      } else {
        if (astats.channel === 'mic') micRms = astats.rms
        else sysRms = astats.rms
        onLevels?.({
          micRms,
          sysRms,
          micPeak: micRms,
          sysPeak: sysRms,
          writtenSec
        })
      }
      return
    }
    if (AMETADATA_TAG_RE.test(trimmed)) return
    lines.push(trimmed)
    if (lines.length > MAX_STDERR_LINES) lines.shift()
  }

  return {
    push(chunk: Buffer | string): void {
      const text = remainder + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
      const parts = text.split(/\r?\n|\r/)
      remainder = parts.pop() ?? ''
      for (const part of parts) {
        handleLine(part)
      }
    },
    readTail(): string {
      const tail = [...lines]
      const pending = remainder.trim()
      if (pending && !parseSilenceDetectLine(pending) && !AMETADATA_TAG_RE.test(pending)) {
        tail.push(pending)
      }
      return tail.join('\n')
    }
  }
}

/** Shared ffmpeg banner flags: emit silencedetect info lines without noisy progress stats. */
export function captureBannerArgs(): string[] {
  return ['-hide_banner', '-nostats', '-loglevel', 'info']
}

/** Shared ffmpeg output args for rolling self-framing 96 kbps MP3 segments. */
export function segmentOutputArgs(
  outPath: string,
  channels: 1 | 2,
  sampleRate: number,
  segmentTimeSec = DEFAULT_SEGMENT_TIME_SEC
): string[] {
  return [
    '-c:a',
    'libmp3lame',
    '-b:a',
    LIVE_MP3_BITRATE,
    '-ac',
    String(channels),
    '-ar',
    String(sampleRate),
    '-f',
    'segment',
    '-segment_time',
    String(segmentTimeSec),
    '-reset_timestamps',
    '1',
    '-segment_format',
    'mp3',
    outPath
  ]
}

/**
 * Check that capture produced at least one non-empty output file.
 * Supports both segment patterns (`.../segments/seg-%05d.mp3`) and concrete files.
 */
export async function hasNonEmptyCaptureOutput(outPath: string): Promise<boolean> {
  if (outPath.includes('%')) {
    const dir = dirname(outPath)
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      return false
    }
    for (const name of names) {
      if (!SEGMENT_FILE_RE.test(name)) continue
      const info = await stat(join(dir, name)).catch(() => null)
      if (info?.isFile() && info.size > 0) return true
    }
    return false
  }
  try {
    await access(outPath, constants.R_OK)
    const info = await stat(outPath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}
