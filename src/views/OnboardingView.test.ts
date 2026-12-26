// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeetrecApi, SettingsStatus } from '../../electron/shared/ipc-contract'
import { resetFirstRunCheck, router } from '@/router'
import OnboardingView from '@/views/OnboardingView.vue'

function makeStatus(patch: Partial<SettingsStatus> = {}): SettingsStatus {
  return {
    voiceProviderId: 'xai-key',
    aiProviderId: 'xai-key',
    cards: [
      {
        id: 'org-proxy',
        label: 'Organization proxy',
        credential: 'org-proxy-oauth',
        configured: false,
        statusLabel: 'Not configured.',
        supportsVoice: true,
        supportsAi: true,
        voiceModels: [],
        aiModels: [],
        voiceModel: 'gpt-4o-transcribe-diarize',
        aiModel: 'gpt-4.1-mini',
        isVoiceDefault: false,
        isAiDefault: false,
        live: 'unknown',
        liveMessage: '',
        voiceProbe: { state: 'idle', message: '' },
        aiProbe: { state: 'idle', message: '' }
      }
    ],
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
    onboardingCompleted: false,
    ...patch
  }
}

function installMeetrec(status: SettingsStatus) {
  const completeOnboarding = vi.fn(async () => ({ ...status, onboardingCompleted: true }))
  const meetrec = {
    settings: {
      get: vi.fn(async () => status),
      validate: vi.fn(async () => status),
      completeOnboarding,
      discoverProxy: vi.fn(),
      connectProxy: vi.fn(),
      cancelProxyConnect: vi.fn(),
      signOutProxy: vi.fn()
    },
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
      startProbe: vi.fn(async () => undefined),
      stopProbe: vi.fn(async () => undefined),
      onChanged: vi.fn(() => () => undefined),
      onLevels: vi.fn(() => () => undefined),
      onRecovered: vi.fn(() => () => undefined)
    },
    calendar: {
      status: vi.fn(async () => ({
        connected: false,
        connectPending: null,
        connectTargetId: null,
        google: {
          connected: false,
          accountEmail: null,
          uploadEnabled: false,
          uploadScopeGranted: false,
          error: null
        },
        googleAccounts: [],
        microsoft: {
          connected: false,
          accountEmail: null,
          uploadEnabled: false,
          uploadScopeGranted: false,
          error: null
        },
        microsoftAccounts: [],
        upcoming: [],
        prompt: null,
        arm: null,
        overtime: null
      })),
      onChanged: vi.fn(() => () => undefined)
    },
    library: {
      list: vi.fn(async () => []),
      onJobProgress: vi.fn(() => () => undefined)
    }
  } as unknown as MeetrecApi
  ;(window as unknown as { meetrec: MeetrecApi }).meetrec = meetrec
  return { completeOnboarding }
}

describe('OnboardingView and first-run router guard', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    resetFirstRunCheck()
  })

  it('redirects first-run unconfigured users to /onboarding and skips already-configured users', async () => {
    const pinia1 = createPinia()
    setActivePinia(pinia1)
    installMeetrec(makeStatus({ onboardingCompleted: false }))
    resetFirstRunCheck()

    await router.push('/')
    await router.isReady()
    expect(router.currentRoute.value.name).toBe('onboarding')

    const pinia2 = createPinia()
    setActivePinia(pinia2)
    installMeetrec(
      makeStatus({
        onboardingCompleted: false,
        cards: [{ ...makeStatus().cards[0]!, configured: true }]
      })
    )
    resetFirstRunCheck()

    await router.push('/')
    expect(router.currentRoute.value.name).toBe('library')
  })

  it('renders 480px card with step dots 1 • 2 • 3 and routes "Use my own API key" to Settings Providers', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const { completeOnboarding } = installMeetrec(makeStatus({ onboardingCompleted: false }))
    resetFirstRunCheck()
    await router.push('/onboarding')

    const wrapper = mount(OnboardingView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()

    expect(wrapper.find('section').classes()).toContain('max-w-[480px]')
    expect(wrapper.find('ol').text()).toContain('1')
    expect(wrapper.find('ol').text()).toContain('2')
    expect(wrapper.find('ol').text()).toContain('3')

    const apiKeyBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('Use my own API key'))
    expect(apiKeyBtn).toBeDefined()
    await apiKeyBtn!.trigger('click')
    await flushPromises()

    expect(completeOnboarding).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.name).toBe('settings')
    expect(router.currentRoute.value.query.section).toBe('providers')
  })

  it('stays on the current step and renders an error if completeOnboarding persistence fails', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const { completeOnboarding } = installMeetrec(makeStatus({ onboardingCompleted: false }))
    completeOnboarding.mockRejectedValueOnce(new Error('Disk full while saving settings'))
    resetFirstRunCheck()
    await router.push('/onboarding')

    const wrapper = mount(OnboardingView, {
      global: { plugins: [pinia, router] }
    })
    await flushPromises()

    const apiKeyBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('Use my own API key'))
    await apiKeyBtn!.trigger('click')
    await flushPromises()

    expect(completeOnboarding).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.name).toBe('onboarding')
    expect(wrapper.find('[role="alert"]').text()).toContain('Disk full while saving settings')
  })
})
