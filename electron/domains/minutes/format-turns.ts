import type { Speaker } from '../recording/meta'
import type { TranscriptDocument, TranscriptSegment } from '../transcript/parse'

export const DEFAULT_TURN_MERGE_GAP_MS = 2000

export interface AttributedTurn {
  speakerId: string
  speakerName: string
  startSec: number
  endSec: number
  text: string
}

export interface TranscriptSpeakerLabel {
  id: string
  label?: string
  name?: string
}

export type TranscriptLike = Pick<TranscriptDocument, 'text' | 'segments'> & {
  durationSec?: number | null
  speakers?: readonly TranscriptSpeakerLabel[]
}

export type SpeakerNameSource =
  | readonly Pick<Speaker, 'id' | 'label' | 'name'>[]
  | Readonly<Record<string, string>>
  | ReadonlyMap<string, string>
  | undefined

export interface FormatTurnsOptions {
  maxMergeGapMs?: number
}

export function formatTimestampHms(seconds: number): string {
  const clamped = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const hours = Math.floor(clamped / 3600)
  const minutes = Math.floor((clamped % 3600) / 60)
  const secs = clamped % 60
  return [hours, minutes, secs].map((part) => String(part).padStart(2, '0')).join(':')
}

export function formatTurnTimeRange(startSec: number, endSec: number): string {
  const safeStart = Number.isFinite(startSec) && startSec > 0 ? startSec : 0
  const safeEnd = Number.isFinite(endSec) && endSec >= safeStart ? endSec : safeStart
  return `[${formatTimestampHms(safeStart)}–${formatTimestampHms(safeEnd)}]`
}

export function formatAttributedTurn(turn: AttributedTurn): string {
  return `[${formatTimestampHms(turn.startSec)}] ${turn.speakerName}: ${turn.text}`
}

export function buildAttributedTurns(
  transcript: TranscriptLike,
  speakerNames?: SpeakerNameSource,
  options?: FormatTurnsOptions
): AttributedTurn[] {
  const maxMergeGapSec = Math.max(0, options?.maxMergeGapMs ?? DEFAULT_TURN_MERGE_GAP_MS) / 1000
  const lookup = buildSpeakerLookup(speakerNames, transcript.speakers)
  const fallbackNames = new Map<string, string>()
  const turns: AttributedTurn[] = []

  for (const segment of transcript.segments) {
    const text = normalizeSegmentText(segment.text)
    if (!text) continue
    const startSec = Number.isFinite(segment.start) && segment.start > 0 ? segment.start : 0
    const endSec = Number.isFinite(segment.end) && segment.end >= startSec ? segment.end : startSec
    const speakerName = resolveSpeakerName(segment, lookup, fallbackNames)
    const last = turns[turns.length - 1]
    if (
      last &&
      last.speakerId === segment.speakerId &&
      last.speakerName === speakerName &&
      startSec - last.endSec <= maxMergeGapSec
    ) {
      last.endSec = Math.max(last.endSec, endSec)
      last.text = `${last.text} ${text}`
      continue
    }
    turns.push({
      speakerId: segment.speakerId,
      speakerName,
      startSec,
      endSec,
      text
    })
  }

  return turns
}

export function formatAttributedTranscript(
  transcript: TranscriptLike,
  speakerNames?: SpeakerNameSource,
  options?: FormatTurnsOptions
): string {
  const turns = buildAttributedTurns(transcript, speakerNames, options)
  if (turns.length === 0) {
    return transcript.text.trim()
  }
  return turns.map(formatAttributedTurn).join('\n')
}

export function attributedSpeakerLines(
  transcript: TranscriptLike,
  speakerNames?: SpeakerNameSource
): string[] {
  const lookup = buildSpeakerLookup(speakerNames, transcript.speakers)
  const fallbackNames = new Map<string, string>()
  const seen = new Set<string>()
  const lines: string[] = []

  for (const segment of transcript.segments) {
    if (!segment.text.trim()) continue
    const name = resolveSpeakerName(segment, lookup, fallbackNames)
    if (seen.has(name)) continue
    seen.add(name)
    const rawLabel = segment.speakerLabel.trim()
    if (rawLabel && rawLabel !== name) {
      lines.push(`${name} (${rawLabel})`)
    } else {
      lines.push(name)
    }
  }

  return lines
}

function buildSpeakerLookup(
  speakerNames: SpeakerNameSource,
  transcriptSpeakers?: readonly TranscriptSpeakerLabel[]
): Map<string, string> {
  const lookup = new Map<string, string>()

  if (transcriptSpeakers) {
    for (const speaker of transcriptSpeakers) {
      const display = speaker.name?.trim() || speaker.label?.trim()
      if (display) {
        lookup.set(speaker.id, display)
      }
    }
  }

  if (!speakerNames) return lookup

  if (Array.isArray(speakerNames)) {
    for (const speaker of speakerNames) {
      const display = speaker.name.trim() || speaker.label.trim()
      if (display) {
        lookup.set(speaker.id, display)
        if (speaker.label.trim() && speaker.name.trim()) {
          lookup.set(speaker.label.trim(), speaker.name.trim())
        }
      }
    }
    return lookup
  }

  if (speakerNames instanceof Map) {
    for (const [key, value] of speakerNames.entries()) {
      const trimmed = value.trim()
      if (trimmed) lookup.set(key, trimmed)
    }
    return lookup
  }

  for (const [key, value] of Object.entries(speakerNames)) {
    const trimmed = value.trim()
    if (trimmed) lookup.set(key, trimmed)
  }

  return lookup
}

function resolveSpeakerName(
  segment: TranscriptSegment,
  lookup: ReadonlyMap<string, string>,
  fallbackNames: Map<string, string>
): string {
  const byId = lookup.get(segment.speakerId)
  if (byId) return byId
  const label = segment.speakerLabel.trim()
  if (label) {
    const byLabel = lookup.get(label)
    if (byLabel) return byLabel
    return label
  }
  const existingFallback = fallbackNames.get(segment.speakerId)
  if (existingFallback) return existingFallback
  const numbered = parseSpeakerNumber(segment.speakerId)
  const fallback = numbered !== null ? `Speaker ${numbered}` : `Speaker ${fallbackNames.size + 1}`
  fallbackNames.set(segment.speakerId, fallback)
  return fallback
}

function parseSpeakerNumber(speakerId: string): number | null {
  const match = /(?:^|[-_\s])(\d+)$/.exec(speakerId.trim())
  if (!match) return null
  const num = Number(match[1])
  if (!Number.isInteger(num) || num < 0) return null
  return num === 0 ? 1 : num
}

function normalizeSegmentText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}
