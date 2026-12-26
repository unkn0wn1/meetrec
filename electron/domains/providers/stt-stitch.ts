import {
  segmentsFromWords,
  speakerId,
  speakerLabel,
  wordsFromUnknown,
  type TranscriptDocument,
  type TranscriptSegment,
  type TranscriptWord
} from '../transcript/parse'
import { dedupeOverlapSegments, dedupeOverlapText, dedupeOverlapWords } from './stt-dedupe'
import {
  matchChunkSpeakers,
  type RawTimedSpeakerItem,
  type TimedSpeakerItem
} from './stt-reconcile'

export type SttTrackChannel = 'local' | 'remote'

export interface SttTimedText {
  speakerKey: string
  start: number
  end: number
  text: string
}

export interface SttPiece {
  text: string
  language: string | null
  segments: SttTimedText[]
  words: SttTimedText[]
}

export interface SttPieceAt extends SttPiece {
  offsetSec: number
  /** Overlap with the preceding chunk in seconds (0 for the first chunk). */
  overlapSec?: number
  /** Phase 2 dual-track hook: fixed track channel (`'local'` = You, `'remote'` = Remote). */
  channel?: SttTrackChannel
  /** Optional explicit fixed speaker label for single-track/channel pieces (e.g. `'You'`). */
  fixedSpeakerLabel?: string
}

interface CanonicalSpeaker {
  index: number
  id: string
  label: string
  channel?: SttTrackChannel
  fixedKey?: string
}

interface TrackState {
  chunkCount: number
  prevTimelineEndSec: number
  words: TranscriptWord[]
  segments: TranscriptSegment[]
  prevWordItems: TimedSpeakerItem[]
  prevSegmentItems: TimedSpeakerItem[]
  texts: string[]
}

export function pieceFromDiarizedPayload(payload: unknown): SttPiece {
  const record = asRecord(payload)
  const raw = record.segments
  const segments: SttTimedText[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const segment = item as Record<string, unknown>
      const text = typeof segment.text === 'string' ? segment.text.trim() : ''
      if (!text) continue
      const start = typeof segment.start === 'number' ? segment.start : 0
      segments.push({
        speakerKey: typeof segment.speaker === 'string' ? segment.speaker : 'A',
        start,
        end: typeof segment.end === 'number' ? segment.end : start,
        text
      })
    }
  }
  return {
    text: typeof record.text === 'string' ? record.text : '',
    language: typeof record.language === 'string' ? record.language : null,
    segments,
    words: []
  }
}

export function pieceFromWordPayload(payload: unknown): SttPiece {
  const record = asRecord(payload)
  return {
    text: typeof record.text === 'string' ? record.text : '',
    language: typeof record.language === 'string' ? record.language : null,
    segments: [],
    words: wordsFromUnknown(record.words).map((word) => ({
      speakerKey: word.speaker === null ? '0' : String(word.speaker),
      start: word.start,
      end: word.end,
      text: word.text
    }))
  }
}

export function stitchSttPieces(
  pieces: SttPieceAt[],
  options: { model: string; createdAt: string; timelineEndSec: number }
): TranscriptDocument {
  const canonicals: CanonicalSpeaker[] = []
  let numberedSpeakerCount = 0
  const tracks = new Map<string, TrackState>()
  let language: string | null = null
  let hadAnyOverlap = false

  const getTrack = (key: string): TrackState => {
    let state = tracks.get(key)
    if (!state) {
      state = {
        chunkCount: 0,
        prevTimelineEndSec: 0,
        words: [],
        segments: [],
        prevWordItems: [],
        prevSegmentItems: [],
        texts: []
      }
      tracks.set(key, state)
    }
    return state
  }

  const allocateCanonical = (channel?: SttTrackChannel, fixedLabel?: string): CanonicalSpeaker => {
    const index = canonicals.length
    const isFixed = Boolean(fixedLabel)
    const displayIndex = isFixed ? -1 : numberedSpeakerCount
    if (!isFixed) numberedSpeakerCount += 1
    const entry: CanonicalSpeaker = {
      index,
      id: channel === 'local' && fixedLabel ? 'speaker-local' : speakerId(displayIndex),
      label: fixedLabel ?? speakerLabel(displayIndex),
      channel,
      fixedKey: fixedLabel ? `${channel ?? 'any'}\0${fixedLabel}` : undefined
    }
    canonicals.push(entry)
    return entry
  }

  const resolveFixedSpeaker = (piece: SttPieceAt): CanonicalSpeaker | null => {
    const fixedLabel = piece.fixedSpeakerLabel?.trim() || (piece.channel === 'local' ? 'You' : '')
    if (!fixedLabel) return null
    const fixedKey = `${piece.channel ?? 'any'}\0${fixedLabel}`
    return (
      canonicals.find((entry) => entry.fixedKey === fixedKey) ??
      allocateCanonical(piece.channel, fixedLabel)
    )
  }

  for (const piece of pieces) {
    if (!piece) continue
    if (language === null && piece.language !== null) language = piece.language

    const track = getTrack(piece.channel ?? 'mixed')
    const isFirstOnTrack = track.chunkCount === 0
    track.chunkCount += 1

    const declaredOverlapEnd =
      typeof piece.overlapSec === 'number' && piece.overlapSec > 0
        ? piece.offsetSec + piece.overlapSec
        : piece.offsetSec
    const overlapEndSec = isFirstOnTrack
      ? piece.offsetSec
      : Math.max(declaredOverlapEnd, track.prevTimelineEndSec)
    const hasOverlap = !isFirstOnTrack && overlapEndSec > piece.offsetSec
    if (hasOverlap) hadAnyOverlap = true

    const fixedSpeaker = resolveFixedSpeaker(piece)
    const candidateCanonicals = canonicals
      .filter(
        (entry) =>
          !entry.fixedKey && (piece.channel ? entry.channel === piece.channel : !entry.channel)
      )
      .map((entry) => entry.index)

    if (piece.words.length > 0) {
      const shifted = shiftRawItems(piece.words, piece.offsetSec)
      const speakerMap = fixedSpeaker
        ? fixedMap(shifted, fixedSpeaker.index)
        : matchChunkSpeakers({
            localKeys: uniqueSpeakerKeys(shifted),
            candidateCanonicals,
            prevItems: track.prevWordItems,
            currItems: shifted,
            overlapStartSec: piece.offsetSec,
            overlapEndSec,
            allocateNew: () => allocateCanonical(piece.channel).index
          })
      const mappedWords: TranscriptWord[] = shifted.map((item) => ({
        text: item.text,
        start: item.start,
        end: item.end,
        speaker: speakerMap.get(item.speakerKey) ?? 0
      }))
      const dedupedWords = dedupeOverlapWords(
        track.words,
        mappedWords,
        piece.offsetSec,
        overlapEndSec
      )
      track.words.push(...dedupedWords)
      track.prevWordItems = mappedWords.map((word) => ({
        speakerIndex: word.speaker ?? 0,
        start: word.start,
        end: word.end,
        text: word.text
      }))
      track.prevTimelineEndSec = maxEnd(track.prevTimelineEndSec, mappedWords)
      const pieceSegments = buildWordSegments(dedupedWords, canonicals)
      pushChunkText(track.texts, piece.text, pieceSegments, hasOverlap)
      continue
    }

    if (piece.segments.length > 0) {
      const shifted = shiftRawItems(piece.segments, piece.offsetSec)
      const speakerMap = fixedSpeaker
        ? fixedMap(shifted, fixedSpeaker.index)
        : matchChunkSpeakers({
            localKeys: uniqueSpeakerKeys(shifted),
            candidateCanonicals,
            prevItems: track.prevSegmentItems,
            currItems: shifted,
            overlapStartSec: piece.offsetSec,
            overlapEndSec,
            allocateNew: () => allocateCanonical(piece.channel).index
          })
      const mappedSegments: TranscriptSegment[] = shifted.map((item) => {
        const index = speakerMap.get(item.speakerKey) ?? 0
        const speaker = canonicals[index]
        return {
          speakerId: speaker?.id ?? speakerId(index),
          speakerLabel: speaker?.label ?? speakerLabel(index),
          start: item.start,
          end: item.end,
          text: item.text
        }
      })
      const dedupedSegments = dedupeOverlapSegments(
        track.segments,
        mappedSegments,
        piece.offsetSec,
        overlapEndSec
      )
      track.segments.push(...dedupedSegments)
      track.prevSegmentItems = shifted.map((item) => ({
        speakerIndex: speakerMap.get(item.speakerKey) ?? 0,
        start: item.start,
        end: item.end,
        text: item.text
      }))
      track.prevTimelineEndSec = maxEnd(track.prevTimelineEndSec, mappedSegments)
      pushChunkText(track.texts, piece.text, dedupedSegments, hasOverlap)
      continue
    }

    const trimmed = piece.text.trim()
    if (trimmed) {
      const previous = track.texts[track.texts.length - 1] ?? ''
      const next = hasOverlap && previous ? dedupeOverlapText(previous, trimmed) : trimmed
      if (next) track.texts.push(next)
    }
  }

  const multiTrack = tracks.size > 1
  const allWords = Array.from(tracks.values()).flatMap((track) => track.words)
  const allSegments = Array.from(tracks.values()).flatMap((track) =>
    track.words.length > 0 ? buildWordSegments(track.words, canonicals) : track.segments
  )
  if (multiTrack) {
    allWords.sort((a, b) => a.start - b.start || a.end - b.end)
    allSegments.sort((a, b) => a.start - b.start || a.end - b.end)
  }
  const allTexts = Array.from(tracks.values()).flatMap((track) => track.texts)
  const joinedSegments = allSegments
    .map((segment) => segment.text)
    .join(' ')
    .trim()
  const finalText =
    (hadAnyOverlap || multiTrack) && joinedSegments
      ? joinedSegments
      : allTexts.join(' ').trim() || joinedSegments

  return {
    text: finalText,
    language,
    durationSec: options.timelineEndSec,
    words: allWords,
    segments: allSegments,
    model: options.model,
    createdAt: options.createdAt
  }
}

function asRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
}

function shiftRawItems(items: SttTimedText[], offsetSec: number): RawTimedSpeakerItem[] {
  const shifted: RawTimedSpeakerItem[] = []
  for (const item of items) {
    if (item.text.trim() === '') continue
    const times = shiftTimes(item.start, item.end, offsetSec)
    if (!times) continue
    shifted.push({
      speakerKey: item.speakerKey,
      start: times.start,
      end: times.end,
      text: item.text.trim()
    })
  }
  return shifted
}

function shiftTimes(
  start: number,
  end: number,
  offsetSec: number
): { start: number; end: number } | null {
  if (!Number.isFinite(start)) return null
  const shiftedStart = start + offsetSec
  const shiftedEnd = end + offsetSec
  if (!Number.isFinite(shiftedEnd) || shiftedEnd < shiftedStart) {
    return { start: shiftedStart, end: shiftedStart }
  }
  return { start: shiftedStart, end: shiftedEnd }
}

function uniqueSpeakerKeys(items: RawTimedSpeakerItem[]): string[] {
  const seen = new Set<string>()
  const keys: string[] = []
  for (const item of items) {
    if (seen.has(item.speakerKey)) continue
    seen.add(item.speakerKey)
    keys.push(item.speakerKey)
  }
  return keys
}

function fixedMap(items: RawTimedSpeakerItem[], canonicalIndex: number): Map<string, number> {
  const map = new Map<string, number>()
  for (const item of items) map.set(item.speakerKey, canonicalIndex)
  return map
}

function buildWordSegments(
  words: TranscriptWord[],
  canonicals: CanonicalSpeaker[]
): TranscriptSegment[] {
  const base = segmentsFromWords(words)
  if (!canonicals.some((entry) => entry.fixedKey)) return base
  return base.map((segment) => {
    const match = canonicals.find((entry) => speakerId(entry.index) === segment.speakerId)
    if (!match) return segment
    return { ...segment, speakerId: match.id, speakerLabel: match.label }
  })
}

function maxEnd(current: number, items: Array<{ end: number }>): number {
  let max = current
  for (const item of items) {
    if (item.end > max) max = item.end
  }
  return max
}

function pushChunkText(
  texts: string[],
  payloadText: string,
  segments: TranscriptSegment[],
  hasOverlap: boolean
): void {
  const fromSegments = segments
    .map((segment) => segment.text)
    .join(' ')
    .trim()
  const direct = payloadText.trim()
  const chosen = hasOverlap ? fromSegments || direct : direct || fromSegments
  if (chosen) texts.push(chosen)
}
