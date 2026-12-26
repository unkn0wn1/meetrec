<script setup lang="ts">
import { Check, Copy, FileDown, FileText, FolderOpen } from 'lucide-vue-next'
import { onUnmounted, ref } from 'vue'
import type { RecordingMetaView, TranscriptView } from '../../electron/shared/ipc-contract'
import { Button } from '@/components/ui/button'
import { useMeetrec } from '@/composables/useMeetrec'
import { messageFrom } from '@/lib/errors'
import { formatTranscriptForCopy } from '@/lib/format'

const props = defineProps<{
  recordingId: string
  summary: string | null
  transcript: TranscriptView | null
  speakers: RecordingMetaView['speakers']
}>()

const copiedSummary = ref(false)
const copiedTranscript = ref(false)
const exporting = ref(false)
const actionError = ref<string | null>(null)
let summaryTimer: ReturnType<typeof setTimeout> | null = null
let transcriptTimer: ReturnType<typeof setTimeout> | null = null

async function writeClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  throw new Error('Clipboard is not available.')
}

async function copySummary(): Promise<void> {
  if (!props.summary) return
  actionError.value = null
  try {
    await writeClipboard(props.summary)
    copiedSummary.value = true
    if (summaryTimer !== null) clearTimeout(summaryTimer)
    summaryTimer = setTimeout(() => {
      copiedSummary.value = false
      summaryTimer = null
    }, 2000)
  } catch (caught) {
    actionError.value = messageFrom(caught, 'Could not copy summary.')
  }
}

async function copyTranscript(): Promise<void> {
  if (!props.transcript) return
  actionError.value = null
  try {
    const formatted = formatTranscriptForCopy(props.transcript, props.speakers)
    await writeClipboard(formatted)
    copiedTranscript.value = true
    if (transcriptTimer !== null) clearTimeout(transcriptTimer)
    transcriptTimer = setTimeout(() => {
      copiedTranscript.value = false
      transcriptTimer = null
    }, 2000)
  } catch (caught) {
    actionError.value = messageFrom(caught, 'Could not copy transcript.')
  }
}

async function saveAsFile(): Promise<void> {
  if (!props.summary || exporting.value) return
  exporting.value = true
  actionError.value = null
  try {
    await useMeetrec().library.exportSummary(props.recordingId)
  } catch (caught) {
    actionError.value = messageFrom(caught, 'Could not save summary file.')
  } finally {
    exporting.value = false
  }
}

async function showInFolder(): Promise<void> {
  actionError.value = null
  try {
    await useMeetrec().library.showInFolder(props.recordingId)
  } catch (caught) {
    actionError.value = messageFrom(caught, 'Could not open recording folder.')
  }
}

const actionButtonClass =
  'h-7.5 shrink-0 gap-1 whitespace-nowrap rounded-md border-transparent bg-transparent px-1.5 text-xs font-medium text-foreground/90 hover:border-cyan-400/40 hover:bg-white/10 hover:text-foreground'

const reserveLabelClass =
  'inline-grid justify-items-start after:invisible after:pointer-events-none after:col-start-1 after:row-start-1 after:h-0 after:overflow-hidden after:select-none after:content-[attr(data-reserve)]'

onUnmounted(() => {
  if (summaryTimer !== null) clearTimeout(summaryTimer)
  if (transcriptTimer !== null) clearTimeout(transcriptTimer)
})
</script>

<template>
  <div class="sticky top-0 z-10 mb-4 flex min-w-0 flex-col gap-1">
    <div
      class="flex min-h-10 flex-wrap items-center gap-1 rounded-lg border border-white/10 bg-[#171c33]/95 px-1.5 py-1 backdrop-blur-md"
      role="toolbar"
      aria-label="Summary actions"
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        :class="actionButtonClass"
        :disabled="!summary"
        @click="copySummary"
      >
        <Check v-if="copiedSummary" class="size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
        <Copy v-else class="size-3.5 shrink-0" aria-hidden="true" />
        <span :class="reserveLabelClass" data-reserve="Copy summary">
          <span class="col-start-1 row-start-1">{{
            copiedSummary ? 'Copied' : 'Copy summary'
          }}</span>
        </span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        :class="actionButtonClass"
        :disabled="!transcript"
        @click="copyTranscript"
      >
        <Check
          v-if="copiedTranscript"
          class="size-3.5 shrink-0 text-emerald-400"
          aria-hidden="true"
        />
        <FileText v-else class="size-3.5 shrink-0" aria-hidden="true" />
        <span :class="reserveLabelClass" data-reserve="Copy transcript">
          <span class="col-start-1 row-start-1">{{
            copiedTranscript ? 'Copied' : 'Copy transcript'
          }}</span>
        </span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        :class="actionButtonClass"
        :disabled="!summary || exporting"
        @click="saveAsFile"
      >
        <FileDown class="size-3.5 shrink-0" aria-hidden="true" />
        <span>Save as file</span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        :class="actionButtonClass"
        @click="showInFolder"
      >
        <FolderOpen class="size-3.5 shrink-0" aria-hidden="true" />
        <span>Show in folder</span>
      </Button>
    </div>

    <p v-if="actionError" class="px-1 text-xs text-destructive" role="alert">
      {{ actionError }}
    </p>
  </div>
</template>
