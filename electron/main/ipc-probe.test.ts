import { describe, expect, it, vi } from 'vitest'
import { createAudioProbeController } from '../capture/devices'
import type { CaptureDeviceSelection } from '../shared/ipc-contract'
import { startAudioProbeWithSavedDevices } from './ipc'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('startAudioProbeWithSavedDevices race safety', () => {
  it('aborts without starting the probe if stopAudioProbe runs while readSavedDevices is in flight', async () => {
    const savedDevicesGate = deferred<CaptureDeviceSelection>()
    const probeController = createAudioProbeController({
      startPlatformProbe: vi.fn(async () => ({ stop: vi.fn(async () => undefined) }))
    })
    const startProbeSpy = vi.fn(async () => undefined)

    const startCall = startAudioProbeWithSavedDevices({
      rawSelection: undefined,
      isRecordingActive: () => false,
      readSavedDevices: () => savedDevicesGate.promise,
      getGeneration: () => probeController.generation(),
      startProbe: startProbeSpy
    })

    // Hide-to-tray or recording:stopProbe fires while readSavedDevices() is pending.
    await probeController.stop()

    savedDevicesGate.resolve({ micId: 'mic-1', renderId: 'out-1' })
    const started = await startCall

    expect(started).toBe(false)
    expect(startProbeSpy).not.toHaveBeenCalled()
    expect(probeController.isRunning()).toBe(false)
  })

  it('aborts without starting the probe if recording starts while readSavedDevices is in flight', async () => {
    const savedDevicesGate = deferred<CaptureDeviceSelection>()
    const probeController = createAudioProbeController({
      startPlatformProbe: vi.fn(async () => ({ stop: vi.fn(async () => undefined) }))
    })
    const startProbeSpy = vi.fn(async () => undefined)
    let active = false

    const startCall = startAudioProbeWithSavedDevices({
      rawSelection: { micId: 'mic-2', renderId: null },
      isRecordingActive: () => active,
      readSavedDevices: () => savedDevicesGate.promise,
      getGeneration: () => probeController.generation(),
      startProbe: startProbeSpy
    })

    active = true
    await probeController.stop()
    savedDevicesGate.resolve({ micId: null, renderId: null })

    expect(await startCall).toBe(false)
    expect(startProbeSpy).not.toHaveBeenCalled()
  })

  it('starts the probe normally when no stop or recording raced readSavedDevices', async () => {
    const probeController = createAudioProbeController({
      startPlatformProbe: vi.fn(async () => ({ stop: vi.fn(async () => undefined) }))
    })
    const startProbeSpy = vi.fn(async (options) => {
      await probeController.start(options, 'linux')
    })

    const started = await startAudioProbeWithSavedDevices({
      rawSelection: undefined,
      isRecordingActive: () => false,
      readSavedDevices: async () => ({ micId: 'mic-saved', renderId: 'render-saved' }),
      getGeneration: () => probeController.generation(),
      startProbe: startProbeSpy
    })

    expect(started).toBe(true)
    expect(startProbeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ micId: 'mic-saved', renderId: 'render-saved' })
    )
    expect(probeController.isRunning()).toBe(true)
    await probeController.stop()
  })
})
