<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Check } from 'lucide-vue-next'
import type { CaptureDeviceSelection } from '../../../electron/shared/ipc-contract'
import DevicePickerPopover from '@/components/DevicePickerPopover.vue'
import { Button } from '@/components/ui/button'
import { METER_SILENCE_RMS_THRESHOLD, rmsToMeterPercent } from '@/lib/recording-meters'
import { useRecordingSessionStore } from '@/stores/recordingSession'
import { useSettingsStore } from '@/stores/settings'

const emit = defineEmits<{
  next: []
}>()

const session = useRecordingSessionStore()
const settings = useSettingsStore()

const pickerOpen = ref(false)
const micDetected = ref(false)
const meetingDetected = ref(false)
let mounted = false
let unmounted = false
let probeToken = 0

const micPercent = computed(() => rmsToMeterPercent(session.micRms))
const meetingPercent = computed(() => rmsToMeterPercent(session.sysRms))
const bothDetected = computed(() => micDetected.value && meetingDetected.value)
const nextLabel = computed(() => (bothDetected.value ? 'Next' : 'Next anyway'))

watch(
  () => session.micRms,
  (rms) => {
    if (rms > METER_SILENCE_RMS_THRESHOLD) micDetected.value = true
  },
  { immediate: true }
)

watch(
  () => session.sysRms,
  (rms) => {
    if (rms > METER_SILENCE_RMS_THRESHOLD) meetingDetected.value = true
  },
  { immediate: true }
)

async function startIdleProbe(selection?: CaptureDeviceSelection): Promise<void> {
  if (!mounted || unmounted || document.hidden) return
  if (session.phase !== 'idle' || !session.captureSupported) return
  const token = ++probeToken
  await session.startProbe(
    selection ?? {
      micId: settings.captureMicId,
      renderId: settings.captureRenderId
    }
  )
  if (unmounted || document.hidden) {
    await session.stopProbe()
    return
  }
  if (token !== probeToken) return
}

function stopIdleProbe(): void {
  probeToken += 1
  void session.stopProbe()
}

async function onSelectDevices(selection: CaptureDeviceSelection): Promise<void> {
  const micChanged = selection.micId !== settings.captureMicId
  const renderChanged = selection.renderId !== settings.captureRenderId
  await settings.setCaptureDevices(selection)
  if (micChanged) micDetected.value = false
  if (renderChanged) meetingDetected.value = false
  await startIdleProbe(selection)
}

function onPickerOpenChange(open: boolean): void {
  pickerOpen.value = open
  if (open) void session.refreshDevices()
}

function onVisibilityChange(): void {
  if (document.hidden) {
    if (session.phase === 'idle') stopIdleProbe()
    return
  }
  void startIdleProbe()
}

onMounted(() => {
  mounted = true
  unmounted = false
  document.addEventListener('visibilitychange', onVisibilityChange)
  void (async () => {
    await session.refresh()
    await session.refreshDevices()
    await startIdleProbe()
  })()
})

onUnmounted(() => {
  mounted = false
  unmounted = true
  probeToken += 1
  document.removeEventListener('visibilitychange', onVisibilityChange)
  void session.stopProbe()
})
</script>

<template>
  <div class="flex flex-col gap-5">
    <div>
      <h1 class="text-xl font-semibold tracking-tight text-foreground">Check your sound</h1>
      <p class="mt-1.5 text-sm text-muted-foreground">
        Say a few words. The top bar should move. Play any video to test the bottom one.
      </p>
    </div>

    <div class="flex flex-col gap-4 rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm font-medium text-foreground">You</span>
          <span
            class="inline-flex size-5 items-center justify-center rounded-full transition-colors"
            :class="
              micDetected
                ? 'bg-emerald-500/20 text-emerald-400'
                : 'border border-white/15 text-transparent'
            "
            :aria-label="micDetected ? 'Microphone signal detected' : 'Waiting for microphone'"
            role="status"
          >
            <Check class="size-3.5" aria-hidden="true" />
          </span>
        </div>
        <div class="h-[10px] w-full overflow-hidden rounded-full bg-zinc-700/70">
          <div
            class="h-full rounded-full bg-emerald-500 transition-[width] duration-100"
            :style="{ width: `${micPercent}%` }"
          />
        </div>
      </div>

      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm font-medium text-foreground">Meeting</span>
          <span
            class="inline-flex size-5 items-center justify-center rounded-full transition-colors"
            :class="
              meetingDetected
                ? 'bg-emerald-500/20 text-emerald-400'
                : 'border border-white/15 text-transparent'
            "
            :aria-label="meetingDetected ? 'Meeting sound detected' : 'Waiting for meeting sound'"
            role="status"
          >
            <Check class="size-3.5" aria-hidden="true" />
          </span>
        </div>
        <div class="h-[10px] w-full overflow-hidden rounded-full bg-zinc-700/70">
          <div
            class="h-full rounded-full bg-emerald-500 transition-[width] duration-100"
            :style="{ width: `${meetingPercent}%` }"
          />
        </div>
      </div>
    </div>

    <p
      v-if="!session.captureSupported && session.unsupportedReason"
      class="text-sm text-amber-300"
      role="status"
    >
      {{ session.unsupportedReason }}
    </p>

    <div class="flex items-center justify-between gap-3 pt-2">
      <div class="flex items-center gap-2">
        <DevicePickerPopover
          :open="pickerOpen"
          :devices="session.devices"
          :mic-id="settings.captureMicId"
          :render-id="settings.captureRenderId"
          :disabled="!session.captureSupported"
          @update:open="onPickerOpenChange"
          @select="onSelectDevices"
        />
        <button
          type="button"
          class="text-xs text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
          :disabled="!session.captureSupported"
          @click="onPickerOpenChange(true)"
        >
          Change headset or speakers
        </button>
      </div>

      <Button @click="emit('next')">{{ nextLabel }}</Button>
    </div>
  </div>
</template>
