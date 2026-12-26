<script setup lang="ts">
import { Info } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'

defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  dismiss: []
}>()
</script>

<template>
  <div
    v-if="visible"
    class="flex items-center justify-between gap-3 rounded-lg border border-slate-400/25 bg-slate-500/15 px-3.5 py-2 text-sm text-slate-200"
    role="status"
    aria-live="polite"
  >
    <div class="flex items-center gap-2.5">
      <Info class="size-4 shrink-0 text-slate-300" aria-hidden="true" />
      <span>Recording. Let everyone know, and stop if anyone objects.</span>
    </div>
    <Button
      type="button"
      variant="ghost"
      size="sm"
      class="h-7 shrink-0 px-2.5 text-xs font-medium text-slate-100 hover:bg-slate-400/20 hover:text-white"
      @click="emit('dismiss')"
    >
      Got it
    </Button>
  </div>
</template>
