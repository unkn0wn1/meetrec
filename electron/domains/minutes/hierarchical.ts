import {
  attributedSpeakerLines,
  buildAttributedTurns,
  formatAttributedTranscript,
  formatAttributedTurn,
  formatTimestampHms,
  formatTurnTimeRange,
  type AttributedTurn,
  type SpeakerNameSource,
  type TranscriptLike
} from './format-turns'
import {
  completeJsonWithRetry,
  extractJsonObject,
  firstArray,
  firstNonEmptyString,
  minutesPrompt,
  minutesToMarkdown,
  parseDecision,
  parseMinutesJson,
  type CompleteChatFn,
  type MinutesDraft
} from './markdown'

export const SINGLE_SHOT_MAX_TOKENS = 14_000
export const SECTION_MAX_TOKENS = 10_000

const CHARS_PER_TOKEN = 3.5
const MIN_BODY_SPLIT_CHARS = 20
const SENTENCE_SPLIT_MIN_RATIO = 0.3

export interface TranscriptSection {
  index: number
  startSec: number
  endSec: number
  timeRange: string
  text: string
  estimatedTokens: number
}

export interface SectionActionItem {
  text: string
  owner: string | null
  speaker: string | null
}

export interface SectionSummary {
  timeRange: string
  sectionOverview: string
  keyPoints: string[]
  decisions: string[]
  actionItems: SectionActionItem[]
  openQuestions: string[]
}

export interface SummarizeTranscriptResult {
  draft: MinutesDraft
  markdown: string
  mode: 'single-shot' | 'map-reduce'
  sectionsCount: number
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

export function splitTurnsIntoSections(
  turns: readonly AttributedTurn[],
  maxSectionTokens = SECTION_MAX_TOKENS
): TranscriptSection[] {
  const budget = Math.max(1, maxSectionTokens)
  const expanded = turns.flatMap((turn) => splitOversizedTurn(turn, budget))
  if (expanded.length === 0) return []

  const sections: TranscriptSection[] = []
  let currentTurns: AttributedTurn[] = []
  let currentLines: string[] = []
  let currentChars = 0

  const flush = (): void => {
    if (currentTurns.length === 0) return
    const startSec = currentTurns[0]!.startSec
    const endSec = currentTurns.reduce((max, turn) => Math.max(max, turn.endSec), startSec)
    const text = currentLines.join('\n')
    sections.push({
      index: sections.length,
      startSec,
      endSec,
      timeRange: formatTurnTimeRange(startSec, endSec),
      text,
      estimatedTokens: estimateTokens(text)
    })
    currentTurns = []
    currentLines = []
    currentChars = 0
  }

  for (const turn of expanded) {
    const line = formatAttributedTurn(turn)
    const nextChars = currentLines.length === 0 ? line.length : currentChars + 1 + line.length
    if (currentTurns.length > 0 && Math.ceil(nextChars / CHARS_PER_TOKEN) > budget) {
      flush()
    }
    currentTurns.push(turn)
    currentLines.push(line)
    currentChars = currentLines.length === 1 ? line.length : currentChars + 1 + line.length
  }
  flush()

  return sections
}

export function splitRawTextIntoSections(
  text: string,
  maxSectionTokens = SECTION_MAX_TOKENS,
  durationSec?: number | null
): TranscriptSection[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const maxChars = Math.max(MIN_BODY_SPLIT_CHARS, Math.floor(maxSectionTokens * CHARS_PER_TOKEN))
  const pieces = splitTextOnBoundaries(trimmed, maxChars)
  const totalSec =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : 0
  return pieces.map((piece, index) => {
    const startSec = pieces.length > 0 ? Math.floor((totalSec * index) / pieces.length) : 0
    const endSec = pieces.length > 0 ? Math.floor((totalSec * (index + 1)) / pieces.length) : 0
    return {
      index,
      startSec,
      endSec,
      timeRange: formatTurnTimeRange(startSec, endSec),
      text: piece,
      estimatedTokens: estimateTokens(piece)
    }
  })
}

export function sectionMinutesPrompt(input: {
  sectionIndex: number
  totalSections: number
  timeRange: string
  speakerLines: string[]
  transcriptText: string
}): string {
  const speakers = input.speakerLines.length
    ? input.speakerLines.join('\n')
    : 'Speakers were not labeled.'
  return [
    `You are summarizing chronological section ${input.sectionIndex + 1} of ${input.totalSections} (${input.timeRange}) of a longer meeting transcript.`,
    'Reply with JSON only. No markdown fences.',
    'Shape: {"timeRange": string, "sectionOverview": string, "keyPoints": string[], "decisions": string[], "actionItems": [{"text": string, "owner": string | null, "speaker": string | null}], "openQuestions": string[]}',
    'Preserve every concrete decision, action item (with exact owner and speaker attribution), key point, and open question from this section.',
    'Use the exact speaker names shown on the transcript turns. Do not invent attendees or facts not in this section.',
    '',
    'Speakers:',
    speakers,
    '',
    `Transcript section ${input.timeRange}:`,
    input.transcriptText
  ].join('\n')
}

export function parseSectionSummaryJson(
  raw: string,
  fallbackTimeRange: string
): SectionSummary | null {
  const record = extractJsonObject(raw)
  if (!record) return null

  const timeRange = firstNonEmptyString(record.timeRange, record.time_range) || fallbackTimeRange
  const sectionOverview = firstNonEmptyString(
    record.sectionOverview,
    record.section_overview,
    record.overview,
    record.summary
  )
  const keyPoints = parseStringList(firstArray(record.keyPoints, record.key_points, record.points))
  const decisions = firstArray(record.decisions).flatMap(parseDecision)
  const actionItems = firstArray(record.actionItems, record.action_items, record.actions).flatMap(
    parseSectionAction
  )
  const openQuestions = parseStringList(
    firstArray(record.openQuestions, record.open_questions, record.questions)
  )

  if (
    !sectionOverview &&
    keyPoints.length === 0 &&
    decisions.length === 0 &&
    actionItems.length === 0 &&
    openQuestions.length === 0
  ) {
    return null
  }

  return {
    timeRange,
    sectionOverview,
    keyPoints,
    decisions,
    actionItems,
    openQuestions
  }
}

export function reduceMinutesPrompt(
  sections: readonly SectionSummary[],
  speakerLines: string[]
): string {
  const speakers = speakerLines.length ? speakerLines.join('\n') : 'Speakers were not labeled.'
  return [
    'You synthesize chronological section summaries of a long meeting into final meeting minutes.',
    'Reply with JSON only. No markdown fences.',
    'Shape: {"overview": string, "topic": string, "decisions": string[], "actions": [{"text": string, "owner": string | null}]}',
    'overview is 2-4 cohesive sentences covering the entire meeting. topic is a short title.',
    'Preserve every concrete decision and every action item (with accurate owner attribution) across all time ranges; deduplicate only true duplicates.',
    'Use only speaker names present in the section summaries. Do not invent attendees.',
    '',
    'Speakers:',
    speakers,
    '',
    'Chronological section summaries:',
    JSON.stringify(sections, null, 2)
  ].join('\n')
}

export async function summarizeTranscript(input: {
  transcript: TranscriptLike
  speakerNames?: SpeakerNameSource
  completeChat: CompleteChatFn
  onStage?: (stage: 'waiting', message?: string) => void
  singleShotMaxTokens?: number
  sectionMaxTokens?: number
}): Promise<SummarizeTranscriptResult> {
  const singleShotLimit = input.singleShotMaxTokens ?? SINGLE_SHOT_MAX_TOKENS
  const sectionLimit = input.sectionMaxTokens ?? SECTION_MAX_TOKENS
  const turns = buildAttributedTurns(input.transcript, input.speakerNames)
  const attributedText = formatAttributedTranscript(input.transcript, input.speakerNames)
  const speakerLines = attributedSpeakerLines(input.transcript, input.speakerNames)

  if (estimateTokens(attributedText) <= singleShotLimit) {
    input.onStage?.('waiting')
    const draft = await completeJsonWithRetry({
      completeChat: input.completeChat,
      userPrompt: minutesPrompt(attributedText, speakerLines),
      parse: parseMinutesJson,
      errorMessage: 'The summary model did not return minutes JSON.'
    })
    return {
      draft,
      markdown: minutesToMarkdown(draft),
      mode: 'single-shot',
      sectionsCount: 1
    }
  }

  const sections =
    turns.length > 0
      ? splitTurnsIntoSections(turns, sectionLimit)
      : splitRawTextIntoSections(attributedText, sectionLimit, input.transcript.durationSec)

  const sectionSummaries: SectionSummary[] = []
  for (const section of sections) {
    input.onStage?.('waiting', `Summarizing section ${section.index + 1} of ${sections.length}`)
    const summary = await completeJsonWithRetry({
      completeChat: input.completeChat,
      userPrompt: sectionMinutesPrompt({
        sectionIndex: section.index,
        totalSections: sections.length,
        timeRange: section.timeRange,
        speakerLines,
        transcriptText: section.text
      }),
      parse: (raw) => parseSectionSummaryJson(raw, section.timeRange),
      errorMessage: `The summary model did not return valid JSON for section ${section.index + 1}.`
    })
    sectionSummaries.push(summary)
  }

  input.onStage?.('waiting', 'Synthesizing final minutes')
  const draft = await completeJsonWithRetry({
    completeChat: input.completeChat,
    userPrompt: reduceMinutesPrompt(sectionSummaries, speakerLines),
    parse: parseMinutesJson,
    errorMessage: 'The summary model did not return minutes JSON.'
  })
  return {
    draft,
    markdown: minutesToMarkdown(draft),
    mode: 'map-reduce',
    sectionsCount: sections.length
  }
}

function splitOversizedTurn(turn: AttributedTurn, maxTokens: number): AttributedTurn[] {
  const formatted = formatAttributedTurn(turn)
  if (estimateTokens(formatted) <= maxTokens) return [turn]

  const prefix = `[${formatTimestampHms(turn.startSec)}] ${turn.speakerName}: `
  const maxChars = Math.max(1, Math.floor(maxTokens * CHARS_PER_TOKEN))
  const bodyBudget = Math.max(MIN_BODY_SPLIT_CHARS, maxChars - prefix.length)
  const pieces = splitTextOnBoundaries(turn.text, bodyBudget)
  return pieces.map((text) => ({
    speakerId: turn.speakerId,
    speakerName: turn.speakerName,
    startSec: turn.startSec,
    endSec: turn.endSec,
    text
  }))
}

function splitTextOnBoundaries(text: string, maxChars: number): string[] {
  const chunks: string[] = []
  let remaining = text.trim()

  while (remaining.length > maxChars) {
    const splitAt = findBoundaryIndex(remaining, maxChars)
    const head = remaining.slice(0, splitAt).trim()
    if (head) chunks.push(head)
    remaining = remaining.slice(splitAt).trim()
  }

  if (remaining) chunks.push(remaining)
  return chunks
}

function findBoundaryIndex(remaining: string, maxChars: number): number {
  const minSentenceIdx = Math.floor(maxChars * SENTENCE_SPLIT_MIN_RATIO)
  const searchWindow = remaining.slice(0, maxChars + 1)
  const sentenceMatches = [...searchWindow.matchAll(/[.!?](?=\s)/g)]
  for (let i = sentenceMatches.length - 1; i >= 0; i -= 1) {
    const idx = (sentenceMatches[i]?.index ?? -1) + 1
    if (idx <= maxChars && idx >= minSentenceIdx) return idx
  }

  if (/\s/.test(remaining[maxChars] ?? '')) {
    return maxChars
  }

  const window = remaining.slice(0, maxChars)
  const lastSpace = window.search(/\s+\S*$/)
  if (lastSpace > 0) return lastSpace

  return maxChars
}

function parseStringList(items: unknown[]): string[] {
  return items
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
}

function parseSectionAction(value: unknown): SectionActionItem[] {
  if (typeof value === 'string' && value.trim()) {
    return [{ text: value.trim(), owner: null, speaker: null }]
  }
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  const text = firstNonEmptyString(
    record.text,
    record.task,
    record.item,
    record.action,
    record.description
  )
  if (!text) return []
  const owner = firstNonEmptyString(record.owner, record.assignee) || null
  const speaker = firstNonEmptyString(record.speaker) || null
  return [{ text, owner, speaker }]
}
