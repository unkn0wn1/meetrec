<script setup lang="ts">
import { computed } from 'vue'
import { Button } from '@/components/ui/button'
import { formatWhen } from '@/lib/format'
import { useMeetingSearchStore } from '@/stores/meeting-search'

const search = useMeetingSearchStore()

const indexing = computed(() => search.snapshot.phase === 'indexing')
const statusLine = computed(() => {
  if (indexing.value) return 'Updating local search index…'
  const count = search.snapshot.indexedCount
  const base = count === 1 ? '1 meeting indexed.' : `${count} meetings indexed.`
  if (search.snapshot.lastIndexedAt) {
    return `${base} Last updated ${formatWhen(search.snapshot.lastIndexedAt)}.`
  }
  return base
})
</script>

<template>
  <section class="flex flex-col gap-3 border-t border-white/10 pt-4">
    <div>
      <h3 class="text-sm font-semibold">Meeting search</h3>
      <p class="mt-1 text-sm text-muted-foreground">
        Built-in local full-text search across meeting titles, speakers, transcripts, and summaries.
        Everything stays on this device.
      </p>
    </div>

    <p class="text-sm text-muted-foreground" role="status" aria-live="polite">
      {{ statusLine }}
    </p>

    <p
      v-if="search.snapshot.phase === 'error' && search.snapshot.error"
      class="text-sm text-destructive"
      role="alert"
    >
      {{ search.snapshot.error }}
    </p>

    <div class="flex flex-wrap gap-2">
      <Button variant="outline" :disabled="indexing" @click="search.rebuild()">
        Rebuild search index
      </Button>
    </div>
  </section>
</template>
