<script setup lang="ts">
import { FolderOpen, FileDown } from 'lucide-vue-next'
import { ref } from 'vue'
import { Button } from '@/components/ui/button'
import { useMeetrec } from '@/composables/useMeetrec'
import { messageFrom } from '@/lib/errors'

const saving = ref(false)
const savedPath = ref<string | null>(null)
const error = ref<string | null>(null)

async function saveDiagnostics(): Promise<void> {
  saving.value = true
  error.value = null
  try {
    const result = await useMeetrec().diagnostics.export()
    if (!result.canceled && result.savedPath) {
      savedPath.value = result.savedPath
    }
  } catch (caught) {
    error.value = messageFrom(caught, 'Could not save diagnostics file.')
  } finally {
    saving.value = false
  }
}

async function showInFolder(): Promise<void> {
  error.value = null
  try {
    await useMeetrec().diagnostics.showInFolder()
  } catch (caught) {
    error.value = messageFrom(caught, 'Could not open folder.')
  }
}
</script>

<template>
  <section class="flex flex-col gap-4">
    <div>
      <h2 class="text-lg font-semibold tracking-tight">Something not working?</h2>
      <p class="mt-1 text-sm text-muted-foreground">
        Save a file for your IT team. It contains app logs, not your recordings or transcripts.
      </p>
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <Button type="button" variant="outline" :disabled="saving" @click="saveDiagnostics">
        <FileDown class="size-4" aria-hidden="true" />
        {{ saving ? 'Saving…' : 'Save diagnostics file' }}
      </Button>
    </div>

    <div
      v-if="savedPath"
      class="flex flex-col items-start gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-3 text-sm"
      role="status"
    >
      <p class="text-xs font-medium text-muted-foreground">Saved diagnostics file</p>
      <p class="break-all font-mono text-xs text-foreground">{{ savedPath }}</p>
      <Button type="button" variant="ghost" size="sm" class="h-8 px-2.5" @click="showInFolder">
        <FolderOpen class="size-4" aria-hidden="true" />
        Show in folder
      </Button>
    </div>

    <p v-if="error" class="text-sm text-destructive" role="alert">{{ error }}</p>
  </section>
</template>
