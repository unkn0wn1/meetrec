export const DEFAULT_QUIT_STOP_TIMEOUT_MS = 10_000

export async function runBoundedStop(
  stop: () => Promise<unknown>,
  timeoutMs = DEFAULT_QUIT_STOP_TIMEOUT_MS
): Promise<'completed' | 'timed-out'> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => {
      timer = null
      resolve('timed-out')
    }, timeoutMs)
  })
  let stopPromise: Promise<unknown>
  try {
    stopPromise = Promise.resolve(stop())
  } catch {
    stopPromise = Promise.resolve()
  }
  const work = stopPromise.then(
    () => 'completed' as const,
    () => 'completed' as const
  )
  const outcome = await Promise.race([work, timeout])
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  return outcome
}

export interface QuitGuard {
  /**
   * Invoke from Electron `before-quit`.
   * Returns `false` when quit was prevented to flush an active recording, or `true` when quit can proceed.
   */
  onBeforeQuit(preventDefault: () => void): boolean
  isQuitting(): boolean
  markQuitting(): void
}

export function createQuitGuard(deps: {
  isRecordingActive: () => boolean
  stopRecording: () => Promise<unknown>
  onCleanup: () => void
  requestQuit: () => void
  timeoutMs?: number
}): QuitGuard {
  let quitting = false
  let finalizing = false
  let finalized = false
  let cleanedUp = false

  return {
    onBeforeQuit(preventDefault: () => void): boolean {
      if (!finalized && deps.isRecordingActive()) {
        preventDefault()
        if (!finalizing) {
          finalizing = true
          void runBoundedStop(
            deps.stopRecording,
            deps.timeoutMs ?? DEFAULT_QUIT_STOP_TIMEOUT_MS
          ).finally(() => {
            finalized = true
            finalizing = false
            deps.requestQuit()
          })
        }
        return false
      }
      quitting = true
      if (!cleanedUp) {
        cleanedUp = true
        deps.onCleanup()
      }
      return true
    },
    isQuitting(): boolean {
      return quitting
    },
    markQuitting(): void {
      quitting = true
    }
  }
}
