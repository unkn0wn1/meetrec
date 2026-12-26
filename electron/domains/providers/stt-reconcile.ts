import { intervalOverlap, tokenSimilarity, tokenizeText } from './stt-dedupe'

export interface TimedSpeakerItem {
  speakerIndex: number
  start: number
  end: number
  text: string
}

export interface RawTimedSpeakerItem {
  speakerKey: string
  start: number
  end: number
  text: string
}

const MIN_MATCH_SCORE = 0.5
const OVERLAP_MARGIN_SEC = 1.5
const EXACT_MATCH_MAX_SPEAKERS = 8
const EXACT_MATCH_MAX_CANONICALS = 12

/**
 * Build a deterministic 1-to-1 mapping from chunk-local speaker keys to canonical speaker indices.
 * Uses overlap-window text/time alignment plus boundary continuation, then reuses unmatched prior
 * canonical speakers before allocating new canonical IDs.
 */
export function matchChunkSpeakers(input: {
  localKeys: string[]
  candidateCanonicals: number[]
  prevItems: TimedSpeakerItem[]
  currItems: RawTimedSpeakerItem[]
  overlapStartSec: number
  overlapEndSec: number
  allocateNew: () => number
}): Map<string, number> {
  const { localKeys, candidateCanonicals } = input
  const assignment = new Map<string, number>()
  if (localKeys.length === 0) return assignment

  if (candidateCanonicals.length > 0 && input.prevItems.length > 0 && input.currItems.length > 0) {
    const allowed = new Set(candidateCanonicals)
    const scores = scoreOverlapSpeakers(
      input.prevItems.filter((item) => allowed.has(item.speakerIndex)),
      input.currItems,
      input.overlapStartSec,
      input.overlapEndSec
    )
    const matched = solveBipartiteMatching(localKeys, candidateCanonicals, scores)
    for (const [localKey, canonicalIndex] of matched) {
      assignment.set(localKey, canonicalIndex)
    }
  }

  const usedCanonicals = new Set(assignment.values())
  const availableCanonicals = candidateCanonicals.filter((index) => !usedCanonicals.has(index))
  let reuseCursor = 0

  for (const localKey of localKeys) {
    if (assignment.has(localKey)) continue
    const reused = availableCanonicals[reuseCursor]
    if (reused !== undefined) {
      assignment.set(localKey, reused)
      reuseCursor += 1
    } else {
      assignment.set(localKey, input.allocateNew())
    }
  }

  return assignment
}

export function scoreOverlapSpeakers(
  prevItems: TimedSpeakerItem[],
  currItems: RawTimedSpeakerItem[],
  overlapStartSec: number,
  overlapEndSec: number
): Map<string, Map<number, number>> {
  const scores = new Map<string, Map<number, number>>()
  const addScore = (localKey: string, canonicalIndex: number, delta: number): void => {
    if (delta <= 0) return
    let row = scores.get(localKey)
    if (!row) {
      row = new Map<number, number>()
      scores.set(localKey, row)
    }
    row.set(canonicalIndex, (row.get(canonicalIndex) ?? 0) + delta)
  }

  if (overlapEndSec > overlapStartSec) {
    const minT = overlapStartSec - OVERLAP_MARGIN_SEC
    const maxT = overlapEndSec + OVERLAP_MARGIN_SEC
    const prevOverlap = prevItems.filter((item) => item.end >= minT && item.start <= maxT)
    const currOverlap = currItems.filter((item) => item.start <= maxT && item.end >= minT)

    for (const prev of prevOverlap) {
      const prevTokens = tokenizeText(prev.text)
      const prevCenter = (prev.start + prev.end) / 2
      for (const curr of currOverlap) {
        const currTokens = tokenizeText(curr.text)
        const timeOverlap = intervalOverlap(prev.start, prev.end, curr.start, curr.end)
        const centerDist = Math.abs(prevCenter - (curr.start + curr.end) / 2)
        const timeProximity = Math.max(0, 1 - centerDist / 3)
        const { intersection, similarity } = tokenSimilarity(prevTokens, currTokens)
        if (similarity > 0 && (timeOverlap > 0 || centerDist <= 2.5)) {
          const weight =
            Math.max(1, intersection) * similarity * (2 + timeProximity * 3) + timeOverlap * 2
          addScore(curr.speakerKey, prev.speakerIndex, weight)
        } else if (timeOverlap >= 0.3) {
          addScore(curr.speakerKey, prev.speakerIndex, timeOverlap * 0.75)
        }
      }
    }
  }

  const prevLast = prevItems[prevItems.length - 1]
  const currFirst = currItems[0]
  if (prevLast && currFirst) {
    const gap = currFirst.start - prevLast.end
    const incompleteSentence = !/[.!?]["')\]]*$/.test(prevLast.text.trim())
    if (gap >= -1 && gap <= 2 && (incompleteSentence || gap <= 0.5)) {
      addScore(currFirst.speakerKey, prevLast.speakerIndex, incompleteSentence ? 2 : 1.5)
    }
  }

  return scores
}

function solveBipartiteMatching(
  localKeys: string[],
  candidateCanonicals: number[],
  scores: Map<string, Map<number, number>>
): Map<string, number> {
  const activeLocals = localKeys.filter((key) => {
    const row = scores.get(key)
    if (!row) return false
    for (const value of row.values()) {
      if (value >= MIN_MATCH_SCORE) return true
    }
    return false
  })
  if (activeLocals.length === 0) return new Map()

  if (
    activeLocals.length <= EXACT_MATCH_MAX_SPEAKERS &&
    candidateCanonicals.length <= EXACT_MATCH_MAX_CANONICALS
  ) {
    return exactMaxWeightMatching(activeLocals, candidateCanonicals, scores)
  }
  return greedyMatching(activeLocals, scores)
}

function exactMaxWeightMatching(
  activeLocals: string[],
  candidateCanonicals: number[],
  scores: Map<string, Map<number, number>>
): Map<string, number> {
  let bestWeight = -1
  let bestCount = -1
  let bestMap = new Map<string, number>()
  const used = new Set<number>()
  const current = new Map<string, number>()

  const search = (idx: number, weight: number, count: number): void => {
    if (idx === activeLocals.length) {
      if (
        weight > bestWeight + 1e-9 ||
        (Math.abs(weight - bestWeight) <= 1e-9 && count > bestCount)
      ) {
        bestWeight = weight
        bestCount = count
        bestMap = new Map(current)
      }
      return
    }
    const localKey = activeLocals[idx]!
    const row = scores.get(localKey)
    if (row) {
      for (const canonical of candidateCanonicals) {
        if (used.has(canonical)) continue
        const edge = row.get(canonical) ?? 0
        if (edge < MIN_MATCH_SCORE) continue
        used.add(canonical)
        current.set(localKey, canonical)
        search(idx + 1, weight + edge, count + 1)
        current.delete(localKey)
        used.delete(canonical)
      }
    }
    search(idx + 1, weight, count)
  }

  search(0, 0, 0)
  return bestMap
}

function greedyMatching(
  activeLocals: string[],
  scores: Map<string, Map<number, number>>
): Map<string, number> {
  const edges: Array<{ localKey: string; canonical: number; score: number; order: number }> = []
  activeLocals.forEach((localKey, order) => {
    const row = scores.get(localKey)
    if (!row) return
    for (const [canonical, score] of row) {
      if (score >= MIN_MATCH_SCORE) edges.push({ localKey, canonical, score, order })
    }
  })
  edges.sort((a, b) => b.score - a.score || a.canonical - b.canonical || a.order - b.order)
  const result = new Map<string, number>()
  const used = new Set<number>()
  for (const edge of edges) {
    if (result.has(edge.localKey) || used.has(edge.canonical)) continue
    result.set(edge.localKey, edge.canonical)
    used.add(edge.canonical)
  }
  return result
}
