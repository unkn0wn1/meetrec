import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isSafeRecordingId } from '../../capture/paths'
import { recordingLayout } from '../recording/layout'
import { displayTitle, parseMeta, type RecordingMeta, type Speaker } from '../recording/meta'
import { parseTranscript, type TranscriptDocument } from '../transcript/parse'

export interface SearchTurnDoc {
  speaker: string
  startMs: number
  text: string
}

export interface SearchIndexDocument {
  recordingId: string
  title: string
  createdAt: string
  speakers: string[]
  summary: string
  turns: SearchTurnDoc[]
  fingerprint: string
}

export async function loadRecordingSearchDocument(
  recordingsDir: string,
  id: string
): Promise<SearchIndexDocument | null> {
  if (!isSafeRecordingId(id)) return null
  const layout = recordingLayout(recordingsDir, id)
  const metaRaw = await readOptionalText(layout.metaPath)
  if (!metaRaw) return null
  const meta = parseMeta(metaRaw)
  if (!meta) return null

  const [transcriptRaw, summaryRaw, transcriptStat, summaryStat] = await Promise.all([
    readOptionalText(layout.transcriptPath),
    readOptionalText(layout.summaryPath),
    safeStat(layout.transcriptPath),
    safeStat(layout.summaryPath)
  ])

  const transcript = transcriptRaw ? parseTranscript(transcriptRaw) : null
  const summary = summaryRaw?.trim() ?? ''
  const title = resolveSearchTitle(meta)
  const speakers = collectSpeakerNames(meta)
  const turns = buildTurns(meta.speakers, speakers, transcript)
  const fingerprint = computeFingerprint({
    title,
    createdAt: meta.startedAt,
    speakers,
    transcriptMtimeMs: transcriptStat?.mtimeMs ?? null,
    transcriptSize: transcriptStat?.size ?? null,
    summaryMtimeMs: summaryStat?.mtimeMs ?? null,
    summarySize: summaryStat?.size ?? null
  })

  return {
    recordingId: meta.id,
    title,
    createdAt: meta.startedAt,
    speakers,
    summary,
    turns,
    fingerprint
  }
}

export function resolveSearchTitle(meta: RecordingMeta): string {
  const explicit = meta.title?.trim()
  if (explicit) return explicit
  const topic = meta.topic?.trim()
  if (topic) return topic
  return displayTitle(meta)
}

function collectSpeakerNames(meta: RecordingMeta): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  const add = (value: string | null | undefined): void => {
    const trimmed = value?.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(trimmed)
  }
  for (const speaker of meta.speakers) {
    if (speaker.name.trim()) add(speaker.name)
    else add(speaker.label)
  }
  if (meta.calendar) {
    for (const attendee of meta.calendar.attendees) {
      add(attendee.name)
    }
  }
  return names
}

function buildTurns(
  speakers: Speaker[],
  allNames: string[],
  transcript: TranscriptDocument | null
): SearchTurnDoc[] {
  if (!transcript) return []
  const nameById = new Map<string, string>()
  for (const speaker of speakers) {
    const chosen = speaker.name.trim() || speaker.label.trim()
    if (chosen) nameById.set(speaker.id, chosen)
  }
  const turns: SearchTurnDoc[] = []
  for (const segment of transcript.segments) {
    const text = segment.text.trim()
    if (!text) continue
    const startMs = Number.isFinite(segment.start)
      ? Math.max(0, Math.round(segment.start * 1000))
      : 0
    const speaker = nameById.get(segment.speakerId) || segment.speakerLabel.trim() || ''
    turns.push({ speaker, startMs, text })
  }
  if (turns.length === 0) {
    const plain = transcript.text.trim()
    if (plain) {
      turns.push({ speaker: allNames.join(', '), startMs: 0, text: plain })
    }
  }
  return turns
}

function computeFingerprint(input: {
  title: string
  createdAt: string
  speakers: string[]
  transcriptMtimeMs: number | null
  transcriptSize: number | null
  summaryMtimeMs: number | null
  summarySize: number | null
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 24)
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function safeStat(path: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return null
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return null
  }
}
