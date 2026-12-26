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

describe('startAudioProbeWithSavedDevices opSeq race safety', () => {
  it('aborts without starting the probe if stop() runs while readSavedDevices is in flight', async () => {
    const savedDevicesGate = deferred<CaptureDeviceSelection>()
    const spawnSpy = vi.fn(async () => ({ stop: vi.fn(async () => undefined) }))
    const probeController = createAudioProbeController({ startPlatformProbe: spawnSpy })

    const startCall = startAudioProbeWithSavedDevices({
      rawSelection: undefined,
      isRecordingActive: () => false,
      readSavedDevices: () => savedDevicesGate.promise,
      probeController
    })

    // Hide-to-tray or recording:stopProbe fires while readSavedDevices() is pending.
    await probeController.stop()

    savedDevicesGate.resolve({ micId: 'mic-1', renderId: 'out-1' })
    const started = await startCall

    expect(started).toBe(false)
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(probeController.isRunning()).toBe(false)
  })

  it('aborts without starting the probe if recording starts while readSavedDevices is in flight', async () => {
    const savedDevicesGate = deferred<CaptureDeviceSelection>()
    const spawnSpy = vi.fn(async () => ({ stop: vi.fn(async () => undefined) }))
    const probeController = createAudioProbeController({ startPlatformProbe: spawnSpy })
    let active = false

    const startCall = startAudioProbeWithSavedDevices({
      rawSelection: { micId: 'mic-2', renderId: null },
      isRecordingActive: () => active,
      readSavedDevices: () => savedDevicesGate.promise,
      probeController
    })

    active = true
    await probeController.stop()
    savedDevicesGate.resolve({ micId: null, renderId: null })

    expect(await startCall).toBe(false)
    expect(spawnSpy).not.toHaveBeenCalled()
  })

  it('keeps device B running when Start 1 (device A) resolves readSavedDevices AFTER Start 2 (device B) finishes', async () => {
    const firstReadGate = deferred<CaptureDeviceSelection>()
    const secondReadGate = deferred<CaptureDeviceSelection>()
    let activeDevice: string | null = null
    const stopA = vi.fn(async () => {
      if (activeDevice === 'device-A') activeDevice = null
    })
    const stopB = vi.fn(async () => {
      if (activeDevice === 'device-B') activeDevice = null
    })
    const spawnSpy = vi.fn(async (options) => {
      activeDevice = options.micId ?? null
      return { stop: options.micId === 'device-A' ? stopA : stopB }
    })
    const probeController = createAudioProbeController({ startPlatformProbe: spawnSpy })

    // Start 1 reserves opSeq=1 for device A and pauses inside readSavedDevices().
    const start1 = startAudioProbeWithSavedDevices({
      rawSelection: { micId: 'device-A', renderId: null },
      isRecordingActive: () => false,
      readSavedDevices: () => firstReadGate.promise,
      probeController
    })

    // Start 2 reserves opSeq=2 for device B and finishes completely.
    const start2 = startAudioProbeWithSavedDevices({
      rawSelection: { micId: 'device-B', renderId: null },
      isRecordingActive: () => false,
      readSavedDevices: () => secondReadGate.promise,
      probeController
    })
    secondReadGate.resolve({ micId: null, renderId: null })
    expect(await start2).toBe(true)
    expect(activeDevice).toBe('device-B')

    // Start 1's readSavedDevices() finally resolves late -> must abort without stopping device B.
    firstReadGate.resolve({ micId: null, renderId: null })
    expect(await start1).toBe(false)
    expect(activeDevice).toBe('device-B')
    expect(stopB).not.toHaveBeenCalled()
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ micId: 'device-B' }),
      expect.any(String)
    )
    expect(probeController.isRunning()).toBe(true)

    await probeController.stop()
    expect(stopB).toHaveBeenCalledTimes(1)
  })

  it('starts the probe normally when no stop or newer start raced readSavedDevices', async () => {
    const spawnSpy = vi.fn(async () => ({ stop: vi.fn(async () => undefined) }))
    const probeController = createAudioProbeController({ startPlatformProbe: spawnSpy })

    const started = await startAudioProbeWithSavedDevices({
      rawSelection: undefined,
      isRecordingActive: () => false,
      readSavedDevices: async () => ({ micId: 'mic-saved', renderId: 'render-saved' }),
      probeController
    })

    expect(started).toBe(true)
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ micId: 'mic-saved', renderId: 'render-saved' }),
      expect.any(String)
    )
    expect(probeController.isRunning()).toBe(true)
    await probeController.stop()
  })
})
