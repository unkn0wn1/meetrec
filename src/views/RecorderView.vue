<script setup lang="ts">
import { onMounted, onUnmounted, watch } from 'vue'
import type { CaptureDeviceSelection } from '../../electron/shared/ipc-contract'
import AppShell from '@/components/AppShell.vue'
import ConsentReminderStrip from '@/components/ConsentReminderStrip.vue'
import RecordingBar from '@/components/RecordingBar.vue'
import { useConsentReminder } from '@/composables/useConsentReminder'
import { useRecordingSessionStore } from '@/stores/recordingSession'
import { useSettingsStore } from '@/stores/settings'

const session = useRecordingSessionStore()
const settings = useSettingsStore()
const consentReminder = useConsentReminder({
  isRecording: () => session.isRecording,
  enabled: () => settings.showConsentReminder
})

let mounted = false

async function startIdleProbe(selection?: CaptureDeviceSelection): Promise<void> {
  if (!mounted || document.hidden) return
  if (session.phase !== 'idle' || !session.captureSupported) return
  await session.startProbe(
    selection ?? {
      micId: settings.captureMicId,
      renderId: settings.captureRenderId
    }
  )
}

async function initRecorder(): Promise<void> {
  await Promise.all([session.refresh(), settings.refresh()])
  await session.refreshDevices()
  await startIdleProbe()
}

async function onSelectDevices(selection: CaptureDeviceSelection): Promise<void> {
  await settings.setCaptureDevices(selection)
  await startIdleProbe(selection)
}

function onVisibilityChange(): void {
  if (document.hidden) {
    if (session.phase === 'idle') void session.stopProbe()
    return
  }
  void startIdleProbe()
}

// Restart the idle probe cleanly whenever a recording finishes and returns to idle.
watch(
  () => session.phase,
  (next, prev) => {
    if (next === 'idle' && prev && prev !== 'idle') {
      void startIdleProbe()
    }
  }
)

onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', onVisibilityChange)
  void initRecorder()
})

onUnmounted(() => {
  mounted = false
  document.removeEventListener('visibilitychange', onVisibilityChange)
  void session.stopProbe()
})
</script>

<template>
  <AppShell title="Record">
    <div class="flex w-full max-w-2xl flex-col gap-4">
      <div class="flex items-center justify-between gap-3">
        <p class="text-sm text-muted-foreground">
          <template v-if="session.audioChannels === 'dual-track'">
            Mic + system audio (dual-track)
          </template>
          <template v-else-if="session.captureMode === 'mix'">Mic + system audio</template>
          <template v-else-if="session.captureMode === 'mic-only'">Microphone only</template>
          <template v-else>Mic and system audio, saved locally as MP3</template>
        </p>
        <p
          class="rounded-full border px-3 py-1 text-xs font-medium"
          :class="
            session.isRecording
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : 'border-border text-muted-foreground'
          "
          role="status"
        >
          {{
            session.isFinalizing
              ? 'Saving recording...'
              : session.isStopping
                ? 'Stopping…'
                : session.isRecording
                  ? 'Recording'
                  : 'Idle'
          }}
        </p>
      </div>

      <RecordingBar
        :elapsed-label="session.elapsedLabel"
        :is-recording="session.isRecording"
        :is-saving="session.isSaving"
        :busy="session.busy"
        :capture-supported="session.captureSupported"
        :mic-rms="session.micRms"
        :sys-rms="session.sysRms"
        :mic-warning="session.micWarning"
        :meeting-warning="session.meetingWarning"
        :is-mic-only="session.captureMode === 'mic-only'"
        :devices="session.devices"
        :mic-id="settings.captureMicId"
        :render-id="settings.captureRenderId"
        @start="session.start()"
        @stop="session.stop()"
        @select-devices="onSelectDevices"
        @picker-opened="session.refreshDevices()"
      />

      <ConsentReminderStrip
        :visible="consentReminder.visible.value"
        @dismiss="consentReminder.dismiss()"
      />

      <p
        v-if="!session.captureSupported && session.unsupportedReason"
        class="text-sm text-amber-300"
        role="status"
      >
        {{ session.unsupportedReason }}
      </p>
      <p
        v-if="session.note"
        class="rounded-md border border-amber-300/30 bg-amber-300/10 px-3 py-2 text-sm text-amber-300"
        role="status"
      >
        {{ session.note }}
      </p>
      <p v-if="session.error" class="text-sm text-destructive" role="alert">
        {{ session.error }}
      </p>

      <p v-if="session.outPath" class="break-all text-xs text-muted-foreground">
        {{ session.outPath }}
      </p>
    </div>
  </AppShell>
</template>
