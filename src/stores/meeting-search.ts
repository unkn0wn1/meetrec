import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { SearchHit, SearchSnapshot } from '../../electron/shared/search-contract'
import { useMeetrec } from '@/composables/useMeetrec'
import { messageFrom } from '@/lib/errors'

function emptySnapshot(): SearchSnapshot {
  return {
    phase: 'ready',
    indexedCount: 0,
    lastIndexedAt: null,
    error: null
  }
}

export const useMeetingSearchStore = defineStore('meeting-search', () => {
  const snapshot = ref<SearchSnapshot>(emptySnapshot())
  const dialogOpen = ref(false)
  const hits = ref<SearchHit[]>([])
  const queryError = ref<string | null>(null)
  const querying = ref(false)
  let querySeq = 0

  function apply(next: SearchSnapshot): void {
    snapshot.value = next
  }

  if (typeof window !== 'undefined' && window.meetrec) {
    window.meetrec.search.onChanged(apply)
    void refresh()
  }

  async function refresh(): Promise<void> {
    apply(await useMeetrec().search.get())
  }

  function openDialog(): void {
    dialogOpen.value = true
    hits.value = []
    queryError.value = null
  }

  function closeDialog(): void {
    dialogOpen.value = false
  }

  async function sync(): Promise<void> {
    apply(await useMeetrec().search.sync())
  }

  async function rebuild(): Promise<void> {
    apply(await useMeetrec().search.rebuild())
  }

  async function runQuery(text: string): Promise<SearchHit[]> {
    const seq = ++querySeq
    const trimmed = text.trim()
    if (!trimmed) {
      hits.value = []
      queryError.value = null
      querying.value = false
      return []
    }
    querying.value = true
    queryError.value = null
    try {
      const results = await useMeetrec().search.query(trimmed)
      if (seq === querySeq) {
        hits.value = results
      }
      return results
    } catch (caught) {
      if (seq === querySeq) {
        hits.value = []
        queryError.value = messageFrom(caught, 'Search failed.')
      }
      return []
    } finally {
      if (seq === querySeq) {
        querying.value = false
      }
    }
  }

  function clearQuery(): void {
    querySeq += 1
    hits.value = []
    queryError.value = null
    querying.value = false
  }

  return {
    snapshot,
    dialogOpen,
    hits,
    queryError,
    querying,
    refresh,
    openDialog,
    closeDialog,
    sync,
    rebuild,
    runQuery,
    clearQuery
  }
})
