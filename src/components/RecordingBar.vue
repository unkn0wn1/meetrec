<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CaptureDeviceList, CaptureDeviceSelection } from '../../electron/shared/ipc-contract'
import DevicePickerPopover from '@/components/DevicePickerPopover.vue'
import { Button } from '@/components/ui/button'
import { rmsToMeterPercent } from '@/lib/recording-meters'

const props = defineProps<{
  elapsedLabel: string
  isRecording: boolean
  isSaving: boolean
  busy: boolean
  captureSupported: boolean
  micRms: number
  sysRms: number
  micWarning: boolean
  meetingWarning: boolean
  isMicOnly: boolean
  devices: CaptureDeviceList | null
  micId: string | null
  renderId: string | null
}>()

const emit = defineEmits<{
  start: []
  stop: []
  selectDevices: [selection: CaptureDeviceSelection]
  pickerOpened: []
}>()

const pickerOpen = ref(false)

const micPercent = computed(() => rmsToMeterPercent(props.micRms))
const meetingPercent = computed(() => (props.isMicOnly ? 0 : rmsToMeterPercent(props.sysRms)))

function onPickerOpenChange(next: boolean): void {
  pickerOpen.value = next
  if (next) emit('pickerOpened')
}

function openMicPicker(): void {
  pickerOpen.value = true
  emit('pickerOpened')
}
</script>

<template>
  <div class="flex w-full flex-col gap-2">
    <section class="glass flex h-14 w-full items-center gap-5 px-4" aria-label="Recording controls">
      <div class="flex shrink-0 items-center gap-2.5">
        <span
          class="h-2.5 w-2.5 shrink-0 rounded-full"
          :class="isRecording ? 'animate-pulse bg-red-500' : 'bg-white/25'"
          aria-hidden="true"
        />
        <span class="font-mono text-[20px] font-semibold leading-none tabular-nums">
          {{ elapsedLabel }}
        </span>
      </div>

      <div class="flex shrink-0 flex-col gap-1" aria-label="Audio levels">
        <div class="flex items-center gap-2">
          <span class="w-12 shrink-0 text-xs leading-none text-muted-foreground">You</span>
          <div class="h-[6px] w-[120px] overflow-hidden rounded-full bg-white/15">
            <div
              class="h-full rounded-full transition-[width] duration-100"
              :class="micWarning ? 'bg-amber-400' : 'bg-emerald-500'"
              :style="{ width: `${micPercent}%` }"
            />
          </div>
        </div>
        <div class="flex items-center gap-2" :class="{ 'opacity-45': isMicOnly }">
          <span class="w-12 shrink-0 text-xs leading-none text-muted-foreground">Meeting</span>
          <div class="h-[6px] w-[120px] overflow-hidden rounded-full bg-white/15">
            <div
              class="h-full rounded-full bg-emerald-500 transition-[width] duration-100"
              :style="{ width: `${meetingPercent}%` }"
            />
          </div>
        </div>
      </div>

      <div class="ml-auto flex shrink-0 items-center gap-2.5">
        <DevicePickerPopover
          :open="pickerOpen"
          :devices="devices"
          :mic-id="micId"
          :render-id="renderId"
          :disabled="!captureSupported"
          :is-recording="isRecording"
          @update:open="onPickerOpenChange"
          @select="emit('selectDevices', $event)"
        />

        <Button
          v-if="!isRecording && !isSaving"
          size="sm"
          :disabled="busy || !captureSupported"
          @click="emit('start')"
        >
          Start
        </Button>
        <Button
          v-else
          size="sm"
          variant="destructive"
          :disabled="busy || isSaving"
          @click="emit('stop')"
        >
          {{ isSaving ? 'Saving…' : 'Stop' }}
        </Button>
      </div>
    </section>

    <div
      v-if="micWarning"
      class="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-sm text-amber-300"
      role="status"
    >
      <span>We can't hear your microphone. Check it isn't muted.</span>
      <button
        type="button"
        class="font-medium text-amber-200 underline underline-offset-4 hover:text-amber-100"
        @click="openMicPicker"
      >
        Choose microphone
      </button>
    </div>

    <p v-if="meetingWarning" class="px-1 text-sm text-muted-foreground" role="status">
      No sound from the meeting yet.
    </p>
  </div>
</template>
