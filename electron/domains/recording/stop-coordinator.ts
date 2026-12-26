import type { RecordingStopResult } from '../../shared/ipc-contract'

export interface StoppableController {
  stop(): Promise<RecordingStopResult>
}

export interface RecordingHooks {
  afterSaved?: (id: string) => Promise<void>
  afterTranscript?: (id: string) => void
  afterSummary?: (id: string) => void
  afterSpeakers?: (id: string) => void
  afterDelete?: (id: string) => void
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
    const message = error instanceof Error ? error.message : 'Upload failed.'
    console.warn(message)
  }
}
