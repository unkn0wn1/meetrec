import { describe, expect, it, vi } from 'vitest'
import {
  createQuitGuard,
  DEFAULT_QUIT_STOP_TIMEOUT_MS,
  QUIT_TIMEOUT_NOTICE,
  runBoundedStop
} from './quit-guard'

describe('quit guard', () => {
  it('uses a 60s default quit stop timeout', () => {
    expect(DEFAULT_QUIT_STOP_TIMEOUT_MS).toBe(60_000)
  })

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

  it('keeps the process alive on timeout, notifies the user, and quits once the save finishes', async () => {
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
    const onTimeout = vi.fn()
    const guard = createQuitGuard({
      isRecordingActive: () => recording,
      stopRecording,
      onCleanup: cleanup,
      requestQuit,
      onTimeout,
      timeoutMs: 15
    })

    const prevent = vi.fn()
    expect(guard.onBeforeQuit(prevent)).toBe(false)
    expect(prevent).toHaveBeenCalledOnce()

    await vi.waitFor(() => expect(onTimeout).toHaveBeenCalledWith(QUIT_TIMEOUT_NOTICE))
    expect(requestQuit).not.toHaveBeenCalled()
    expect(cleanup).not.toHaveBeenCalled()
    expect(guard.isQuitting()).toBe(false)

    // Save finishes after timeout: quit proceeds cleanly without cutting off the encode.
    releaseStop()
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledOnce())
    expect(guard.onBeforeQuit(vi.fn())).toBe(true)
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('allows a second explicit Quit click to force-quit after a save timeout', async () => {
    const neverStop = vi.fn(() => new Promise<void>(() => undefined))
    const cleanup = vi.fn()
    const requestQuit = vi.fn()
    const onTimeout = vi.fn()
    const guard = createQuitGuard({
      isRecordingActive: () => true,
      stopRecording: neverStop,
      onCleanup: cleanup,
      requestQuit,
      onTimeout,
      timeoutMs: 15
    })

    const preventFirst = vi.fn()
    expect(guard.onBeforeQuit(preventFirst)).toBe(false)
    expect(preventFirst).toHaveBeenCalledOnce()

    await vi.waitFor(() => expect(onTimeout).toHaveBeenCalledWith(QUIT_TIMEOUT_NOTICE))
    expect(requestQuit).not.toHaveBeenCalled()

    // Second explicit Quit while timed out escapes immediately.
    const preventSecond = vi.fn()
    expect(guard.onBeforeQuit(preventSecond)).toBe(true)
    expect(preventSecond).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(guard.isQuitting()).toBe(true)
  })

  it('bounds stop wait in runBoundedStop', async () => {
    const never = (): Promise<void> => new Promise(() => undefined)
    const outcome = await runBoundedStop(never, 20)
    expect(outcome).toBe('timed-out')
  })
})
