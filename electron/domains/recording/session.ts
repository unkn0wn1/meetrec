import type {
  AudioChannels,
  CaptureMode,
  RecordingLevels,
  RecordingPhase,
  RecordingStatus
} from '../../shared/ipc-contract'

export const ZERO_LEVELS: RecordingLevels = {
  micRms: 0,
  sysRms: 0,
  micPeak: 0,
  sysPeak: 0,
  writtenSec: 0
}

export function createLevelsThrottle(
  getListener: () => ((levels: RecordingLevels) => void) | null,
  now: () => number,
  intervalMs = 100
): { emit(levels: RecordingLevels): void; reset(): void } {
  let lastEmitMs = 0
  return {
    emit(levels: RecordingLevels): void {
      const listener = getListener()
      if (!listener) return
      const nowMs = now()
      if (nowMs - lastEmitMs < intervalMs) return
      lastEmitMs = nowMs
      listener(levels)
    },
    reset(): void {
      lastEmitMs = 0
      getListener()?.(ZERO_LEVELS)
    }
  }
}

export interface ActiveSession {
  id: string
  outPath: string
  startedAtMs: number
  captureMode: CaptureMode
  audioChannels?: AudioChannels
  note: string | null
}

export function idleStatus(error: string | null = null): RecordingStatus {
  return {
    phase: 'idle',
    outPath: null,
    startedAt: null,
    captureMode: null,
    note: null,
    error,
    captureSupported: true,
    unsupportedReason: null
  }
}

export function statusFromSession(
  session: ActiveSession | null,
  options?: { phase?: RecordingPhase; error?: string | null }
): RecordingStatus {
  const error = options?.error ?? null
  if (!session) {
    if (options?.phase === 'stopping' || options?.phase === 'finalizing') {
      return {
        ...idleStatus(error),
        phase: options.phase
      }
    }
    return idleStatus(error)
  }
  return {
    phase: options?.phase ?? 'recording',
    recordingId: session.id,
    outPath: session.outPath,
    startedAt: new Date(session.startedAtMs).toISOString(),
    captureMode: session.captureMode,
    ...(session.audioChannels ? { audioChannels: session.audioChannels } : {}),
    note: session.note,
    error,
    captureSupported: true,
    unsupportedReason: null
  }
}

/** Overlay OS capture support onto a session status snapshot. */
export function withCaptureSupport(
  status: RecordingStatus,
  support: { supported: boolean; message: string | null }
): RecordingStatus {
  return {
    ...status,
    captureSupported: support.supported,
    unsupportedReason: support.message
  }
}
