import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SearchHit, SearchMatchSource } from '../../shared/search-contract'
import type { SearchIndexDocument } from './document'
import { sanitizeFtsQuery } from './query'

const MARK_START = '\u0001'
const MARK_END = '\u0002'
const DEFAULT_LIMIT = 25
const SNIPPET_MAX_CHARS = 200

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recordings_meta (
  recording_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  speakers TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS meeting_fts USING fts5(
  recording_id UNINDEXED,
  source UNINDEXED,
  start_ms UNINDEXED,
  title,
  speakers,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
`

interface SearchRow {
  recording_id: string
  source: string
  start_ms: number
  title: string
  created_at: string
  speakers: string
  body_snippet: string | null
  speaker_snippet: string | null
  title_snippet: string | null
  rank: number
}

export class FtsSearchIndex {
  private readonly db: DatabaseSync
  private closed = false

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;')
      this.db.exec('PRAGMA synchronous = NORMAL;')
    }
    this.db.exec(SCHEMA_SQL)
    this.hardenPermissions()
  }

  upsertRecording(
    doc: SearchIndexDocument,
    options?: { force?: boolean; nowIso?: string }
  ): boolean {
    this.assertOpen()
    if (!options?.force && this.getFingerprint(doc.recordingId) === doc.fingerprint) {
      return false
    }
    const nowIso = options?.nowIso ?? new Date().toISOString()
    const speakersJoined = doc.speakers.join(', ')

    this.withTransaction(() => {
      this.db.prepare('DELETE FROM meeting_fts WHERE recording_id = ?').run(doc.recordingId)
      const insertFts = this.db.prepare(
        'INSERT INTO meeting_fts (recording_id, source, start_ms, title, speakers, body) VALUES (?, ?, ?, ?, ?, ?)'
      )
      if (doc.summary || doc.turns.length === 0) {
        insertFts.run(doc.recordingId, 'summary', -1, doc.title, speakersJoined, doc.summary)
      }
      for (const turn of doc.turns) {
        insertFts.run(
          doc.recordingId,
          'transcript',
          turn.startMs,
          doc.title,
          turn.speaker || speakersJoined,
          turn.text
        )
      }
      this.db
        .prepare(
          `INSERT INTO recordings_meta (recording_id, title, created_at, speakers, fingerprint, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(recording_id) DO UPDATE SET
             title = excluded.title,
             created_at = excluded.created_at,
             speakers = excluded.speakers,
             fingerprint = excluded.fingerprint,
             indexed_at = excluded.indexed_at`
        )
        .run(doc.recordingId, doc.title, doc.createdAt, speakersJoined, doc.fingerprint, nowIso)
    })
    this.hardenPermissions()
    return true
  }

  deleteRecording(recordingId: string): boolean {
    this.assertOpen()
    let removed = false
    this.withTransaction(() => {
      this.db.prepare('DELETE FROM meeting_fts WHERE recording_id = ?').run(recordingId)
      const result = this.db
        .prepare('DELETE FROM recordings_meta WHERE recording_id = ?')
        .run(recordingId)
      removed = Number(result.changes) > 0
    })
    return removed
  }

  clear(): void {
    this.assertOpen()
    this.withTransaction(() => {
      this.db.prepare('DELETE FROM meeting_fts').run()
      this.db.prepare('DELETE FROM recordings_meta').run()
    })
  }

  getFingerprint(recordingId: string): string | null {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT fingerprint FROM recordings_meta WHERE recording_id = ?')
      .get(recordingId) as { fingerprint?: unknown } | undefined
    return typeof row?.fingerprint === 'string' ? row.fingerprint : null
  }

  indexedIds(): string[] {
    this.assertOpen()
    const rows = this.db.prepare('SELECT recording_id FROM recordings_meta').all() as {
      recording_id?: unknown
    }[]
    return rows.map((row) => row.recording_id).filter((id): id is string => typeof id === 'string')
  }

  stats(): { indexedCount: number; lastIndexedAt: string | null } {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT COUNT(*) AS count, MAX(indexed_at) AS last_indexed_at FROM recordings_meta')
      .get() as { count?: unknown; last_indexed_at?: unknown } | undefined
    return {
      indexedCount: Number(row?.count ?? 0),
      lastIndexedAt: typeof row?.last_indexed_at === 'string' ? row.last_indexed_at : null
    }
  }

  search(rawQuery: string, limit = DEFAULT_LIMIT): SearchHit[] {
    this.assertOpen()
    const ftsQuery = sanitizeFtsQuery(rawQuery)
    if (!ftsQuery) return []
    const cappedLimit = Math.max(1, Math.min(limit, 100))

    const rows = this.db
      .prepare(
        `WITH ranked AS MATERIALIZED (
           SELECT
             f.recording_id,
             f.source,
             f.start_ms,
             m.title,
             m.created_at,
             m.speakers,
             snippet(meeting_fts, 5, '${MARK_START}', '${MARK_END}', '…', 20) AS body_snippet,
             snippet(meeting_fts, 4, '${MARK_START}', '${MARK_END}', '…', 12) AS speaker_snippet,
             snippet(meeting_fts, 3, '${MARK_START}', '${MARK_END}', '…', 12) AS title_snippet,
             bm25(meeting_fts, 0.0, 0.0, 0.0, 4.0, 2.5, 1.0) AS rank
           FROM meeting_fts AS f
           INNER JOIN recordings_meta AS m ON m.recording_id = f.recording_id
           WHERE meeting_fts MATCH ?
           ORDER BY rank ASC, CASE WHEN f.source = 'summary' THEN 0 ELSE 1 END ASC
         )
         SELECT
           recording_id,
           source,
           start_ms,
           title,
           created_at,
           speakers,
           body_snippet,
           speaker_snippet,
           title_snippet,
           MIN(rank) AS rank
         FROM ranked
         GROUP BY recording_id
         ORDER BY rank ASC
         LIMIT ?`
      )
      .all(ftsQuery, cappedLimit) as unknown as SearchRow[]

    const hits: SearchHit[] = rows.map((row) => {
      const source: SearchMatchSource = row.source === 'transcript' ? 'transcript' : 'summary'
      const startMs =
        source === 'transcript' && Number.isFinite(row.start_ms) && row.start_ms >= 0
          ? Math.round(row.start_ms)
          : null
      return {
        recordingId: row.recording_id,
        title: row.title,
        date: row.created_at,
        snippet: chooseSnippet(row),
        source,
        startMs,
        score: Math.max(0, -Number(row.rank))
      }
    })

    const missingJump = hits.filter((hit) => hit.startMs === null)
    if (missingJump.length > 0) {
      const lookupTranscript = this.db.prepare(
        `SELECT
           start_ms,
           snippet(meeting_fts, 5, '${MARK_START}', '${MARK_END}', '…', 12) AS body_snippet,
           snippet(meeting_fts, 4, '${MARK_START}', '${MARK_END}', '…', 12) AS speaker_snippet
         FROM meeting_fts
         WHERE meeting_fts MATCH ?
           AND recording_id = ?
           AND source = 'transcript'
         ORDER BY bm25(meeting_fts, 0.0, 0.0, 0.0, 4.0, 2.5, 1.0) ASC
         LIMIT 1`
      )
      for (const hit of missingJump) {
        const match = lookupTranscript.get(ftsQuery, hit.recordingId) as
          | {
              start_ms?: unknown
              body_snippet?: string | null
              speaker_snippet?: string | null
            }
          | undefined
        if (
          match &&
          typeof match.start_ms === 'number' &&
          Number.isFinite(match.start_ms) &&
          match.start_ms >= 0 &&
          matchesTranscriptContent(match)
        ) {
          hit.startMs = Math.round(match.start_ms)
        }
      }
    }

    return hits
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Search index is closed.')
  }

  private withTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      fn()
      this.db.exec('COMMIT;')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK;')
      } catch {
        // Ignore rollback failure when no transaction is active.
      }
      throw error
    }
  }

  private hardenPermissions(): void {
    if (this.dbPath === ':memory:' || process.platform === 'win32') return
    for (const file of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        chmodSync(file, 0o600)
      } catch {
        // Ignore missing sidecar WAL/SHM files or unsupported filesystems.
      }
    }
  }
}

function matchesTranscriptContent(row: {
  body_snippet?: string | null
  speaker_snippet?: string | null
}): boolean {
  return (
    Boolean(row.body_snippet?.includes(MARK_START)) ||
    Boolean(row.speaker_snippet?.includes(MARK_START))
  )
}

function chooseSnippet(row: SearchRow): string {
  const body = row.body_snippet ?? ''
  if (body.includes(MARK_START)) {
    return cleanSnippet(body)
  }
  const speaker = row.speaker_snippet ?? ''
  if (speaker.includes(MARK_START)) {
    const cleanSpeaker = cleanSnippet(speaker)
    const cleanBody = cleanSnippet(body)
    return cleanBody ? `${cleanSpeaker}: ${cleanBody}` : `Speaker: ${cleanSpeaker}`
  }
  const cleanBody = cleanSnippet(body)
  if (cleanBody) return cleanBody
  const cleanTitle = cleanSnippet(row.title_snippet ?? '')
  return cleanTitle || row.title
}

function cleanSnippet(raw: string): string {
  const stripped = raw
    .split(MARK_START)
    .join('')
    .split(MARK_END)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped.length <= SNIPPET_MAX_CHARS) return stripped
  return `${stripped.slice(0, SNIPPET_MAX_CHARS - 1).trimEnd()}…`
}
