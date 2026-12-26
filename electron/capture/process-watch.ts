import type { ChildProcess } from 'node:child_process'
import type { CaptureExitEvent } from './types'

/** Wait briefly after spawn to catch immediate startup failures without leaking listeners. */
export function waitForStart(child: ChildProcess, graceMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      child.removeListener('exit', onFail)
      child.removeListener('error', onFail)
    }
    const onFail = (): void => {
      cleanup()
      resolve(true)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve(false)
    }, graceMs)
    child.once('exit', onFail)
    child.once('error', onFail)
  })
}

/**
 * Monitor a running capture child process after startup until intentional stop.
 * Returns a detach function that suppresses the callback before stopping.
 */
export function attachExitMonitor(
  child: ChildProcess,
  getStderr: () => string,
  onUnexpectedExit: (event: CaptureExitEvent) => void
): () => void {
  let active = true

  const detach = (): void => {
    active = false
    child.removeListener('exit', onExit)
    child.removeListener('error', onError)
  }

  const notify = (
    code: number | null,
    signal: NodeJS.Signals | null,
    errorMessage?: string
  ): void => {
    if (!active) return
    detach()
    const detail = getStderr().trim()
    const reason =
      detail ||
      errorMessage ||
      (signal
        ? `ffmpeg exited with signal ${signal}`
        : `ffmpeg exited with code ${code ?? 'unknown'}`)
    onUnexpectedExit({
      reason,
      exitedAtMs: Date.now(),
      code,
      signal
    })
  }

  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    notify(code, signal)
  }

  const onError = (error: Error): void => {
    notify(null, null, error.message)
  }

  child.once('exit', onExit)
  child.once('error', onError)
  return detach
}
