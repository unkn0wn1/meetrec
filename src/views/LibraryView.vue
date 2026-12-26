<script setup lang="ts">
import { Search, X } from 'lucide-vue-next'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { LibraryListItem } from '../../electron/shared/ipc-contract'
import type { SearchHit } from '../../electron/shared/search-contract'
import AppShell from '@/components/AppShell.vue'
import DeleteRecordingButton from '@/components/DeleteRecordingButton.vue'
import RecordingRow from '@/components/RecordingRow.vue'
import { Button } from '@/components/ui/button'
import { formatClock, formatWhen } from '@/lib/format'
import { useCalendarStore } from '@/stores/calendar'
import { useLibraryStore } from '@/stores/library'
import { useMeetingSearchStore } from '@/stores/meeting-search'
import { useSettingsStore } from '@/stores/settings'

const library = useLibraryStore()
const settings = useSettingsStore()
const calendar = useCalendarStore()
const search = useMeetingSearchStore()
const router = useRouter()

const queryText = ref('')
let debounceTimer: ReturnType<typeof setTimeout> | null = null

const isSearching = computed(() => queryText.value.trim().length > 0)

watch(queryText, (next) => {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  const trimmed = next.trim()
  if (!trimmed) {
    search.clearQuery()
    return
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void search.runQuery(trimmed)
  }, 150)
})

onMounted(() => {
  void library.refresh()
  void library.loadRecoveryNotice()
  void settings.refresh()
  void calendar.refresh()
})

onUnmounted(() => {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
})

function open(id: string): void {
  void router.push({ name: 'recording', params: { id } })
}

function openHit(hit: SearchHit): void {
  const query = hit.startMs !== null ? { t: String(hit.startMs) } : { pane: 'summary' }
  void router.push({ name: 'recording', params: { id: hit.recordingId }, query })
}

function clearSearch(): void {
  queryText.value = ''
  search.clearQuery()
}

function submitSearch(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  void search.runQuery(queryText.value)
}

function remove(id: string, removeCloud: boolean): void {
  void library.remove(id, removeCloud)
}

function retryProvider(item: LibraryListItem): 'google' | 'microsoft' | null {
  if (item.cloudProvider) return item.cloudProvider
  if (calendar.status?.google.uploadScopeGranted) return 'google'
  if (calendar.status?.microsoft.uploadScopeGranted) return 'microsoft'
  return null
}

function retryUpload(item: LibraryListItem): void {
  const provider = retryProvider(item)
  if (!provider) return
  void library.retryCloudUpload(item.id, provider)
}
</script>

<template>
  <AppShell title="Library">
    <section
      v-if="library.recoveryNotice && library.recoveryNotice.count > 0"
      class="glass border-primary/30 bg-primary/10 px-4 py-3"
      role="status"
    >
      <div class="flex items-center justify-between gap-3">
        <p class="text-sm text-foreground">
          Recovered {{ library.recoveryNotice.count }} interrupted
          {{ library.recoveryNotice.count === 1 ? 'recording' : 'recordings' }} from a previous
          session.
        </p>
        <Button size="sm" variant="outline" @click="library.dismissRecoveryNotice()">
          Dismiss
        </Button>
      </div>
    </section>

    <form class="relative flex items-center" @submit.prevent="submitSearch">
      <Search
        class="pointer-events-none absolute left-3 size-4 text-muted-foreground"
        aria-hidden="true"
      />
      <input
        v-model="queryText"
        class="h-10 w-full rounded-xl border border-white/15 bg-white/5 pl-9 pr-9 text-sm placeholder:text-muted-foreground focus:border-cyan-400/60 focus:outline-none"
        type="search"
        placeholder="Search meetings, speakers, transcripts, and summaries…"
        aria-label="Search meetings"
        @keydown.escape="clearSearch"
      />
      <button
        v-if="isSearching"
        type="button"
        class="absolute right-2 rounded-md p-1 text-muted-foreground hover:text-foreground"
        aria-label="Clear search"
        @click="clearSearch"
      >
        <X class="size-4" aria-hidden="true" />
      </button>
    </form>

    <p v-if="library.error" class="text-sm text-destructive" role="alert">{{ library.error }}</p>

    <section v-if="isSearching" class="glass overflow-hidden">
      <p v-if="search.queryError" class="p-4 text-sm text-destructive" role="alert">
        {{ search.queryError }}
      </p>
      <p v-else-if="search.querying" class="p-4 text-sm text-muted-foreground" role="status">
        Searching…
      </p>
      <p v-else-if="search.hits.length === 0" class="p-6 text-sm text-muted-foreground">
        No meetings matched “{{ queryText.trim() }}”.
      </p>
      <ul v-else>
        <li
          v-for="(hit, index) in search.hits"
          :key="`${hit.recordingId}-${index}`"
          class="border-b last:border-b-0"
        >
          <button
            class="w-full px-4 py-3 text-left hover:bg-accent/60"
            type="button"
            @click="openHit(hit)"
          >
            <div class="flex items-center justify-between gap-3">
              <span class="truncate font-medium">{{ hit.title }}</span>
              <span class="shrink-0 text-xs text-muted-foreground">{{ formatWhen(hit.date) }}</span>
            </div>
            <div class="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <span class="rounded-full border border-border px-2 py-0.5 capitalize">
                {{ hit.source }}
              </span>
              <span v-if="hit.startMs !== null" class="font-mono tabular-nums">
                {{ formatClock(hit.startMs) }}
              </span>
            </div>
            <p class="mt-1 line-clamp-2 text-sm text-muted-foreground">{{ hit.snippet }}</p>
          </button>
        </li>
      </ul>
    </section>

    <section v-else-if="library.items.length === 0 && !library.loading" class="glass p-8">
      <p class="font-medium">No recordings yet</p>
      <p class="mt-2 text-sm text-muted-foreground">
        Start a recording and it will show up here as a folder with the audio and notes.
      </p>
      <Button class="mt-4" @click="router.push({ name: 'record' })">Record</Button>
    </section>

    <section v-else class="glass overflow-hidden">
      <ul>
        <li
          v-for="item in library.items"
          :key="item.id"
          class="flex items-center border-b last:border-b-0"
        >
          <button
            class="min-w-0 flex-1 text-left hover:bg-accent/60"
            type="button"
            @click="open(item.id)"
          >
            <RecordingRow :item="item" />
          </button>
          <div class="flex shrink-0 items-center gap-2 pr-3" @click.stop>
            <Button
              v-if="item.cloudStatus === 'failed' && retryProvider(item)"
              size="sm"
              variant="outline"
              :disabled="library.retryingUploadId === item.id"
              @click="retryUpload(item)"
            >
              {{ library.retryingUploadId === item.id ? 'Retrying…' : 'Retry upload' }}
            </Button>
            <DeleteRecordingButton
              appearance="row"
              :busy="library.busy"
              @confirm="remove(item.id, $event)"
            />
          </div>
        </li>
      </ul>
    </section>
  </AppShell>
</template>
