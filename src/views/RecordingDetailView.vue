<script setup lang="ts">
import { Loader2 } from 'lucide-vue-next'
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppShell from '@/components/AppShell.vue'
import CloudUploadButton from '@/components/CloudUploadButton.vue'
import DeleteRecordingButton from '@/components/DeleteRecordingButton.vue'
import PlaybackPanel from '@/components/PlaybackPanel.vue'
import RecordingHeader from '@/components/RecordingHeader.vue'
import SummaryPanel from '@/components/SummaryPanel.vue'
import TranscriptPanel from '@/components/TranscriptPanel.vue'
import { Button } from '@/components/ui/button'
import { seekMsFromQuery } from '@/lib/search-open'
import { useLibraryStore } from '@/stores/library'
import { useSettingsStore } from '@/stores/settings'

const route = useRoute()
const router = useRouter()
const library = useLibraryStore()
const settings = useSettingsStore()
const pane = ref<'playback' | 'transcript' | 'summary'>('playback')
const playback = useTemplateRef<{
  seekMs: (ms: number) => void
  play: () => void
}>('playback')
const transcriptPanel = useTemplateRef<{
  focusSearch: () => void
}>('transcriptPanel')

const id = computed(() => String(route.params.id ?? ''))
const consumedSeek = ref('')
const pendingQuerySeek = ref(false)

watch(
  id,
  (next) => {
    if (next) void library.open(next)
  },
  { immediate: true }
)

watch(
  () => [id.value, library.detail?.meta.id, route.query.t, route.query.pane] as const,
  () => {
    const detail = library.detail
    if (!detail || detail.meta.id !== id.value) return
    if (route.query.pane === 'summary') {
      pane.value = 'summary'
      return
    }
    const ms = seekMsFromQuery(route.query.t)
    if (ms === null) return
    const key = `${id.value}:${String(route.query.t)}`
    if (consumedSeek.value === key) return
    consumedSeek.value = key
    pendingQuerySeek.value = true
    onTranscriptSeek(ms)
  }
)

function onUnplayable(): void {
  if (!pendingQuerySeek.value) return
  pendingQuerySeek.value = false
  pane.value = 'transcript'
}

function onTranscriptSeek(startMs: number): void {
  pane.value = 'playback'
  void nextTick(() => {
    const panel = playback.value
    if (!panel) return
    panel.seekMs(startMs)
    panel.play()
  })
}

async function onDelete(removeCloud: boolean): Promise<void> {
  const ok = await library.remove(id.value, removeCloud)
  if (ok) void router.push({ name: 'library' })
}

function onFindShortcut(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return
  if (!library.detail?.transcript || library.detail.transcript.segments.length === 0) return
  event.preventDefault()
  pane.value = 'transcript'
  void nextTick(() => {
    transcriptPanel.value?.focusSearch()
  })
}

onMounted(() => {
  window.addEventListener('keydown', onFindShortcut)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onFindShortcut)
})

const panes = [
  { id: 'playback', label: 'Playback' },
  { id: 'transcript', label: 'Transcript' },
  { id: 'summary', label: 'Summary' }
] as const
</script>

<template>
  <AppShell>
    <template #heading>
      <Button variant="ghost" size="sm" @click="router.push({ name: 'library' })">Back</Button>
    </template>

    <p v-if="library.error" class="text-sm text-destructive" role="alert">{{ library.error }}</p>
    <p v-if="library.loading && !library.detail" class="text-sm text-muted-foreground">
      Loading recording…
    </p>

    <template v-if="library.detail">
      <RecordingHeader
        :meta="library.detail.meta"
        :busy="library.busy"
        @save="library.saveSpeakers(id, $event)"
      />
      <CloudUploadButton
        :recording-id="id"
        :cloud-status="library.detail.meta.cloudStatus"
        :cloud-error="library.detail.meta.cloudError"
        :cloud-provider="library.detail.meta.cloudProvider"
      />
      <DeleteRecordingButton :busy="library.busy" @confirm="onDelete" />

      <div
        v-if="library.jobProgress && library.jobProgress.id === id"
        class="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
      >
        <Loader2 class="size-4 animate-spin" aria-hidden="true" />
        <span role="status" aria-live="polite">{{ library.jobProgress.label }}</span>
        <span class="font-mono tabular-nums">· {{ library.jobElapsed }}</span>
      </div>

      <div class="grid gap-4 md:grid-cols-[9rem_1fr]">
        <nav class="flex flex-row gap-2 md:flex-col" aria-label="Recording sections">
          <Button
            v-for="item in panes"
            :key="item.id"
            class="justify-start"
            :variant="pane === item.id ? 'default' : 'outline'"
            @click="pane = item.id"
          >
            {{ item.label }}
          </Button>
        </nav>
        <section class="glass min-w-0 p-5">
          <PlaybackPanel
            v-if="pane === 'playback'"
            ref="playback"
            :audio-url="library.detail.audioUrl"
            @unplayable="onUnplayable"
          />
          <TranscriptPanel
            v-else-if="pane === 'transcript'"
            ref="transcriptPanel"
            :transcript="library.detail.transcript"
            :speakers="library.detail.meta.speakers"
            :busy="library.busy"
            :can-transcribe="settings.canTranscribe"
            :voice-gate="settings.voiceGate"
            @transcribe="library.transcribe(id)"
            @seek="onTranscriptSeek"
          />
          <SummaryPanel
            v-else
            :recording-id="id"
            :summary="library.detail.summary"
            :transcript="library.detail.transcript"
            :speakers="library.detail.meta.speakers"
            :has-transcript="library.detail.hasTranscript"
            :busy="library.busy"
            :can-summarize="settings.canSummarize"
            :ai-gate="settings.aiGate"
            @summarize="library.summarize(id)"
          />
        </section>
      </div>
    </template>
  </AppShell>
</template>
