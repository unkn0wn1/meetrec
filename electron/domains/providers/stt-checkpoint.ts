import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AudioChannels } from '../../capture/types'
import type { SttPiece, SttTimedText } from './stt-stitch'

export const STT_CHECKPOINT_VERSION = 2

export type SttCheckpointTrack = 'local' | 'remote' | 'single'

export interface SttCheckpointTrackLayout {
  track: SttCheckpointTrack
  silent: boolean
  chunkCount: number
}

export interface SttCheckpointFingerprint {
  audioSize: number
  audioMtimeMs: number
  provider: string
  model: string
  chunkMaxSeconds: number
  overlapSeconds: number
  totalChunks: number
  audioChannels?: AudioChannels | null
  tracks?: SttCheckpointTrackLayout[]
}

export interface SttCheckpointEntry {
  track: SttCheckpointTrack
  trackIndex: number
  index: number
  offsetMs: number
  overlapMs: number
  piece: SttPiece
}

export interface SttCheckpoint {
  version: number
  fingerprint: SttCheckpointFingerprint
  completed: SttCheckpointEntry[]
}

export function sttCheckpointKey(track: SttCheckpointTrack, trackIndex: number): string {
  return `${track}:${trackIndex}`
}

export function fingerprintsMatch(
  left: SttCheckpointFingerprint,
  right: SttCheckpointFingerprint
): boolean {
  if (
    left.audioSize !== right.audioSize ||
    left.audioMtimeMs !== right.audioMtimeMs ||
    left.provider !== right.provider ||
    left.model !== right.model ||
    left.chunkMaxSeconds !== right.chunkMaxSeconds ||
    left.overlapSeconds !== right.overlapSeconds ||
    left.totalChunks !== right.totalChunks ||
    (left.audioChannels ?? null) !== (right.audioChannels ?? null)
  ) {
    return false
  }
  return trackLayoutsMatch(left.tracks, right.tracks)
}

export async function loadSttCheckpoint(
  checkpointPath: string,
  expected: SttCheckpointFingerprint
): Promise<Map<string, SttCheckpointEntry>> {
  let raw: string
  try {
    raw = await readFile(checkpointPath, 'utf8')
  } catch {
    return new Map()
  }
  const parsed = parseCheckpoint(raw)
  if (!parsed || !fingerprintsMatch(parsed.fingerprint, expected)) {
    return new Map()
  }
  const trackBounds = expected.tracks
    ? new Map(expected.tracks.map((item) => [item.track, item]))
    : null
  const entries = new Map<string, SttCheckpointEntry>()
  for (const entry of parsed.completed) {
    if (entry.index < 0 || entry.index >= expected.totalChunks) continue
    if (entry.trackIndex < 0) continue
    if (trackBounds) {
      const layout = trackBounds.get(entry.track)
      if (!layout || layout.silent || entry.trackIndex >= layout.chunkCount) continue
    }
    entries.set(sttCheckpointKey(entry.track, entry.trackIndex), entry)
  }
  return entries
}

export async function saveSttCheckpoint(
  checkpointPath: string,
  fingerprint: SttCheckpointFingerprint,
  completed: ReadonlyMap<string, SttCheckpointEntry>
): Promise<void> {
  const ordered = Array.from(completed.values()).sort(
    (a, b) => a.index - b.index || a.track.localeCompare(b.track) || a.trackIndex - b.trackIndex
  )
  const payload: SttCheckpoint = {
    version: STT_CHECKPOINT_VERSION,
    fingerprint,
    completed: ordered
  }
  await mkdir(dirname(checkpointPath), { recursive: true })
  const tmpPath = `${checkpointPath}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(tmpPath, checkpointPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function removeSttCheckpoint(checkpointPath: string): Promise<void> {
  await rm(checkpointPath, { force: true }).catch(() => undefined)
}

function trackLayoutsMatch(
  left: SttCheckpointTrackLayout[] | undefined,
  right: SttCheckpointTrackLayout[] | undefined
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const itemA = a[i]
    const itemB = b[i]
    if (!itemA || !itemB) return false
    if (
      itemA.track !== itemB.track ||
      itemA.silent !== itemB.silent ||
      itemA.chunkCount !== itemB.chunkCount
    ) {
      return false
    }
  }
  return true
}

function parseCheckpoint(raw: string): SttCheckpoint | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.version !== STT_CHECKPOINT_VERSION) return null
  const fingerprint = parseFingerprint(record.fingerprint)
  if (!fingerprint || !Array.isArray(record.completed)) return null
  const completed: SttCheckpointEntry[] = []
  for (const item of record.completed) {
    const entry = parseEntry(item)
    if (entry) completed.push(entry)
  }
  return { version: STT_CHECKPOINT_VERSION, fingerprint, completed }
}

function parseFingerprint(value: unknown): SttCheckpointFingerprint | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (
    !isFiniteNumber(record.audioSize) ||
    !isFiniteNumber(record.audioMtimeMs) ||
    typeof record.provider !== 'string' ||
    typeof record.model !== 'string' ||
    !isFiniteNumber(record.chunkMaxSeconds) ||
    !isFiniteNumber(record.overlapSeconds) ||
    !isFiniteNumber(record.totalChunks)
  ) {
    return null
  }
  const audioChannels = parseAudioChannels(record.audioChannels)
  if (record.audioChannels !== undefined && record.audioChannels !== null && !audioChannels) {
    return null
  }
  const tracks = parseTrackLayouts(record.tracks)
  if (record.tracks !== undefined && tracks === null) return null
  return {
    audioSize: record.audioSize,
    audioMtimeMs: record.audioMtimeMs,
    provider: record.provider,
    model: record.model,
    chunkMaxSeconds: record.chunkMaxSeconds,
    overlapSeconds: record.overlapSeconds,
    totalChunks: record.totalChunks,
    ...(audioChannels ? { audioChannels } : {}),
    ...(tracks ? { tracks } : {})
  }
}

function parseTrackLayouts(value: unknown): SttCheckpointTrackLayout[] | null {
  if (value === undefined) return null
  if (!Array.isArray(value)) return null
  const layouts: SttCheckpointTrackLayout[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return null
    const record = item as Record<string, unknown>
    if (
      !isTrack(record.track) ||
      typeof record.silent !== 'boolean' ||
      typeof record.chunkCount !== 'number' ||
      !Number.isInteger(record.chunkCount) ||
      record.chunkCount < 0
    ) {
      return null
    }
    layouts.push({ track: record.track, silent: record.silent, chunkCount: record.chunkCount })
  }
  return layouts
}

function parseEntry(value: unknown): SttCheckpointEntry | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (
    !isTrack(record.track) ||
    typeof record.trackIndex !== 'number' ||
    !Number.isInteger(record.trackIndex) ||
    typeof record.index !== 'number' ||
    !Number.isInteger(record.index) ||
    !isFiniteNumber(record.offsetMs) ||
    !isFiniteNumber(record.overlapMs)
  ) {
    return null
  }
  const piece = parsePiece(record.piece)
  if (!piece) return null
  return {
    track: record.track,
    trackIndex: record.trackIndex,
    index: record.index,
    offsetMs: record.offsetMs,
    overlapMs: record.overlapMs,
    piece
  }
}

function parsePiece(value: unknown): SttPiece | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.text !== 'string') return null
  if (record.language !== null && typeof record.language !== 'string') return null
  if (!Array.isArray(record.segments) || !Array.isArray(record.words)) return null
  return {
    text: record.text,
    language: record.language,
    segments: record.segments.flatMap(parseTimedText),
    words: record.words.flatMap(parseTimedText)
  }
}

function parseTimedText(value: unknown): SttTimedText[] {
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  if (
    typeof record.speakerKey !== 'string' ||
    !isFiniteNumber(record.start) ||
    !isFiniteNumber(record.end) ||
    typeof record.text !== 'string'
  ) {
    return []
  }
  return [
    {
      speakerKey: record.speakerKey,
      start: record.start,
      end: record.end,
      text: record.text
    }
  ]
}

function parseAudioChannels(value: unknown): AudioChannels | null {
  if (value === 'dual-track' || value === 'mix' || value === 'mic-only') return value
  return null
}

function isTrack(value: unknown): value is SttCheckpointTrack {
  return value === 'local' || value === 'remote' || value === 'single'
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
