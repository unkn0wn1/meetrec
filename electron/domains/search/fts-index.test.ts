import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SearchIndexDocument } from './document'
import { FtsSearchIndex } from './fts-index'
import { sanitizeFtsQuery } from './query'

const dirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meetrec-fts-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function sampleDoc(overrides: Partial<SearchIndexDocument> = {}): SearchIndexDocument {
  return {
    recordingId: 'rec-1',
    title: 'Shelter Clinic Planning',
    createdAt: '2026-11-10T09:00:00.000Z',
    speakers: ['Priya Sharma', 'Ben'],
    summary: 'Approved quarterly vaccine procurement and ambulance maintenance schedule.',
    turns: [
      {
        speaker: 'Priya Sharma',
        startMs: 12_500,
        text: 'We need extra rabies vaccines for the mobile rescue van.'
      },
      {
        speaker: 'Ben',
        startMs: 48_200,
        text: 'The south gate kennel roof repair finishes Friday.'
      }
    ],
    fingerprint: 'fp-1',
    ...overrides
  }
}

describe('sanitizeFtsQuery', () => {
  it('quotes alphanumeric tokens with prefix matching and strips FTS5 operators', () => {
    expect(sanitizeFtsQuery('vaccine budget')).toBe('"vaccine"* "budget"*')
    expect(sanitizeFtsQuery('"hello" AND OR NOT NEAR/3 * -col:val (foo)')).toBe(
      '"hello"* "AND"* "OR"* "NOT"* "NEAR"* "3"* "col"* "val"* "foo"*'
    )
    expect(sanitizeFtsQuery('*** --- ::: "" ()')).toBe('')
    expect(sanitizeFtsQuery('   ')).toBe('')
  })
})

describe('FtsSearchIndex (real SQLite FTS5)', () => {
  it('creates a WAL database with 0o600 permissions on POSIX and indexes/searches real meetings', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'search-index.sqlite')
    const index = new FtsSearchIndex(dbPath)
    try {
      const inserted = index.upsertRecording(sampleDoc(), { nowIso: '2026-11-10T10:00:00.000Z' })
      expect(inserted).toBe(true)

      if (process.platform !== 'win32') {
        const mode = statSync(dbPath).mode & 0o777
        expect(mode).toBe(0o600)
      }

      // Transcript match includes exact startMs jump metadata
      const transcriptHits = index.search('rabies')
      expect(transcriptHits).toHaveLength(1)
      expect(transcriptHits[0]).toMatchObject({
        recordingId: 'rec-1',
        title: 'Shelter Clinic Planning',
        date: '2026-11-10T09:00:00.000Z',
        source: 'transcript',
        startMs: 12_500
      })
      expect(transcriptHits[0]!.snippet.toLowerCase()).toContain('rabies')

      // Summary match returns source='summary' and startMs=null
      const summaryHits = index.search('ambulance maintenance')
      expect(summaryHits).toHaveLength(1)
      expect(summaryHits[0]).toMatchObject({
        recordingId: 'rec-1',
        source: 'summary',
        startMs: null
      })
      expect(summaryHits[0]!.snippet.toLowerCase()).toContain('ambulance')

      // Speaker search finds renamed speaker
      const speakerHits = index.search('Priya')
      expect(speakerHits).toHaveLength(1)
      expect(speakerHits[0]!.recordingId).toBe('rec-1')
    } finally {
      index.close()
    }
  })

  it('never throws SQLite FTS5 syntax errors on adversarial punctuation and boolean operators', () => {
    const index = new FtsSearchIndex(':memory:')
    try {
      index.upsertRecording(sampleDoc())
      const nastyInputs = [
        '"unterminated quote',
        'AND',
        'OR',
        'NOT',
        'NEAR/5',
        '*',
        '-vaccine',
        'title:rabies',
        'body:(a OR b) -c*',
        '"""***---:::',
        'café résumé naïve',
        'rabies*'
      ]
      for (const query of nastyInputs) {
        expect(() => index.search(query)).not.toThrow()
      }
      expect(index.search('title:rabies')).toEqual([])
      expect(index.search('"rabies"*')).toHaveLength(1)
    } finally {
      index.close()
    }
  })

  it('ranks stronger title and frequency matches ahead of weak mentions via BM25', () => {
    const index = new FtsSearchIndex(':memory:')
    try {
      index.upsertRecording(
        sampleDoc({
          recordingId: 'rec-weak',
          title: 'General Ops Catchup',
          summary:
            'Covered staffing, fuel receipts, vehicles, supplies, and briefly mentioned triage.',
          turns: [
            {
              speaker: 'Ben',
              startMs: 5000,
              text: 'We spent forty minutes on fuel logs and vendor invoices before mentioning triage once at the end.'
            }
          ],
          fingerprint: 'fp-weak'
        })
      )
      index.upsertRecording(
        sampleDoc({
          recordingId: 'rec-strong',
          title: 'Emergency Triage Protocol',
          summary: 'Updated triage workflow and triage intake checklists for night shift.',
          turns: [
            {
              speaker: 'Priya',
              startMs: 1000,
              text: 'Every triage nurse follows the new triage intake protocol.'
            }
          ],
          fingerprint: 'fp-strong'
        })
      )

      const hits = index.search('triage')
      expect(hits.map((h) => h.recordingId)).toEqual(['rec-strong', 'rec-weak'])
      expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score)
    } finally {
      index.close()
    }
  })

  it('skips unchanged fingerprints and removes all rows on deleteRecording', () => {
    const index = new FtsSearchIndex(':memory:')
    try {
      const doc = sampleDoc()
      expect(index.upsertRecording(doc)).toBe(true)
      expect(index.upsertRecording(doc)).toBe(false)
      expect(index.upsertRecording(doc, { force: true })).toBe(true)

      expect(index.deleteRecording('rec-1')).toBe(true)
      expect(index.search('rabies')).toEqual([])
      expect(index.stats().indexedCount).toBe(0)
    } finally {
      index.close()
    }
  })

  it('preserves best matching transcript startMs when both summary.md and a transcript turn match', () => {
    const index = new FtsSearchIndex(':memory:')
    try {
      index.upsertRecording(
        sampleDoc({
          recordingId: 'rec-both',
          title: 'Clinic Rabies Update',
          summary: 'Rabies vaccine rabies supply rabies protocol approved for Q4.',
          turns: [
            {
              speaker: 'Ben',
              startMs: 10_000,
              text: 'Let us check ambulance fuel receipts first.'
            },
            {
              speaker: 'Priya Sharma',
              startMs: 45_000,
              text: 'We confirmed the rabies cold-chain storage arrived today.'
            }
          ],
          fingerprint: 'fp-both'
        })
      )

      const hits = index.search('rabies')
      expect(hits).toHaveLength(1)
      expect(hits[0]?.recordingId).toBe('rec-both')
      expect(hits[0]?.startMs).toBe(45_000)

      // Summary-only match still keeps startMs === null
      const summaryOnly = index.search('protocol')
      expect(summaryOnly).toHaveLength(1)
      expect(summaryOnly[0]?.source).toBe('summary')
      expect(summaryOnly[0]?.startMs).toBeNull()
    } finally {
      index.close()
    }
  })

  it('populates non-null startMs on all 25 returned hits across 40 recordings with 12 matching transcript turns each', () => {
    const index = new FtsSearchIndex(':memory:')
    try {
      for (let i = 1; i <= 40; i += 1) {
        const turns = Array.from({ length: 12 }, (_, idx) => ({
          speaker: 'Priya',
          startMs: (idx + 1) * 5_000,
          text: `Turn ${idx + 1} discusses rabies vaccination logistics for clinic ${i}.`
        }))
        index.upsertRecording(
          sampleDoc({
            recordingId: `rec-${String(i).padStart(2, '0')}`,
            title: `Clinic Sync ${i}`,
            summary: `Rabies rabies rabies priority action items for clinic ${i}.`,
            turns,
            fingerprint: `fp-${i}`
          })
        )
      }

      const hits = index.search('rabies', 25)
      expect(hits).toHaveLength(25)
      for (const hit of hits) {
        expect(hit.startMs).not.toBeNull()
        expect(hit.startMs).toBeGreaterThanOrEqual(5_000)
      }
    } finally {
      index.close()
    }
  })
})
