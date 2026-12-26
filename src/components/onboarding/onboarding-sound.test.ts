// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeetrecApi, SettingsStatus } from '../../../electron/shared/ipc-contract'
import OnboardingStepSound from '@/components/onboarding/OnboardingStepSound.vue'
import { useSettingsStore } from '@/stores/settings'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeSettingsStatus(): SettingsStatus {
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
    capture: { micId: null, renderId: null },
    onboardingCompleted: false
  }
}

function installDelayedProbeMeetrec() {
  const startEntered = deferred<void>()
  const startGate = deferred<void>()
  const startProbe = vi.fn(async () => {
    startEntered.resolve()
    await startGate.promise
  })
  const stopProbe = vi.fn(async () => undefined)
  const status = makeSettingsStatus()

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
      listDevices: vi.fn(async () => ({ platform: 'linux' as const, capture: [], render: [] })),
      startProbe,
      stopProbe,
      onChanged: vi.fn(() => () => undefined),
      onLevels: vi.fn(() => () => undefined),
      onRecovered: vi.fn(() => () => undefined)
    },
    settings: {
      get: vi.fn(async () => status),
      validate: vi.fn(async () => status),
      setCaptureDevices: vi.fn(async () => status)
    }
  } as unknown as MeetrecApi
  ;(window as unknown as { meetrec: MeetrecApi }).meetrec = meetrec
  return { startEntered, startGate, startProbe, stopProbe }
}

describe('OnboardingStepSound startProbe race guards', () => {
  afterEach(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    vi.restoreAllMocks()
  })

  it('calls stopProbe immediately when a delayed startProbe resolves after unmount', async () => {
    const { startEntered, startGate, startProbe, stopProbe } = installDelayedProbeMeetrec()
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await startEntered.promise
    expect(startProbe).toHaveBeenCalledTimes(1)

    // Unmount while startProbe is still in flight.
    wrapper.unmount()
    expect(stopProbe).toHaveBeenCalledTimes(1)

    // Delayed startProbe now resolves -> must immediately tear down with a second stopProbe().
    startGate.resolve()
    await flushPromises()
    expect(stopProbe).toHaveBeenCalledTimes(2)
  })

  it('calls stopProbe immediately when a delayed startProbe resolves after document becomes hidden', async () => {
    const { startEntered, startGate, startProbe, stopProbe } = installDelayedProbeMeetrec()
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await startEntered.promise
    expect(startProbe).toHaveBeenCalledTimes(1)

    // Window hides to tray while startProbe is still in flight.
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(stopProbe).toHaveBeenCalledTimes(1)

    // Delayed startProbe now resolves -> must immediately call stopProbe() again.
    startGate.resolve()
    await flushPromises()
    expect(stopProbe).toHaveBeenCalledTimes(2)

    wrapper.unmount()
  })
})
