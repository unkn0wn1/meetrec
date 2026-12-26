<script setup lang="ts">
import { Check } from 'lucide-vue-next'
import { computed } from 'vue'
import type { RecordingMetaView, TranscriptView } from '../../electron/shared/ipc-contract'
import SummaryActionBar from '@/components/SummaryActionBar.vue'
import { Button } from '@/components/ui/button'
import { parseMarkdownBlocks } from '@/lib/markdown-blocks'

const props = defineProps<{
  recordingId: string
  summary: string | null
  transcript: TranscriptView | null
  speakers: RecordingMetaView['speakers']
  hasTranscript: boolean
  busy: boolean
  canSummarize: boolean
  aiGate: string | null
}>()

const emit = defineEmits<{
  summarize: []
}>()

const blocks = computed(() => (props.summary ? parseMarkdownBlocks(props.summary) : []))
</script>

<template>
  <section class="flex min-w-0 flex-col">
    <SummaryActionBar
      :recording-id="recordingId"
      :summary="summary"
      :transcript="transcript"
      :speakers="speakers"
    />

    <div v-if="!summary" class="flex flex-col items-start gap-3">
      <p class="text-sm text-muted-foreground">
        Minutes include an overview, topic, decisions, and action items.
      </p>
      <Button
        :disabled="busy || !hasTranscript || !canSummarize"
        :title="canSummarize ? undefined : (aiGate ?? undefined)"
        @click="emit('summarize')"
      >
        {{ busy ? 'Writing summary…' : 'Generate summary' }}
      </Button>
      <p v-if="!canSummarize && aiGate" class="text-xs text-muted-foreground">{{ aiGate }}</p>
      <p v-else-if="!hasTranscript" class="text-xs text-muted-foreground">Transcribe first.</p>
    </div>

    <article v-else class="max-w-[68ch] text-[15px] leading-[1.6] text-foreground">
      <template v-for="(block, blockIndex) in blocks" :key="blockIndex">
        <h2
          v-if="block.kind === 'h2'"
          class="mt-6 mb-2 text-[13px] font-semibold uppercase tracking-[0.06em] text-muted-foreground first:mt-0"
        >
          {{ block.text }}
        </h2>

        <h3 v-else-if="block.kind === 'h3'" class="mt-4 mb-1.5 text-sm font-semibold">
          {{ block.text }}
        </h3>

        <p v-else-if="block.kind === 'paragraph'" class="my-2 first:mt-0">
          <template v-for="(run, runIndex) in block.runs" :key="runIndex">
            <strong v-if="run.kind === 'bold'" class="font-semibold text-foreground">{{
              run.text
            }}</strong>
            <code
              v-else-if="run.kind === 'code'"
              class="rounded bg-white/10 px-1 py-0.5 font-mono text-[13px]"
              >{{ run.text }}</code
            >
            <template v-else>{{ run.text }}</template>
          </template>
        </p>

        <ol
          v-else-if="block.kind === 'list' && block.ordered"
          class="my-2 flex list-decimal flex-col gap-[6px] pl-5"
        >
          <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
            <template v-for="(run, runIndex) in item" :key="runIndex">
              <strong v-if="run.kind === 'bold'" class="font-semibold text-foreground">{{
                run.text
              }}</strong>
              <code
                v-else-if="run.kind === 'code'"
                class="rounded bg-white/10 px-1 py-0.5 font-mono text-[13px]"
                >{{ run.text }}</code
              >
              <template v-else>{{ run.text }}</template>
            </template>
          </li>
        </ol>

        <ul v-else-if="block.kind === 'list'" class="my-2 flex list-disc flex-col gap-[6px] pl-5">
          <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
            <template v-for="(run, runIndex) in item" :key="runIndex">
              <strong v-if="run.kind === 'bold'" class="font-semibold text-foreground">{{
                run.text
              }}</strong>
              <code
                v-else-if="run.kind === 'code'"
                class="rounded bg-white/10 px-1 py-0.5 font-mono text-[13px]"
                >{{ run.text }}</code
              >
              <template v-else>{{ run.text }}</template>
            </template>
          </li>
        </ul>

        <ul
          v-else-if="block.kind === 'checklist'"
          class="my-2 flex list-none flex-col gap-[6px] pl-0"
        >
          <li
            v-for="(item, itemIndex) in block.items"
            :key="itemIndex"
            class="flex items-start gap-2.5"
          >
            <span
              class="mt-1 flex size-4 shrink-0 items-center justify-center rounded border"
              :class="
                item.checked
                  ? 'border-primary bg-primary/20 text-primary'
                  : 'border-white/25 bg-white/[0.04]'
              "
              aria-hidden="true"
            >
              <Check v-if="item.checked" class="size-3" />
            </span>
            <span class="min-w-0 flex-1">
              <template v-for="(run, runIndex) in item.task" :key="runIndex">
                <strong v-if="run.kind === 'bold'" class="font-semibold text-foreground">{{
                  run.text
                }}</strong>
                <code
                  v-else-if="run.kind === 'code'"
                  class="rounded bg-white/10 px-1 py-0.5 font-mono text-[13px]"
                  >{{ run.text }}</code
                >
                <template v-else>{{ run.text }}</template>
              </template>
              <template v-if="item.owner">
                {{ ' · ' }}<strong class="font-semibold text-foreground">{{ item.owner }}</strong>
              </template>
              <template v-if="item.dueDate">
                {{ ' · ' }}<span class="text-muted-foreground">{{ item.dueDate }}</span>
              </template>
            </span>
          </li>
        </ul>
      </template>
    </article>
  </section>
</template>
