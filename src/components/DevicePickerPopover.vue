<script setup lang="ts">
import { computed } from 'vue'
import { ChevronDown, Mic } from 'lucide-vue-next'
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import type { CaptureDeviceList, CaptureDeviceSelection } from '../../electron/shared/ipc-contract'
import { formatDefaultDeviceOption } from '@/lib/recording-meters'

const props = defineProps<{
  open: boolean
  devices: CaptureDeviceList | null
  micId: string | null
  renderId: string | null
  disabled?: boolean
  isRecording?: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  select: [selection: CaptureDeviceSelection]
}>()

const platform = computed(() => props.devices?.platform ?? 'win32')
const captureDevices = computed(() => props.devices?.capture ?? [])
const renderDevices = computed(() => props.devices?.render ?? [])

const defaultMicLabel = computed(() =>
  formatDefaultDeviceOption(platform.value, captureDevices.value)
)
const defaultRenderLabel = computed(() =>
  formatDefaultDeviceOption(platform.value, renderDevices.value)
)

function onMicChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  emit('select', { micId: value || null, renderId: props.renderId })
}

function onRenderChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  emit('select', { micId: props.micId, renderId: value || null })
}
</script>

<template>
  <PopoverRoot :open="open" @update:open="emit('update:open', $event)">
    <PopoverTrigger as-child>
      <button
        type="button"
        class="inline-flex h-9 items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-muted-foreground transition-colors hover:border-cyan-400/30 hover:bg-white/[0.08] hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        :disabled="disabled"
        aria-label="Audio devices"
        title="Audio devices"
      >
        <Mic class="h-4 w-4" aria-hidden="true" />
        <ChevronDown class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        align="end"
        :side-offset="8"
        class="z-50 w-80 rounded-xl border border-white/15 bg-card p-4 text-card-foreground shadow-xl outline-none"
      >
        <div class="flex flex-col gap-3">
          <label class="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            <span>Microphone</span>
            <select
              aria-label="Microphone"
              class="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              :value="micId ?? ''"
              @change="onMicChange"
            >
              <option value="">{{ defaultMicLabel }}</option>
              <option v-for="device in captureDevices" :key="device.id" :value="device.id">
                {{ device.name }}
              </option>
            </select>
          </label>

          <label class="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
            <span>Meeting sound from</span>
            <select
              aria-label="Meeting sound from"
              class="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              :value="renderId ?? ''"
              @change="onRenderChange"
            >
              <option value="">{{ defaultRenderLabel }}</option>
              <option v-for="device in renderDevices" :key="device.id" :value="device.id">
                {{ device.name }}
              </option>
            </select>
          </label>

          <p v-if="isRecording" class="text-xs text-muted-foreground">
            Device changes apply on your next recording.
          </p>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
