import type { CaptureDeviceSelection } from '../../shared/capture-contract'

export type CaptureDevicePrefs = CaptureDeviceSelection

export function defaultCaptureDevicePrefs(): CaptureDevicePrefs {
  return { micId: null, renderId: null }
}

export function normalizeDeviceId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export function parseCaptureDevicePrefs(value: unknown): {
  prefs: CaptureDevicePrefs
  legacy: boolean
} {
  if (value === undefined) {
    return { prefs: defaultCaptureDevicePrefs(), legacy: false }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { prefs: defaultCaptureDevicePrefs(), legacy: true }
  }
  const record = value as Record<string, unknown>
  const micId = normalizeDeviceId(record.micId)
  const renderId = normalizeDeviceId(record.renderId)
  const micLegacy = record.micId !== undefined && record.micId !== micId
  const renderLegacy = record.renderId !== undefined && record.renderId !== renderId
  return {
    prefs: { micId, renderId },
    legacy: micLegacy || renderLegacy
  }
}

export function sanitizeCaptureDeviceSelection(input: unknown): CaptureDevicePrefs | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  if (record.micId !== null && record.micId !== undefined && typeof record.micId !== 'string') {
    return null
  }
  if (
    record.renderId !== null &&
    record.renderId !== undefined &&
    typeof record.renderId !== 'string'
  ) {
    return null
  }
  return {
    micId: normalizeDeviceId(record.micId),
    renderId: normalizeDeviceId(record.renderId)
  }
}
