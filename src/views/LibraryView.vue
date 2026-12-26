<script setup lang="ts">
import { onMounted } from 'vue'
import { useRouter } from 'vue-router'
import AppShell from '@/components/AppShell.vue'
import DeleteRecordingButton from '@/components/DeleteRecordingButton.vue'
import RecordingRow from '@/components/RecordingRow.vue'
import SearchIndexIcon from '@/components/SearchIndexIcon.vue'
import { Button } from '@/components/ui/button'
import { useLibraryStore } from '@/stores/library'
import { useSettingsStore } from '@/stores/settings'

const library = useLibraryStore()
const settings = useSettingsStore()
const router = useRouter()

onMounted(() => {
  void library.refresh()
  void library.loadRecoveryNotice()
  void settings.refreshAndValidate()
})

function open(id: string): void {
  void router.push({ name: 'recording', params: { id } })
}

function remove(id: string, removeCloud: boolean): void {
  void library.remove(id, removeCloud)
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

    <p v-if="library.error" class="text-sm text-destructive" role="alert">{{ library.error }}</p>

    <section v-if="library.items.length === 0 && !library.loading" class="glass p-8">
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
          <div class="flex shrink-0 items-center pr-3" @click.stop>
            <SearchIndexIcon :id="item.id" />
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
