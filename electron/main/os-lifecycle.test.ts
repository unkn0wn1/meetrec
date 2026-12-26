import { describe, expect, it, vi } from 'vitest'
import { createOsLifecycleCoordinator } from './os-lifecycle'

describe('OS lifecycle coordinator', () => {
  it('prevents default on shutdown while active, flushes once, and then requests quit', async () => {
    let active = true
    let releaseFlush!: () => void
    const flushActiveRecording = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseFlush = () => {
            active = false
            resolve()
          }
        })
    )
    const onReadyToQuit = vi.fn()
    const preventDefault = vi.fn()
    const coordinator = createOsLifecycleCoordinator({
      isRecordingActive: () => active,
      flushActiveRecording,
      onReadyToQuit,
      shutdownTimeoutMs: 5000
    })

    const pending = coordinator.onShutdown(preventDefault)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(flushActiveRecording).toHaveBeenCalledOnce()
    expect(onReadyToQuit).not.toHaveBeenCalled()

    releaseFlush()
    await pending
    expect(onReadyToQuit).toHaveBeenCalledOnce()
  })

  it('deduplicates query-session-end across multiple windows and session-end last-chance flush', async () => {
    let active = true
    let releaseFlush!: () => void
    const flushActiveRecording = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseFlush = () => {
            active = false
            resolve()
          }
        })
    )
    const onReadyToQuit = vi.fn()
    const coordinator = createOsLifecycleCoordinator({
      isRecordingActive: () => active,
      flushActiveRecording,
      onReadyToQuit,
      shutdownTimeoutMs: 5000
    })

    const preventMain = vi.fn()
    const preventPrompt = vi.fn()
    const mainDone = coordinator.onQuerySessionEnd(preventMain)
    const promptDone = coordinator.onQuerySessionEnd(preventPrompt)
    const sessionEndDone = coordinator.onSessionEnd()

    expect(preventMain).toHaveBeenCalledOnce()
    expect(preventPrompt).toHaveBeenCalledOnce()
    expect(flushActiveRecording).toHaveBeenCalledOnce()

    releaseFlush()
    await Promise.all([mainDone, promptDone, sessionEndDone])
    expect(onReadyToQuit).toHaveBeenCalledOnce()
  })

  it('awaits active flush on suspend (including starting/finalizing states) and ignores idle', async () => {
    let active = false
    const flushActiveRecording = vi.fn(async () => undefined)
    const onReadyToQuit = vi.fn()
    const coordinator = createOsLifecycleCoordinator({
      isRecordingActive: () => active,
      flushActiveRecording,
      onReadyToQuit
    })

    await coordinator.onSuspend()
    expect(flushActiveRecording).not.toHaveBeenCalled()

    active = true
    await coordinator.onSuspend()
    expect(flushActiveRecording).toHaveBeenCalledOnce()
    expect(onReadyToQuit).not.toHaveBeenCalled()
  })

  it('does not prevent shutdown when idle', async () => {
    const preventDefault = vi.fn()
    const onReadyToQuit = vi.fn()
    const coordinator = createOsLifecycleCoordinator({
      isRecordingActive: () => false,
      flushActiveRecording: vi.fn(async () => undefined),
      onReadyToQuit
    })

    await coordinator.onShutdown(preventDefault)
    await coordinator.onQuerySessionEnd(preventDefault)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(onReadyToQuit).not.toHaveBeenCalled()
  })
})
