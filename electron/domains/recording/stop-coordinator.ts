import type { RecordingStopResult } from '../../shared/ipc-contract'
import type { DiagnosticsLogger } from '../diagnostics/logger'
import { redactLogText } from '../diagnostics/redact'

export interface StoppableController {
  stop(): Promise<RecordingStopResult>
}

export interface RecordingHooks {
  afterSaved?: (id: string) => Promise<void>
  afterTranscript?: (id: string) => void
  afterSummary?: (id: string) => void
  afterSpeakers?: (id: string) => void
  afterDelete?: (id: string) => void
  logger?: Pick<DiagnosticsLogger, 'warn'>
}

const inflightStops = new WeakMap<StoppableController, Promise<RecordingStopResult>>()

/**
 * Unified graceful stop helper shared by IPC, Tray, Calendar, silence auto-stop,
 * powerMonitor, and before-quit so hooks.afterSaved always runs once per stop.
 */
export function stopRecording(
  controller: StoppableController,
  hooks: RecordingHooks
): Promise<RecordingStopResult> {
  const existing = inflightStops.get(controller)
  if (existing) return existing
  const job = (async () => {
    const result = await controller.stop()
    await runAfterSavedHook(hooks, result.id)
    return result
  })().finally(() => {
    inflightStops.delete(controller)
  })
  inflightStops.set(controller, job)
  return job
}

export async function runAfterSavedHook(hooks: RecordingHooks, id: string): Promise<void> {
  try {
    await hooks.afterSaved?.(id)
  } catch (error) {
    const raw = error instanceof Error ? error.message : 'Upload failed.'
    const redacted = redactLogText(raw)
    if (hooks.logger) {
      hooks.logger.warn('recording', `afterSaved hook failed: ${redacted}`, { recordingId: id })
    } else {
      console.warn(redacted)
    }
  }
}
