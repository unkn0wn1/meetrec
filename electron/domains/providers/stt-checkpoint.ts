import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { SttPiece, SttTimedText } from './stt-stitch'

export const STT_CHECKPOINT_VERSION = 1

export interface SttCheckpointFingerprint {
  audioSize: number
  audioMtimeMs: number
  provider: string
  model: string
  chunkMaxSeconds: number
  overlapSeconds: number
  totalChunks: number
}

export interface SttCheckpointEntry {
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

export function fingerprintsMatch(
  left: SttCheckpointFingerprint,
  right: SttCheckpointFingerprint
): boolean {
  return (
    left.audioSize === right.audioSize &&
    left.audioMtimeMs === right.audioMtimeMs &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.chunkMaxSeconds === right.chunkMaxSeconds &&
    left.overlapSeconds === right.overlapSeconds &&
    left.totalChunks === right.totalChunks
  )
}

export async function loadSttCheckpoint(
  checkpointPath: string,
  expected: SttCheckpointFingerprint
): Promise<Map<number, SttCheckpointEntry>> {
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
  const entries = new Map<number, SttCheckpointEntry>()
  for (const entry of parsed.completed) {
    if (entry.index < 0 || entry.index >= expected.totalChunks) continue
    entries.set(entry.index, entry)
  }
  return entries
}

export async function saveSttCheckpoint(
  checkpointPath: string,
  fingerprint: SttCheckpointFingerprint,
  completed: ReadonlyMap<number, SttCheckpointEntry>
): Promise<void> {
  const ordered = Array.from(completed.values()).sort((a, b) => a.index - b.index)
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
  return {
    audioSize: record.audioSize,
    audioMtimeMs: record.audioMtimeMs,
    provider: record.provider,
    model: record.model,
    chunkMaxSeconds: record.chunkMaxSeconds,
    overlapSeconds: record.overlapSeconds,
    totalChunks: record.totalChunks
  }
}

function parseEntry(value: unknown): SttCheckpointEntry | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (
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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
