import { describe, expect, it } from 'vitest'
import { safeSummaryFileName } from './library-actions-ipc'

describe('safeSummaryFileName', () => {
  it('sanitizes meeting titles and ensures a .md extension', () => {
    expect(safeSummaryFileName('Q3 Budget / Board: Review?', null, 'rec-1')).toBe(
      'Q3 Budget - Board- Review.md'
    )
    expect(safeSummaryFileName(null, 'Shelter Planning', 'rec-1')).toBe('Shelter Planning.md')
    expect(safeSummaryFileName('  ', '  ', '2026-05-01T10-00-00Z')).toBe('2026-05-01T10-00-00Z.md')
    expect(safeSummaryFileName('notes.md', null, 'rec-1')).toBe('notes.md')
  })
})
