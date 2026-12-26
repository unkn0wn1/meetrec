import { describe, expect, it, vi } from 'vitest'
import { createAudioProbeController } from './devices'
import type { AudioProbeHandle } from './types'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createAudioProbeController race safety', () => {
  it('immediately stops a late-spawning probe when stop() runs concurrently', async () => {
    const spawnEntered = deferred<void>()
    const spawnGate = deferred<AudioProbeHandle>()
    const lateStop = vi.fn(async () => undefined)
    const controller = createAudioProbeController({
      startPlatformProbe: async () => {
        spawnEntered.resolve()
        return spawnGate.promise
      }
    })

    const startPromise = controller.start({ onLevels: () => undefined }, 'linux')
    await spawnEntered.promise
    // stop() arrives while startPlatformProbe is still awaiting spawn
    await controller.stop()

    spawnGate.resolve({ stop: lateStop })
    const started = await startPromise

    expect(started).toBe(false)
    expect(lateStop).toHaveBeenCalledTimes(1)
    expect(controller.isRunning()).toBe(false)
  })

  it('immediately stops a late-spawning probe when recording starts concurrently', async () => {
    const spawnEntered = deferred<void>()
    const spawnGate = deferred<AudioProbeHandle>()
    const lateStop = vi.fn(async () => undefined)
    let recordingActive = false
    const controller = createAudioProbeController({
      startPlatformProbe: async () => {
        spawnEntered.resolve()
        return spawnGate.promise
      },
      isRecordingActive: () => recordingActive
    })

    const startPromise = controller.start({ onLevels: () => undefined }, 'win32')
    await spawnEntered.promise
    // recording:start begins before probe spawn finishes
    recordingActive = true

    spawnGate.resolve({ stop: lateStop })
    const started = await startPromise

    expect(started).toBe(false)
    expect(lateStop).toHaveBeenCalledTimes(1)
    expect(controller.isRunning()).toBe(false)
  })

  it('replaces an older racing start() with the newer start() without leaking the old probe', async () => {
    const firstEntered = deferred<void>()
    const firstGate = deferred<AudioProbeHandle>()
    const secondEntered = deferred<void>()
    const secondGate = deferred<AudioProbeHandle>()
    const firstStop = vi.fn(async () => undefined)
    const secondStop = vi.fn(async () => undefined)
    let call = 0
    const controller = createAudioProbeController({
      startPlatformProbe: async () => {
        call += 1
        if (call === 1) {
          firstEntered.resolve()
          return firstGate.promise
        }
        secondEntered.resolve()
        return secondGate.promise
      }
    })

    const p1 = controller.start({ onLevels: () => undefined }, 'win32')
    await firstEntered.promise

    const p2 = controller.start({ onLevels: () => undefined }, 'win32')
    await secondEntered.promise

    secondGate.resolve({ stop: secondStop })
    expect(await p2).toBe(true)
    expect(controller.isRunning()).toBe(true)

    // First spawn resolves late -> must be torn down immediately without disturbing second probe.
    firstGate.resolve({ stop: firstStop })
    expect(await p1).toBe(false)
    expect(firstStop).toHaveBeenCalledTimes(1)
    expect(secondStop).not.toHaveBeenCalled()
    expect(controller.isRunning()).toBe(true)

    await controller.stop()
    expect(secondStop).toHaveBeenCalledTimes(1)
    expect(controller.isRunning()).toBe(false)
  })
})
