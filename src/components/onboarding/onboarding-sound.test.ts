// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CaptureDeviceSelection,
  MeetrecApi,
  SettingsStatus
} from '../../../electron/shared/ipc-contract'
import DevicePickerPopover from '@/components/DevicePickerPopover.vue'
import OnboardingStepSound from '@/components/onboarding/OnboardingStepSound.vue'
import { useSettingsStore } from '@/stores/settings'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeSettingsStatus(
  capture: CaptureDeviceSelection = { micId: null, renderId: null }
): SettingsStatus {
  return {
    voiceProviderId: 'xai-key',
    aiProviderId: 'xai-key',
    cards: [],
    canTranscribe: false,
    canSummarize: false,
    voiceGate: null,
    aiGate: null,
    xaiKeySource: 'none',
    openaiKeySource: 'none',
    oauthPending: false,
    oauthUserCode: null,
    verificationUrl: null,
    oauthExpiresAt: null,
    oauthIntervalSec: null,
    proxy: {
      baseUrl: null,
      orgName: null,
      logoUrl: null,
      capabilities: null,
      accountEmail: null,
      accountName: null,
      connectPending: false,
      connectError: null,
      managed: null
    },
    destination: 'local',
    autoRecord: false,
    silenceAutoStop: false,
    silenceAutoStopSeconds: 120,
    capture,
    onboardingCompleted: false
  }
}

function installProbeMeetrec(
  startProbeImpl: (selection?: Partial<CaptureDeviceSelection>) => Promise<void>
) {
  const startProbe = vi.fn(startProbeImpl)
  const stopProbe = vi.fn(async () => undefined)
  let status = makeSettingsStatus()

  const meetrec = {
    recording: {
      status: vi.fn(async () => ({
        phase: 'idle' as const,
        outPath: null,
        startedAt: null,
        captureMode: null,
        note: null,
        error: null,
        captureSupported: true,
        unsupportedReason: null
      })),
      listDevices: vi.fn(async () => ({
        platform: 'linux' as const,
        capture: [{ id: 'mic-usb', name: 'USB Headset', isDefault: false }],
        render: [{ id: 'out-usb', name: 'USB Speakers', isDefault: false }]
      })),
      startProbe,
      stopProbe,
      onChanged: vi.fn(() => () => undefined),
      onLevels: vi.fn(() => () => undefined),
      onRecovered: vi.fn(() => () => undefined)
    },
    settings: {
      get: vi.fn(async () => status),
      validate: vi.fn(async () => status),
      setCaptureDevices: vi.fn(async (next: CaptureDeviceSelection) => {
        status = makeSettingsStatus(next)
        return status
      })
    }
  } as unknown as MeetrecApi
  ;(window as unknown as { meetrec: MeetrecApi }).meetrec = meetrec
  return { startProbe, stopProbe }
}

describe('OnboardingStepSound startProbe race guards', () => {
  afterEach(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    vi.restoreAllMocks()
  })

  it('calls stopProbe immediately when a delayed startProbe resolves after unmount', async () => {
    const startEntered = deferred<void>()
    const startGate = deferred<void>()
    const { startProbe, stopProbe } = installProbeMeetrec(async () => {
      startEntered.resolve()
      await startGate.promise
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await startEntered.promise
    expect(startProbe).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    expect(stopProbe).toHaveBeenCalledTimes(1)

    startGate.resolve()
    await flushPromises()
    expect(stopProbe).toHaveBeenCalledTimes(2)
  })

  it('calls stopProbe immediately when a delayed startProbe resolves while document is still hidden', async () => {
    const startEntered = deferred<void>()
    const startGate = deferred<void>()
    const { startProbe, stopProbe } = installProbeMeetrec(async () => {
      startEntered.resolve()
      await startGate.promise
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await startEntered.promise
    expect(startProbe).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(stopProbe).toHaveBeenCalledTimes(1)

    startGate.resolve()
    await flushPromises()
    expect(stopProbe).toHaveBeenCalledTimes(2)

    wrapper.unmount()
  })

  it('does NOT stop the newer probe when a stale startProbe settles after hide -> show', async () => {
    const firstEntered = deferred<void>()
    const firstGate = deferred<void>()
    let call = 0
    const { startProbe, stopProbe } = installProbeMeetrec(async () => {
      call += 1
      if (call === 1) {
        firstEntered.resolve()
        await firstGate.promise
      }
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await firstEntered.promise
    expect(startProbe).toHaveBeenCalledTimes(1)

    // Hide window -> stops once.
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(stopProbe).toHaveBeenCalledTimes(1)

    // Show window again -> starts newer probe (#2) which completes cleanly.
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(startProbe).toHaveBeenCalledTimes(2)

    // Stale first startProbe finally settles while visible -> must NOT stop probe #2.
    firstGate.resolve()
    await flushPromises()
    expect(stopProbe).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })

  it('does NOT stop the newer probe when a stale startProbe settles after a device change', async () => {
    const firstEntered = deferred<void>()
    const firstGate = deferred<void>()
    let call = 0
    const { startProbe, stopProbe } = installProbeMeetrec(async () => {
      call += 1
      if (call === 1) {
        firstEntered.resolve()
        await firstGate.promise
      }
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await firstEntered.promise
    expect(startProbe).toHaveBeenCalledTimes(1)

    // User switches to USB headset while first startProbe is still in flight.
    const picker = wrapper.findComponent(DevicePickerPopover)
    picker.vm.$emit('select', { micId: 'mic-usb', renderId: 'out-usb' })
    await flushPromises()
    expect(startProbe).toHaveBeenCalledTimes(2)
    expect(startProbe).toHaveBeenLastCalledWith({ micId: 'mic-usb', renderId: 'out-usb' })
    expect(stopProbe).not.toHaveBeenCalled()

    // Stale first startProbe settles -> must NOT tear down the USB headset probe.
    firstGate.resolve()
    await flushPromises()
    expect(stopProbe).not.toHaveBeenCalled()

    wrapper.unmount()
  })
})
