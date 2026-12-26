export interface TranscriptMatch {
  matchIndex: number
  segmentIndex: number
  start: number
  end: number
}

export interface HighlightRun {
  text: string
  match: boolean
  active: boolean
}

export function normalizeSearchQuery(query: string): string {
  return query.trim()
}

export function findTranscriptMatches(
  segments: readonly { text: string }[],
  rawQuery: string
): TranscriptMatch[] {
  const query = normalizeSearchQuery(rawQuery).toLowerCase()
  if (!query) return []

  const matches: TranscriptMatch[] = []
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const text = segments[segmentIndex]?.text ?? ''
    if (!text) continue
    const lower = text.toLowerCase()
    let cursor = 0
    while (cursor <= lower.length - query.length) {
      const found = lower.indexOf(query, cursor)
      if (found === -1) break
      matches.push({
        matchIndex: matches.length,
        segmentIndex,
        start: found,
        end: found + query.length
      })
      cursor = found + query.length
    }
  }
  return matches
}

export function stepMatchIndex(currentIndex: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1
  if (currentIndex < 0 || currentIndex >= total) {
    return delta > 0 ? 0 : total - 1
  }
  return (currentIndex + delta + total) % total
}

export function formatMatchCounter(activeIndex: number, total: number, hasQuery: boolean): string {
  if (!hasQuery) return ''
  if (total <= 0) return '0 matches'
  const clamped = Math.min(Math.max(activeIndex, 0), total - 1)
  return `${clamped + 1} of ${total}`
}

/**
 * Splits text into literal runs with match/active flags for safe Vue template rendering (zero v-html).
 */
export function splitHighlightRuns(
  text: string,
  rawQuery: string,
  activeCharStart: number | null = null
): HighlightRun[] {
  const query = normalizeSearchQuery(rawQuery).toLowerCase()
  if (!query || !text) {
    return [{ text, match: false, active: false }]
  }

  const lower = text.toLowerCase()
  const runs: HighlightRun[] = []
  let cursor = 0

  while (cursor < text.length) {
    const found = lower.indexOf(query, cursor)
    if (found === -1) {
      runs.push({ text: text.slice(cursor), match: false, active: false })
      break
    }
    if (found > cursor) {
      runs.push({ text: text.slice(cursor, found), match: false, active: false })
    }
    const end = found + query.length
    runs.push({
      text: text.slice(found, end),
      match: true,
      active: activeCharStart === found
    })
    cursor = end
  }

  return runs.length > 0 ? runs : [{ text, match: false, active: false }]
}
