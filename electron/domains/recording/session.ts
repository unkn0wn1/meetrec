import type { CaptureMode, RecordingPhase, RecordingStatus } from '../../shared/ipc-contract'

export interface ActiveSession {
  id: string
  outPath: string
  startedAtMs: number
  captureMode: CaptureMode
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
    outPath: session.outPath,
    startedAt: new Date(session.startedAtMs).toISOString(),
    captureMode: session.captureMode,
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
