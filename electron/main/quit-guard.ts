export const DEFAULT_QUIT_STOP_TIMEOUT_MS = 60_000
export const QUIT_TIMEOUT_NOTICE = 'Still saving your recording — please wait before quitting'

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
  /** Mark quit ready after an OS shutdown/session-end handler already ran its bounded flush. */
  allowImmediateQuit(): void
  isQuitting(): boolean
  markQuitting(): void
}

export function createQuitGuard(deps: {
  isRecordingActive: () => boolean
  stopRecording: () => Promise<unknown>
  onCleanup: () => void
  requestQuit: () => void
  onTimeout?: (message: string) => void
  timeoutMs?: number
}): QuitGuard {
  let quitting = false
  let finalizing = false
  let finalized = false
  let timedOut = false
  let cleanedUp = false

  const proceedQuit = (): boolean => {
    quitting = true
    finalized = true
    if (!cleanedUp) {
      cleanedUp = true
      deps.onCleanup()
    }
    return true
  }

  return {
    onBeforeQuit(preventDefault: () => void): boolean {
      if (finalized) return proceedQuit()

      // Allow a second explicit Quit click after a save timeout so a hung encoder never traps the user.
      if (timedOut) return proceedQuit()

      if (deps.isRecordingActive() || finalizing) {
        preventDefault()
        if (!finalizing) {
          finalizing = true
          const timeoutMs = deps.timeoutMs ?? DEFAULT_QUIT_STOP_TIMEOUT_MS
          let stopPromise: Promise<unknown>
          try {
            stopPromise = Promise.resolve(deps.stopRecording())
          } catch {
            stopPromise = Promise.resolve()
          }
          const settled = stopPromise.then(
            () => undefined,
            () => undefined
          )
          const timer = setTimeout(() => {
            if (finalized) return
            timedOut = true
            deps.onTimeout?.(QUIT_TIMEOUT_NOTICE)
          }, timeoutMs)

          void settled.finally(() => {
            clearTimeout(timer)
            finalizing = false
            timedOut = false
            if (!finalized) {
              finalized = true
              deps.requestQuit()
            }
          })
        }
        return false
      }
      return proceedQuit()
    },
    allowImmediateQuit(): void {
      finalized = true
      finalizing = false
      timedOut = false
    },
    isQuitting(): boolean {
      return quitting
    },
    markQuitting(): void {
      quitting = true
    }
  }
}
