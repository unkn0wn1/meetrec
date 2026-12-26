export type SearchPhase = 'ready' | 'indexing' | 'error'

export type SearchMatchSource = 'summary' | 'transcript'

export interface SearchSnapshot {
  phase: SearchPhase
  indexedCount: number
  lastIndexedAt: string | null
  error: string | null
}

export interface SearchHit {
  recordingId: string
  title: string
  date: string
  snippet: string
  source: SearchMatchSource
  startMs: number | null
  score: number
}

export const SEARCH_IPC = {
  get: 'search:get',
  sync: 'search:sync',
  rebuild: 'search:rebuild',
  query: 'search:query',
  changed: 'search:changed'
} as const
