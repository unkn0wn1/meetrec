import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isSafeRecordingId } from '../../capture/paths'
import type { SearchHit, SearchSnapshot } from '../../shared/search-contract'
import { loadRecordingSearchDocument } from './document'
import { FtsSearchIndex } from './fts-index'

export const SEARCH_DB_FILE = 'search-index.sqlite'

export interface SearchDeps {
  userDataDir: string
  recordingsDir: string
  now?: () => Date
  onWarn?: (message: string) => void
}

export interface SearchService {
  snapshot: () => SearchSnapshot
  start: () => Promise<void>
  stop: () => void
  sync: () => Promise<SearchSnapshot>
  rebuild: () => Promise<SearchSnapshot>
  query: (text: string, limit?: number) => Promise<SearchHit[]>
  notifyRecording: (id: string) => void
  notifyTranscript: (id: string) => void
  notifySummary: (id: string) => void
  notifySpeakers: (id: string) => void
  notifyTitle: (id: string) => void
  notifyDelete: (id: string) => void
  onChange: (listener: (snapshot: SearchSnapshot) => void) => () => void
}

export function createSearchService(deps: SearchDeps): SearchService {
  const listeners = new Set<(snapshot: SearchSnapshot) => void>()
  const now = deps.now ?? ((): Date => new Date())
  let index: FtsSearchIndex | null = null
  let stopped = false
  let queue: Promise<void> = Promise.resolve()
  let state: SearchSnapshot = {
    phase: 'ready',
    indexedCount: 0,
    lastIndexedAt: null,
    error: null
  }

  function emit(): void {
    const snap = { ...state }
    for (const listener of listeners) listener(snap)
  }

  function ensureIndex(): FtsSearchIndex {
    if (stopped) throw new Error('Search service is stopped.')
    if (!index) {
      index = new FtsSearchIndex(join(deps.userDataDir, SEARCH_DB_FILE))
      const stats = index.stats()
      state = {
        ...state,
        indexedCount: stats.indexedCount,
        lastIndexedAt: stats.lastIndexedAt
      }
    }
    return index
  }

  function refreshStats(
    db: FtsSearchIndex,
    phase: SearchSnapshot['phase'],
    error: string | null
  ): void {
    const stats = db.stats()
    state = {
      phase,
      indexedCount: stats.indexedCount,
      lastIndexedAt: stats.lastIndexedAt,
      error
    }
    emit()
  }

  function enqueue(work: () => Promise<void>): Promise<void> {
    const next = queue.then(async () => {
      if (stopped) return
      await work()
    })
    queue = next.catch(() => undefined)
    return next
  }

  async function indexSingle(id: string, force: boolean): Promise<void> {
    if (stopped || !isSafeRecordingId(id)) return
    const db = ensureIndex()
    const doc = await loadRecordingSearchDocument(deps.recordingsDir, id)
    if (stopped) return
    if (!doc) {
      db.deleteRecording(id)
    } else {
      db.upsertRecording(doc, { force, nowIso: now().toISOString() })
    }
    refreshStats(db, 'ready', null)
  }

  async function syncAll(rebuild: boolean): Promise<SearchSnapshot> {
    await enqueue(async () => {
      try {
        const db = ensureIndex()
        state = { ...state, phase: 'indexing', error: null }
        emit()

        if (rebuild) {
          db.clear()
        }

        const diskIds = await listRecordingDirs(deps.recordingsDir)
        const diskSet = new Set(diskIds)
        for (const existingId of db.indexedIds()) {
          if (!diskSet.has(existingId)) {
            db.deleteRecording(existingId)
          }
        }

        const stamp = now().toISOString()
        for (const id of diskIds) {
          if (stopped) return
          const doc = await loadRecordingSearchDocument(deps.recordingsDir, id)
          if (stopped) return
          if (!doc) {
            db.deleteRecording(id)
            continue
          }
          db.upsertRecording(doc, { force: rebuild, nowIso: stamp })
        }

        refreshStats(db, 'ready', null)
      } catch (caught) {
        const message = safeErrorMessage(caught)
        deps.onWarn?.(`Search index sync failed: ${message}`)
        state = { ...state, phase: 'error', error: message }
        emit()
      }
    })
    return { ...state }
  }

  function notifyUpdate(id: string): void {
    if (stopped || !isSafeRecordingId(id)) return
    void enqueue(async () => {
      try {
        await indexSingle(id, false)
      } catch (caught) {
        const message = safeErrorMessage(caught)
        deps.onWarn?.(`Failed to index recording ${id}: ${message}`)
      }
    })
  }

  return {
    snapshot: () => ({ ...state }),
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async start() {
      if (stopped) return
      try {
        const db = ensureIndex()
        refreshStats(db, 'ready', null)
      } catch (caught) {
        const message = safeErrorMessage(caught)
        deps.onWarn?.(`Search index failed to open: ${message}`)
        state = { ...state, phase: 'error', error: message }
        emit()
        return
      }
      await syncAll(false)
    },
    stop() {
      stopped = true
      if (index) {
        index.close()
        index = null
      }
    },
    sync: () => syncAll(false),
    rebuild: () => syncAll(true),
    async query(text, limit) {
      if (stopped) return []
      await queue
      if (stopped) return []
      const db = ensureIndex()
      return db.search(text, limit)
    },
    notifyRecording: notifyUpdate,
    notifyTranscript: notifyUpdate,
    notifySummary: notifyUpdate,
    notifySpeakers: notifyUpdate,
    notifyTitle: notifyUpdate,
    notifyDelete(id) {
      if (stopped || !isSafeRecordingId(id)) return
      void enqueue(async () => {
        try {
          const db = ensureIndex()
          db.deleteRecording(id)
          refreshStats(db, 'ready', null)
        } catch (caught) {
          const message = safeErrorMessage(caught)
          deps.onWarn?.(`Failed to remove recording ${id} from search index: ${message}`)
        }
      })
    }
  }
}

async function listRecordingDirs(recordingsDir: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(recordingsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const ids: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!isSafeRecordingId(entry.name)) continue
    ids.push(entry.name)
  }
  return ids
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Search index failed.'
  return raw.length > 180 ? `${raw.slice(0, 179)}…` : raw
}
