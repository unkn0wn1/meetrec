import type { CaptureDeviceInfo } from '../../electron/shared/ipc-contract'

export const MIC_SILENCE_WARNING_MS = 15_000
export const MEETING_SILENCE_WARNING_MS = 60_000
export const METER_SILENCE_RMS_THRESHOLD = 0.005

const METER_FLOOR_DB = -55
const METER_CEIL_DB = -3

export interface SilenceWarningState {
  micSilentSinceMs: number | null
  meetingSilentSinceMs: number | null
  micWarning: boolean
  meetingWarning: boolean
}

export function initialSilenceWarningState(): SilenceWarningState {
  return {
    micSilentSinceMs: null,
    meetingSilentSinceMs: null,
    micWarning: false,
    meetingWarning: false
  }
}

/**
 * Pure state machine for inline silence warnings during an active recording:
 * - Mic near zero for 15 s -> `micWarning = true` (clears immediately on signal)
 * - Meeting near zero for 60 s (mix/dual-track only) -> `meetingWarning = true` (clears immediately on signal)
 * Never triggers while idle and never stops recording.
 */
export function advanceSilenceWarnings(
  state: SilenceWarningState,
  input: {
    nowMs: number
    isRecording: boolean
    hasMeetingTrack: boolean
    micRms: number
    sysRms: number
    threshold?: number
  }
): SilenceWarningState {
  if (!input.isRecording) {
    return initialSilenceWarningState()
  }
  const threshold = input.threshold ?? METER_SILENCE_RMS_THRESHOLD

  let micSilentSinceMs = state.micSilentSinceMs
  let micWarning = state.micWarning
  if (input.micRms >= threshold) {
    micSilentSinceMs = null
    micWarning = false
  } else {
    if (micSilentSinceMs === null) micSilentSinceMs = input.nowMs
    micWarning = input.nowMs - micSilentSinceMs >= MIC_SILENCE_WARNING_MS
  }

  let meetingSilentSinceMs = state.meetingSilentSinceMs
  let meetingWarning = state.meetingWarning
  if (!input.hasMeetingTrack) {
    meetingSilentSinceMs = null
    meetingWarning = false
  } else if (input.sysRms >= threshold) {
    meetingSilentSinceMs = null
    meetingWarning = false
  } else {
    if (meetingSilentSinceMs === null) meetingSilentSinceMs = input.nowMs
    meetingWarning = input.nowMs - meetingSilentSinceMs >= MEETING_SILENCE_WARNING_MS
  }

  return {
    micSilentSinceMs,
    meetingSilentSinceMs,
    micWarning,
    meetingWarning
  }
}

/**
 * Map linear normalized RMS `[0, 1]` to a visual bar fill percentage `[0, 100]`
 * using a perceptual dB scale so normal speech sits naturally in the bar.
 */
export function rmsToMeterPercent(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0.0001) return 0
  const db = 20 * Math.log10(Math.min(1, rms))
  if (db <= METER_FLOOR_DB) return 0
  if (db >= METER_CEIL_DB) return 100
  return Math.round(((db - METER_FLOOR_DB) / (METER_CEIL_DB - METER_FLOOR_DB)) * 100)
}

export function platformDisplayName(platform: string): string {
  if (platform === 'win32') return 'Windows'
  if (platform === 'linux') return 'Linux'
  if (platform === 'darwin') return 'macOS'
  return 'System'
}

export function formatDefaultDeviceOption(platform: string, devices: CaptureDeviceInfo[]): string {
  const osName = platformDisplayName(platform)
  const fallback = devices.find((device) => device.isDefault) ?? devices[0]
  if (fallback?.name.trim()) {
    return `Same as ${osName} (${fallback.name.trim()})`
  }
  return `Same as ${osName}`
}
