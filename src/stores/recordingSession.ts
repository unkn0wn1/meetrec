import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type {
  AudioChannels,
  CaptureDeviceList,
  CaptureDeviceSelection,
  CaptureMode,
  RecordingLevels,
  RecordingPhase
} from '../../electron/shared/ipc-contract'
import { formatDuration } from '../../electron/capture/duration'
import { useMeetrec } from '@/composables/useMeetrec'
import {
  advanceSilenceWarnings,
  initialSilenceWarningState,
  type SilenceWarningState
} from '@/lib/recording-meters'

export const useRecordingSessionStore = defineStore('recordingSession', () => {
  const phase = ref<RecordingPhase>('idle')
  const outPath = ref<string | null>(null)
  const startedAt = ref<string | null>(null)
  const captureMode = ref<CaptureMode | null>(null)
  const audioChannels = ref<AudioChannels | null>(null)
  const note = ref<string | null>(null)
  const error = ref<string | null>(null)
  const captureSupported = ref(true)
  const unsupportedReason = ref<string | null>(null)
  const busy = ref(false)
  const elapsedLabel = ref('00:00:00')
  const micRms = ref(0)
  const sysRms = ref(0)
  const warningState = ref<SilenceWarningState>(initialSilenceWarningState())
  const devices = ref<CaptureDeviceList | null>(null)
  const devicesLoading = ref(false)
  let ticker: ReturnType<typeof setInterval> | null = null

  const isRecording = computed(() => phase.value === 'recording')
  const isStopping = computed(() => phase.value === 'stopping')
  const isFinalizing = computed(() => phase.value === 'finalizing')
  const isSaving = computed(() => phase.value === 'stopping' || phase.value === 'finalizing')
  const hasMeetingTrack = computed(
    () => captureMode.value === 'mix' || audioChannels.value === 'dual-track'
  )
  const micWarning = computed(() => warningState.value.micWarning)
  const meetingWarning = computed(() => warningState.value.meetingWarning)

  function resetLevelsAndWarnings(): void {
    micRms.value = 0
    sysRms.value = 0
    warningState.value = initialSilenceWarningState()
  }

  function updateWarnings(nowMs = Date.now()): void {
    warningState.value = advanceSilenceWarnings(warningState.value, {
      nowMs,
      isRecording: phase.value === 'recording',
      hasMeetingTrack: hasMeetingTrack.value,
      micRms: micRms.value,
      sysRms: sysRms.value
    })
  }

  function applyLevels(levels: RecordingLevels): void {
    micRms.value = levels.micRms
    sysRms.value = levels.sysRms
    if (phase.value === 'recording') {
      updateWarnings()
    }
  }

  function applyStatus(status: {
    phase: RecordingPhase
    outPath: string | null
    startedAt: string | null
    captureMode: CaptureMode | null
    audioChannels?: AudioChannels | null
    note: string | null
    error?: string | null
    captureSupported: boolean
    unsupportedReason: string | null
  }): void {
    const wasRecording = phase.value === 'recording'
    phase.value = status.phase
    outPath.value = status.outPath
    startedAt.value = status.startedAt
    captureMode.value = status.captureMode
    audioChannels.value = status.audioChannels ?? null
    note.value = status.note
    if (status.error) error.value = status.error
    else if (status.phase === 'recording') error.value = null
    captureSupported.value = status.captureSupported
    unsupportedReason.value = status.unsupportedReason
    if (status.phase !== 'recording' && wasRecording) {
      resetLevelsAndWarnings()
    } else if (status.phase === 'recording' && !wasRecording) {
      warningState.value = initialSilenceWarningState()
    }
  }

  function clearError(): void {
    error.value = null
  }

  function tick(): void {
    if (!startedAt.value) {
      elapsedLabel.value = '00:00:00'
      return
    }
    const started = Date.parse(startedAt.value)
    elapsedLabel.value = formatDuration(Date.now() - started)
    if (phase.value === 'recording') {
      updateWarnings()
    }
  }

  function startTicker(): void {
    stopTicker()
    tick()
    ticker = setInterval(tick, 500)
  }

  function stopTicker(): void {
    if (ticker) {
      clearInterval(ticker)
      ticker = null
    }
  }

  if (typeof window !== 'undefined' && window.meetrec) {
    window.meetrec.recording.onChanged((status) => {
      applyStatus(status)
      if (status.phase === 'recording') startTicker()
      else stopTicker()
    })
    window.meetrec.recording.onLevels?.((levels) => {
      applyLevels(levels)
    })
  }

  async function refresh(): Promise<void> {
    const status = await useMeetrec().recording.status()
    applyStatus(status)
    if (status.phase === 'recording') startTicker()
    else {
      stopTicker()
      elapsedLabel.value = '00:00:00'
    }
  }

  async function refreshDevices(): Promise<void> {
    if (!captureSupported.value || devicesLoading.value) return
    devicesLoading.value = true
    try {
      devices.value = await useMeetrec().recording.listDevices()
    } catch {
      // Leave previous list intact when device enumeration is unavailable.
    } finally {
      devicesLoading.value = false
    }
  }

  async function startProbe(selection?: Partial<CaptureDeviceSelection>): Promise<void> {
    if (!captureSupported.value || phase.value !== 'idle') return
    try {
      await useMeetrec().recording.startProbe(selection)
    } catch {
      // Best-effort meter preview while idle.
    }
  }

  async function stopProbe(): Promise<void> {
    try {
      await useMeetrec().recording.stopProbe()
    } catch {
      // ignore probe teardown errors
    }
    if (phase.value !== 'recording') {
      micRms.value = 0
      sysRms.value = 0
    }
  }

  async function start(): Promise<void> {
    if (!captureSupported.value) {
      error.value = unsupportedReason.value ?? 'Capture is not available on this platform.'
      return
    }
    busy.value = true
    error.value = null
    try {
      const result = await useMeetrec().recording.start()
      phase.value = 'recording'
      outPath.value = result.outPath
      captureMode.value = result.captureMode
      audioChannels.value = result.audioChannels ?? null
      note.value = result.note
      startedAt.value = new Date().toISOString()
      warningState.value = initialSilenceWarningState()
      startTicker()
    } catch (caught) {
      error.value = messageFrom(caught)
    } finally {
      busy.value = false
    }
  }

  async function stop(): Promise<void> {
    busy.value = true
    error.value = null
    try {
      const result = await useMeetrec().recording.stop()
      stopTicker()
      resetLevelsAndWarnings()
      phase.value = 'idle'
      outPath.value = result.outPath
      captureMode.value = result.captureMode
      startedAt.value = null
      elapsedLabel.value = formatDuration(result.durationMs)
    } catch (caught) {
      error.value = messageFrom(caught)
    } finally {
      busy.value = false
    }
  }

  return {
    phase,
    outPath,
    startedAt,
    captureMode,
    audioChannels,
    note,
    error,
    captureSupported,
    unsupportedReason,
    busy,
    elapsedLabel,
    micRms,
    sysRms,
    micWarning,
    meetingWarning,
    hasMeetingTrack,
    devices,
    devicesLoading,
    isRecording,
    isStopping,
    isFinalizing,
    isSaving,
    clearError,
    refresh,
    refreshDevices,
    startProbe,
    stopProbe,
    start,
    stop
  }
})

function messageFrom(caught: unknown): string {
  if (caught instanceof Error) return caught.message
  return 'Something went wrong.'
}
