import type { TranscriptSegment, TranscriptWord } from '../transcript/parse'

const OVERLAP_MARGIN_SEC = 1.5
const WORD_TIME_PROXIMITY_SEC = 1.5

export function tokenizeText(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

export function normalizeWord(text: string): string {
  return tokenizeText(text).join('')
}

export function intervalOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number
): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart))
}

export function tokenSimilarity(
  left: string[],
  right: string[]
): { intersection: number; dice: number; coverage: number; similarity: number } {
  if (left.length === 0 || right.length === 0) {
    return { intersection: 0, dice: 0, coverage: 0, similarity: 0 }
  }
  const counts = new Map<string, number>()
  for (const token of left) {
    counts.set(token, (counts.get(token) ?? 0) + 1)
  }
  let intersection = 0
  for (const token of right) {
    const remaining = counts.get(token) ?? 0
    if (remaining > 0) {
      intersection += 1
      counts.set(token, remaining - 1)
    }
  }
  const dice = (2 * intersection) / (left.length + right.length)
  const coverage = intersection / Math.min(left.length, right.length)
  return { intersection, dice, coverage, similarity: Math.max(dice, coverage * 0.9) }
}

export function dedupeOverlapWords(
  committedWords: TranscriptWord[],
  currWords: TranscriptWord[],
  overlapStartSec: number,
  overlapEndSec: number
): TranscriptWord[] {
  if (currWords.length === 0) return []
  const hasOverlap = overlapEndSec > overlapStartSec
  let startIndex = 0

  if (hasOverlap && committedWords.length > 0) {
    const prevTailStart = findTailStartIndex(committedWords, overlapStartSec - OVERLAP_MARGIN_SEC)
    const prevTail = committedWords.slice(prevTailStart)
    if (prevTail.length > 0) {
      const prevMaxEnd = Math.max(...prevTail.map((word) => word.end))
      let prevCursor = 0
      let lastMatchedCurrIdx = -1

      for (let i = 0; i < currWords.length; i += 1) {
        const curr = currWords[i]!
        if (curr.start > overlapEndSec + OVERLAP_MARGIN_SEC) break
        const currNorm = normalizeWord(curr.text)
        if (!currNorm) continue

        const matchIdx = findMatchingWordIndex(prevTail, prevCursor, curr, currNorm)
        if (matchIdx >= 0) {
          lastMatchedCurrIdx = i
          prevCursor = matchIdx + 1
          const globalPrev = committedWords[prevTailStart + matchIdx]
          if (
            globalPrev &&
            prevTailStart + matchIdx === committedWords.length - 1 &&
            currNorm.length > normalizeWord(globalPrev.text).length
          ) {
            globalPrev.text = curr.text
            globalPrev.end = Math.max(globalPrev.end, curr.end)
          }
        }
      }

      if (lastMatchedCurrIdx >= 0) {
        startIndex = lastMatchedCurrIdx + 1
      } else {
        while (startIndex < currWords.length) {
          const word = currWords[startIndex]!
          const mid = (word.start + word.end) / 2
          if (word.start < overlapEndSec && mid <= prevMaxEnd + 0.1) {
            startIndex += 1
          } else {
            break
          }
        }
      }
    }
  }

  let floorStart = committedWords.length > 0 ? committedWords[committedWords.length - 1]!.start : 0
  const kept: TranscriptWord[] = []
  for (let i = startIndex; i < currWords.length; i += 1) {
    const word = currWords[i]!
    const start = Math.max(word.start, floorStart)
    const end = Math.max(start, word.end)
    floorStart = start
    kept.push({ ...word, start, end })
  }
  return kept
}

export function dedupeOverlapSegments(
  committedSegments: TranscriptSegment[],
  currSegments: TranscriptSegment[],
  overlapStartSec: number,
  overlapEndSec: number
): TranscriptSegment[] {
  if (currSegments.length === 0) return []
  const hasOverlap = overlapEndSec > overlapStartSec
  const prevTail = hasOverlap
    ? committedSegments.filter((segment) => segment.end >= overlapStartSec - OVERLAP_MARGIN_SEC)
    : []
  const prevMaxEnd = prevTail.length > 0 ? Math.max(...prevTail.map((segment) => segment.end)) : 0
  let floorStart =
    committedSegments.length > 0 ? committedSegments[committedSegments.length - 1]!.start : 0

  const kept: TranscriptSegment[] = []
  for (const segment of currSegments) {
    let next: TranscriptSegment | null = segment
    if (hasOverlap && prevTail.length > 0 && segment.start <= overlapEndSec + OVERLAP_MARGIN_SEC) {
      next = reconcileOverlapSegment(segment, prevTail, prevMaxEnd)
    }
    if (!next) continue
    const start = Math.max(next.start, floorStart)
    const end = Math.max(start, next.end)
    floorStart = start
    kept.push({ ...next, start, end })
  }
  return kept
}

/** Deduplicate overlapping boundary phrases for text-only (non-timestamped) STT responses. */
export function dedupeOverlapText(previousText: string, nextText: string): string {
  const trimmedNext = nextText.trim()
  if (!trimmedNext) return ''
  const prevTokens = tokenizeText(previousText).slice(-40)
  const nextSpans = wordSpans(trimmedNext)
  if (prevTokens.length === 0 || nextSpans.length === 0) return trimmedNext
  const nextTokens = nextSpans.map((span) => span.norm)
  const overlapLen = longestSuffixPrefix(prevTokens, nextTokens, 2)
  if (overlapLen === 0) return trimmedNext
  const cut = nextSpans[overlapLen - 1]!.end
  return trimmedNext
    .slice(cut)
    .replace(/^[\s,.;:!?-]+/, '')
    .trim()
}

function reconcileOverlapSegment(
  curr: TranscriptSegment,
  prevTail: TranscriptSegment[],
  prevMaxEnd: number
): TranscriptSegment | null {
  const currSpans = wordSpans(curr.text)
  const currTokens = currSpans.map((span) => span.norm)
  if (currTokens.length === 0) return null

  for (const prev of prevTail) {
    const timeOverlap = intervalOverlap(prev.start, prev.end, curr.start, curr.end)
    const near = Math.abs(curr.start - prev.start) <= 3 || Math.abs(curr.end - prev.end) <= 3
    if (timeOverlap <= 0 && !near) continue
    const prevTokens = tokenizeText(prev.text)
    const { dice, coverage } = tokenSimilarity(prevTokens, currTokens)
    const staysWithinPrev = curr.end <= prev.end + 1.5 && currTokens.length <= prevTokens.length + 2
    if (staysWithinPrev && (dice >= 0.7 || coverage >= 0.85)) {
      return null
    }
  }

  const prevCombinedTokens = prevTail.flatMap((segment) => tokenizeText(segment.text))
  const minPrefixTokens = curr.start < prevMaxEnd ? 1 : 2
  const overlapLen = longestSuffixPrefix(prevCombinedTokens, currTokens, minPrefixTokens)
  if (overlapLen > 0) {
    if (overlapLen >= currSpans.length) return null
    const cut = currSpans[overlapLen - 1]!.end
    const remainder = curr.text
      .slice(cut)
      .replace(/^[\s,.;:!?-]+/, '')
      .trim()
    if (!remainder) return null
    const start = Math.max(curr.start, prevMaxEnd)
    return { ...curr, start, end: Math.max(start, curr.end), text: remainder }
  }

  if (curr.end <= prevMaxEnd + 0.25) {
    const duration = Math.max(0.001, curr.end - curr.start)
    let covered = 0
    for (const prev of prevTail) {
      covered += intervalOverlap(prev.start, prev.end, curr.start, curr.end)
    }
    if (covered / duration >= 0.6) return null
  }

  return curr
}

function findTailStartIndex(words: TranscriptWord[], minEndSec: number): number {
  let idx = words.length
  while (idx > 0 && words[idx - 1]!.end >= minEndSec) {
    idx -= 1
  }
  return idx
}

function findMatchingWordIndex(
  prevTail: TranscriptWord[],
  fromIndex: number,
  curr: TranscriptWord,
  currNorm: string
): number {
  for (let j = fromIndex; j < prevTail.length; j += 1) {
    const prev = prevTail[j]!
    const timeDist = Math.min(Math.abs(curr.start - prev.start), Math.abs(curr.end - prev.end))
    const overlaps = intervalOverlap(prev.start, prev.end, curr.start, curr.end) > 0
    if (timeDist > WORD_TIME_PROXIMITY_SEC && !overlaps) continue
    const prevNorm = normalizeWord(prev.text)
    if (!prevNorm) continue
    if (prevNorm === currNorm) return j
    if (
      j === prevTail.length - 1 &&
      timeDist <= 0.6 &&
      prevNorm.length >= 2 &&
      (currNorm.startsWith(prevNorm) || prevNorm.startsWith(currNorm))
    ) {
      return j
    }
  }
  return -1
}

function longestSuffixPrefix(prevTokens: string[], nextTokens: string[], minLen: number): number {
  const maxCheck = Math.min(prevTokens.length, nextTokens.length)
  for (let len = maxCheck; len >= minLen; len -= 1) {
    let matches = true
    for (let k = 0; k < len; k += 1) {
      if (prevTokens[prevTokens.length - len + k] !== nextTokens[k]) {
        matches = false
        break
      }
    }
    if (matches) return len
  }
  return 0
}

function wordSpans(text: string): Array<{ norm: string; start: number; end: number }> {
  const spans: Array<{ norm: string; start: number; end: number }> = []
  const re = /[\p{L}\p{N}]+/gu
  for (;;) {
    const match = re.exec(text)
    if (!match) break
    spans.push({
      norm: match[0].toLowerCase(),
      start: match.index,
      end: match.index + match[0].length
    })
  }
  return spans
}
