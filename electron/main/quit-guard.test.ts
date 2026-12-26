import { describe, expect, it, vi } from 'vitest'
import { createQuitGuard, runBoundedStop } from './quit-guard'

describe('quit guard', () => {
  it('allows immediate quit when no recording is active', () => {
    const cleanup = vi.fn()
    const requestQuit = vi.fn()
    const stopRecording = vi.fn(async () => undefined)
    const preventDefault = vi.fn()
    const guard = createQuitGuard({
      isRecordingActive: () => false,
      stopRecording,
      onCleanup: cleanup,
      requestQuit
    })

    expect(guard.onBeforeQuit(preventDefault)).toBe(true)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopRecording).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(guard.isQuitting()).toBe(true)
  })

  it('defers quit while recording is active, runs unified stop once, then quits cleanly', async () => {
    let recording = true
    let releaseStop!: () => void
    const stopRecording = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseStop = () => {
            recording = false
            resolve()
          }
        })
    )
    const cleanup = vi.fn()
    const requestQuit = vi.fn()
    const guard = createQuitGuard({
      isRecordingActive: () => recording,
      stopRecording,
      onCleanup: cleanup,
      requestQuit,
      timeoutMs: 5000
    })

    const prevent1 = vi.fn()
    const prevent2 = vi.fn()
    expect(guard.onBeforeQuit(prevent1)).toBe(false)
    expect(guard.onBeforeQuit(prevent2)).toBe(false)
    expect(prevent1).toHaveBeenCalledOnce()
    expect(prevent2).toHaveBeenCalledOnce()
    expect(stopRecording).toHaveBeenCalledOnce()
    expect(cleanup).not.toHaveBeenCalled()

    releaseStop()
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledOnce())

    const prevent3 = vi.fn()
    expect(guard.onBeforeQuit(prevent3)).toBe(true)
    expect(prevent3).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('bounds stop wait so a hanging stop never blocks quit forever', async () => {
    const never = (): Promise<void> => new Promise(() => undefined)
    const outcome = await runBoundedStop(never, 20)
    expect(outcome).toBe('timed-out')
  })
})
