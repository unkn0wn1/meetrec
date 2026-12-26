import { runBoundedStop } from './quit-guard'

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000

export interface OsLifecycleCoordinator {
  /** Electron `powerMonitor` `suspend` — flush active capture before sleep. */
  onSuspend(): Promise<void>
  /** Linux/macOS `powerMonitor` `shutdown` — prevent default while active, flush, then quit. */
  onShutdown(preventDefault?: () => void): Promise<void>
  /** Windows `BrowserWindow` `query-session-end` — prevent default while active, flush, then quit. */
  onQuerySessionEnd(preventDefault: () => void): Promise<void>
  /** Windows `BrowserWindow` `session-end` — last-chance best-effort flush. */
  onSessionEnd(): Promise<void>
}

export function createOsLifecycleCoordinator(deps: {
  isRecordingActive: () => boolean
  flushActiveRecording: () => Promise<void>
  onReadyToQuit: () => void
  shutdownTimeoutMs?: number
}): OsLifecycleCoordinator {
  let inFlightFlush: Promise<void> | null = null
  let quitRequested = false

  const flushOnce = (): Promise<void> => {
    if (inFlightFlush) return inFlightFlush
    let started: Promise<void>
    try {
      started = Promise.resolve(deps.flushActiveRecording())
    } catch {
      started = Promise.resolve()
    }
    inFlightFlush = started
      .catch(() => undefined)
      .finally(() => {
        inFlightFlush = null
      })
    return inFlightFlush
  }

  const flushAndQuit = async (preventDefault?: () => void): Promise<void> => {
    if (!deps.isRecordingActive() && !inFlightFlush) return
    preventDefault?.()
    await runBoundedStop(flushOnce, deps.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS)
    if (!quitRequested) {
      quitRequested = true
      deps.onReadyToQuit()
    }
  }

  return {
    async onSuspend(): Promise<void> {
      if (!deps.isRecordingActive() && !inFlightFlush) return
      await flushOnce()
    },
    onShutdown(preventDefault?: () => void): Promise<void> {
      return flushAndQuit(preventDefault)
    },
    onQuerySessionEnd(preventDefault: () => void): Promise<void> {
      return flushAndQuit(preventDefault)
    },
    async onSessionEnd(): Promise<void> {
      if (!deps.isRecordingActive() && !inFlightFlush) return
      await flushOnce()
    }
  }
}
