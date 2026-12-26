import { parseDestination, type RecordingDestination } from '../../shared/destination'
import {
  SILENCE_AUTO_STOP_SECONDS_DEFAULT,
  SILENCE_AUTO_STOP_SECONDS_MAX,
  SILENCE_AUTO_STOP_SECONDS_MIN
} from '../../shared/ipc-contract'

export interface GeneralPrefs {
  destination: RecordingDestination
  autoRecord: boolean
  silenceAutoStop: boolean
  silenceAutoStopSeconds: number
  onboardingCompleted: boolean
  showConsentReminder: boolean
  trayNoticeShown: boolean
}

export interface ParsedGeneralPrefs extends GeneralPrefs {
  legacy: boolean
}

export function clampSilenceSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SILENCE_AUTO_STOP_SECONDS_DEFAULT
  const rounded = Math.round(value)
  if (rounded < SILENCE_AUTO_STOP_SECONDS_MIN) return SILENCE_AUTO_STOP_SECONDS_MIN
  if (rounded > SILENCE_AUTO_STOP_SECONDS_MAX) return SILENCE_AUTO_STOP_SECONDS_MAX
  return rounded
}

export function parseGeneralPrefs(record: Record<string, unknown>): ParsedGeneralPrefs {
  const destination = parseDestination(record.destination)
  const autoRecord = record.autoRecord === true
  const onboardingCompleted = record.onboardingCompleted === true
  const showConsentReminder = record.showConsentReminder !== false
  const trayNoticeShown = record.trayNoticeShown === true
  const silence = silencePrefs(record)
  return {
    destination,
    autoRecord,
    silenceAutoStop: silence.enabled,
    silenceAutoStopSeconds: silence.seconds,
    onboardingCompleted,
    showConsentReminder,
    trayNoticeShown,
    legacy:
      (record.destination !== undefined && record.destination !== destination) ||
      (record.autoRecord !== undefined && typeof record.autoRecord !== 'boolean') ||
      (record.onboardingCompleted !== undefined &&
        typeof record.onboardingCompleted !== 'boolean') ||
      (record.showConsentReminder !== undefined &&
        typeof record.showConsentReminder !== 'boolean') ||
      (record.trayNoticeShown !== undefined && typeof record.trayNoticeShown !== 'boolean') ||
      silence.legacy
  }
}

function silencePrefs(record: Record<string, unknown>): {
  enabled: boolean
  seconds: number
  legacy: boolean
} {
  const enabledRaw = record.silenceAutoStop
  const secondsRaw = record.silenceAutoStopSeconds
  const seconds = clampSilenceSeconds(secondsRaw)
  const secondsLegacy = secondsRaw !== undefined && !silenceSecondsMatch(secondsRaw, seconds)
  return {
    enabled: enabledRaw === true,
    seconds,
    legacy: (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') || secondsLegacy
  }
}

function silenceSecondsMatch(value: unknown, seconds: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value === seconds
}
