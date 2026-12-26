import { describe, expect, it } from 'vitest'
import {
  findTranscriptMatches,
  formatMatchCounter,
  splitHighlightRuns,
  stepMatchIndex
} from './transcript-search'
import { computeScrollTopForIndex, computeVirtualWindow } from './virtual-list'

describe('transcript search & match navigation', () => {
  const segments = [
    { text: 'Welcome to the budget review meeting.' },
    { text: 'Budget item one and budget item two need sign-off.' },
    { text: 'Nothing matched here.' }
  ]

  it('finds all case-insensitive occurrences across segments', () => {
    const matches = findTranscriptMatches(segments, 'budget')
    expect(matches).toHaveLength(3)
    expect(matches[0]).toEqual({ matchIndex: 0, segmentIndex: 0, start: 15, end: 21 })
    expect(matches[1]).toEqual({ matchIndex: 1, segmentIndex: 1, start: 0, end: 6 })
    expect(matches[2]).toEqual({ matchIndex: 2, segmentIndex: 1, start: 20, end: 26 })
  })

  it('wraps next/previous navigation and formats counters', () => {
    expect(stepMatchIndex(0, 3, -1)).toBe(2)
    expect(stepMatchIndex(2, 3, 1)).toBe(0)
    expect(stepMatchIndex(0, 0, 1)).toBe(-1)

    expect(formatMatchCounter(2, 41, true)).toBe('3 of 41')
    expect(formatMatchCounter(-1, 0, true)).toBe('0 matches')
    expect(formatMatchCounter(0, 0, false)).toBe('')
  })

  it('splits safe highlight runs and marks only the active occurrence', () => {
    const runs = splitHighlightRuns('Budget one and budget two', 'budget', 15)
    expect(runs).toEqual([
      { text: 'Budget', match: true, active: false },
      { text: ' one and ', match: false, active: false },
      { text: 'budget', match: true, active: true },
      { text: ' two', match: false, active: false }
    ])
  })
})

describe('virtual-list windowing for 2,000+ turns', () => {
  it('renders only a small visible slice + overscan out of 2,500 turns', () => {
    const measured = new Map<number, number>()
    const win = computeVirtualWindow({
      count: 2500,
      scrollTop: 0,
      viewportHeight: 500,
      estimatedHeight: 90,
      measuredHeights: measured,
      overscan: 6
    })
    expect(win.startIndex).toBe(0)
    expect(win.items.length).toBeLessThan(25)
    expect(win.totalHeight).toBe(2500 * 90)
  })

  it('computes accurate scroll offset to jump directly to a late match index', () => {
    const measured = new Map<number, number>([
      [0, 120],
      [1, 140]
    ])
    const targetTop = computeScrollTopForIndex({
      index: 1950,
      count: 2500,
      viewportHeight: 500,
      estimatedHeight: 90,
      measuredHeights: measured
    })
    const win = computeVirtualWindow({
      count: 2500,
      scrollTop: targetTop,
      viewportHeight: 500,
      estimatedHeight: 90,
      measuredHeights: measured,
      overscan: 6
    })
    expect(win.startIndex).toBeLessThanOrEqual(1950)
    expect(win.endIndex).toBeGreaterThanOrEqual(1950)
    expect(win.items.length).toBeLessThan(30)
  })
})
