<script setup lang="ts">
import { ChevronDown, ChevronUp, Search, X } from 'lucide-vue-next'
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import type { RecordingMetaView, TranscriptView } from '../../electron/shared/ipc-contract'
import { Button } from '@/components/ui/button'
import { useVirtualList } from '@/composables/useVirtualList'
import { formatTimestampHms, resolveSpeakerName } from '@/lib/format'
import { BUBBLE_TONE_COUNT, segmentStartMs, speakerLanes } from '@/lib/transcript-bubbles'
import {
  findTranscriptMatches,
  formatMatchCounter,
  normalizeSearchQuery,
  splitHighlightRuns,
  stepMatchIndex
} from '@/lib/transcript-search'

const props = defineProps<{
  transcript: TranscriptView | null
  speakers: RecordingMetaView['speakers']
  busy: boolean
  canTranscribe: boolean
  voiceGate: string | null
}>()

const emit = defineEmits<{
  transcribe: []
  seek: [startMs: number]
}>()

const BUBBLE_TONES = [
  'border-primary/30 bg-primary/10',
  'border-violet-400/25 bg-violet-400/10',
  'border-white/15 bg-white/[0.06]',
  'border-accent-foreground/20 bg-accent'
] as const satisfies readonly string[] & { length: typeof BUBBLE_TONE_COUNT }

const searchInput = useTemplateRef<HTMLInputElement>('searchInput')
const query = ref('')
const activeMatchIndex = ref(0)

const segments = computed(() => props.transcript?.segments ?? [])
const lanes = computed(() => speakerLanes(segments.value.map((segment) => segment.speakerId)))
const hasQuery = computed(() => normalizeSearchQuery(query.value).length > 0)
const matches = computed(() => findTranscriptMatches(segments.value, query.value))
const activeMatch = computed(() => matches.value[activeMatchIndex.value] ?? null)
const counterLabel = computed(() =>
  formatMatchCounter(activeMatchIndex.value, matches.value.length, hasQuery.value)
)

const virtual = useVirtualList({
  count: () => segments.value.length,
  resetKey: () => props.transcript,
  estimatedHeight: 92,
  overscan: 8
})

watch(
  () => [query.value, props.transcript] as const,
  () => {
    activeMatchIndex.value = matches.value.length > 0 ? 0 : -1
    const first = matches.value[0]
    if (first) virtual.scrollToIndex(first.segmentIndex)
  }
)

function stepMatch(delta: 1 | -1): void {
  if (matches.value.length === 0) return
  activeMatchIndex.value = stepMatchIndex(activeMatchIndex.value, matches.value.length, delta)
  const target = matches.value[activeMatchIndex.value]
  if (target) virtual.scrollToIndex(target.segmentIndex)
}

function clearSearch(): void {
  query.value = ''
  activeMatchIndex.value = -1
}

function focusSearch(): void {
  searchInput.value?.focus()
  searchInput.value?.select()
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault()
    stepMatch(event.shiftKey ? -1 : 1)
  } else if (event.key === 'Escape') {
    if (query.value) {
      event.preventDefault()
      clearSearch()
    }
  }
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    if (!props.transcript || segments.value.length === 0) return
    event.preventDefault()
    focusSearch()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onWindowKeydown)
})

defineExpose({ focusSearch })

function sideClass(speakerId: string): string {
  return lanes.value.get(speakerId)?.side === 'end' ? 'justify-end' : 'justify-start'
}

function toneClass(speakerId: string): string {
  const tone = lanes.value.get(speakerId)?.tone ?? 0
  return BUBBLE_TONES[tone] ?? BUBBLE_TONES[0]
}

function activeCharStartFor(segmentIndex: number): number | null {
  const current = activeMatch.value
  if (!current || current.segmentIndex !== segmentIndex) return null
  return current.start
}

function onSeekTimestamp(startSeconds: number): void {
  const startMs = segmentStartMs(startSeconds)
  if (startMs === null) return
  emit('seek', startMs)
}
</script>

<template>
  <section>
    <div v-if="!transcript" class="flex flex-col items-start gap-3">
      <p class="text-sm text-muted-foreground">
        No transcript yet. Diarization labels speakers as Speaker 1, Speaker 2, and so on.
      </p>
      <Button
        :disabled="busy || !canTranscribe"
        :title="canTranscribe ? undefined : (voiceGate ?? undefined)"
        @click="emit('transcribe')"
      >
        {{ busy ? 'Transcribing…' : 'Transcribe' }}
      </Button>
      <p v-if="!canTranscribe && voiceGate" class="text-xs text-muted-foreground">
        {{ voiceGate }}
      </p>
    </div>

    <div v-else class="flex flex-col gap-3">
      <p v-if="segments.length === 0 && transcript.text" class="text-sm leading-6">
        {{ transcript.text }}
      </p>
      <p v-else-if="segments.length === 0" class="text-sm text-muted-foreground">
        Transcript is empty.
      </p>

      <template v-else>
        <div
          class="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5"
        >
          <Search class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref="searchInput"
            v-model="query"
            type="text"
            placeholder="Search this meeting"
            aria-label="Search this meeting"
            class="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            @keydown="onSearchKeydown"
          />
          <button
            v-if="query"
            type="button"
            aria-label="Clear search"
            class="rounded p-1 text-muted-foreground hover:bg-white/10 hover:text-foreground"
            @click="clearSearch"
          >
            <X class="size-3.5" aria-hidden="true" />
          </button>
          <span
            v-if="hasQuery"
            class="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            {{ counterLabel }}
          </span>
          <div class="flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="size-7 p-0"
              aria-label="Previous match"
              :disabled="matches.length === 0"
              @click="stepMatch(-1)"
            >
              <ChevronUp class="size-4" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="size-7 p-0"
              aria-label="Next match"
              :disabled="matches.length === 0"
              @click="stepMatch(1)"
            >
              <ChevronDown class="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div
          :ref="(el) => (virtual.container.value = el as HTMLElement | null)"
          class="max-h-[32rem] overflow-y-auto pr-1"
          @scroll="virtual.onScroll"
        >
          <div
            class="relative w-full"
            :style="{ height: `${virtual.virtualWindow.value.totalHeight}px` }"
          >
            <ul
              class="absolute inset-x-0 top-0 m-0 list-none p-0"
              :style="{ transform: `translateY(${virtual.virtualWindow.value.offsetTop}px)` }"
            >
              <li
                v-for="item in virtual.virtualWindow.value.items"
                :key="item.index"
                :ref="(el) => virtual.measureItem(item.index, el)"
                class="flex pb-3"
                :class="sideClass(segments[item.index]!.speakerId)"
              >
                <div
                  class="max-w-[85%] rounded-2xl border px-3 py-2 text-left"
                  :class="toneClass(segments[item.index]!.speakerId)"
                >
                  <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span class="font-medium text-foreground/85">
                      {{
                        resolveSpeakerName(
                          segments[item.index]!.speakerId,
                          segments[item.index]!.speakerLabel,
                          speakers
                        )
                      }}
                    </span>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      class="rounded px-1 py-0.5 font-mono text-xs tabular-nums text-primary hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      :aria-label="`Jump to ${formatTimestampHms(segments[item.index]!.start)}`"
                      @click="onSeekTimestamp(segments[item.index]!.start)"
                    >
                      {{ formatTimestampHms(segments[item.index]!.start) }}
                    </button>
                  </div>
                  <p class="mt-1 text-sm leading-relaxed">
                    <template
                      v-for="(run, runIndex) in splitHighlightRuns(
                        segments[item.index]!.text,
                        query,
                        activeCharStartFor(item.index)
                      )"
                      :key="runIndex"
                    >
                      <mark
                        v-if="run.match"
                        class="rounded-sm px-0.5"
                        :class="
                          run.active
                            ? 'bg-amber-400/55 text-foreground ring-1 ring-amber-300/80'
                            : 'bg-yellow-300/35 text-foreground'
                        "
                        >{{ run.text }}</mark
                      >
                      <template v-else>{{ run.text }}</template>
                    </template>
                  </p>
                </div>
              </li>
            </ul>
          </div>
        </div>
      </template>

      <details v-if="segments.length > 0 && transcript.text" class="border-t pt-4 text-sm">
        <summary class="cursor-pointer text-muted-foreground">Full text</summary>
        <p class="mt-3 leading-6">{{ transcript.text }}</p>
      </details>
    </div>
  </section>
</template>
