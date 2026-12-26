// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CalendarStatus } from '../../../electron/shared/calendar-contract'
import type {
  MeetrecApi,
  ProxyDiscoveryInfo,
  SettingsStatus
} from '../../../electron/shared/ipc-contract'
import ProviderCard from '@/components/ProviderCard.vue'
import OnboardingStepCalendar from '@/components/onboarding/OnboardingStepCalendar.vue'
import OnboardingStepSignIn from '@/components/onboarding/OnboardingStepSignIn.vue'
import OnboardingStepSound from '@/components/onboarding/OnboardingStepSound.vue'
import { useRecordingSessionStore } from '@/stores/recordingSession'
import { useSettingsStore } from '@/stores/settings'

const FORBIDDEN_STAFF_JARGON = /\b(oidc|oauth|endpoint|model|models|loopback)\b/i

const sampleDiscovery: ProxyDiscoveryInfo = {
  version: 1,
  orgName: 'Animal Aid Unlimited',
  logoUrl: 'https://ai.animalaidunlimited.org/logo.png',
  authMethod: 'pkce',
  authorizationEndpoint: 'https://ai.animalaidunlimited.org/oauth/authorize',
  tokenEndpoint: 'https://ai.animalaidunlimited.org/oauth/token',
  revokeEndpoint: 'https://ai.animalaidunlimited.org/oauth/revoke',
  apiBaseUrl: 'https://ai.animalaidunlimited.org',
  models: { voice: ['gpt-4o-transcribe-diarize'], ai: ['gpt-4.1-mini'] },
  capabilities: { diarize: true, maxUploadBytes: 10_485_760, maxChunkSeconds: 600 }
}

function makeSettingsStatus(patch: Partial<SettingsStatus> = {}): SettingsStatus {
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
        voiceModels: [{ id: 'gpt-4o-transcribe-diarize', label: 'gpt-4o-transcribe-diarize' }],
        aiModels: [{ id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' }],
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

function makeCalendarStatus(patch: Partial<CalendarStatus> = {}): CalendarStatus {
  return {
    connected: false,
    google: {
      connected: false,
      accountEmail: null,
      error: null,
      uploadEnabled: false,
      uploadScopeGranted: false
    },
    microsoft: {
      connected: false,
      accountEmail: null,
      error: null,
      uploadEnabled: false,
      uploadScopeGranted: false
    },
    googleAccounts: [],
    microsoftAccounts: [],
    connectPending: null,
    connectTargetId: null,
    upcoming: [],
    prompt: null,
    arm: null,
    overtime: null,
    ...patch
  }
}

function installFakeMeetrec(
  initialSettings: SettingsStatus,
  initialCalendar = makeCalendarStatus()
) {
  const startProbe = vi.fn(async () => undefined)
  const stopProbe = vi.fn(async () => undefined)
  const discoverProxy = vi.fn(async () => sampleDiscovery)
  const connectProxy = vi.fn(async () => initialSettings)
  const cancelProxyConnect = vi.fn(async () => initialSettings)
  const signOutProxy = vi.fn(async () => initialSettings)
  const calendarConnect = vi.fn(async () => initialCalendar)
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
        capture: [{ id: 'mic-1', name: 'USB Headset', isDefault: true }],
        render: [{ id: 'out-1', name: 'Speakers', isDefault: true }]
      })),
      startProbe,
      stopProbe,
      onChanged: vi.fn(() => () => undefined),
      onLevels: vi.fn(() => () => undefined),
      onRecovered: vi.fn(() => () => undefined)
    },
    calendar: {
      status: vi.fn(async () => initialCalendar),
      connect: calendarConnect,
      cancelConnect: vi.fn(async () => initialCalendar),
      onChanged: vi.fn(() => () => undefined)
    },
    settings: {
      get: vi.fn(async () => initialSettings),
      validate: vi.fn(async () => initialSettings),
      discoverProxy,
      connectProxy,
      cancelProxyConnect,
      signOutProxy,
      setCaptureDevices: vi.fn(async () => initialSettings),
      completeOnboarding: vi.fn(async () => ({ ...initialSettings, onboardingCompleted: true }))
    }
  } as unknown as MeetrecApi
  ;(window as unknown as { meetrec: MeetrecApi }).meetrec = meetrec
  return { startProbe, stopProbe, discoverProxy, connectProxy, calendarConnect }
}

describe('Organization sign-in card & 3-step onboarding wizard', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hides internal model IDs on the org-proxy Settings card and handles managed IT config', async () => {
    const managedStatus = makeSettingsStatus({
      proxy: {
        baseUrl: 'https://ai.animalaidunlimited.org',
        orgName: 'Animal Aid Unlimited',
        logoUrl: 'https://ai.animalaidunlimited.org/logo.png',
        capabilities: sampleDiscovery.capabilities,
        accountEmail: null,
        accountName: null,
        connectPending: false,
        connectError: null,
        managed: {
          proxyUrl: 'https://ai.animalaidunlimited.org',
          orgName: 'Animal Aid Unlimited',
          lockProvider: true
        }
      }
    })
    installFakeMeetrec(managedStatus)
    const pinia = createPinia()
    setActivePinia(pinia)
    const settings = useSettingsStore()
    await settings.refresh()

    const wrapper = mount(ProviderCard, {
      props: { card: settings.cards[0]! },
      global: { plugins: [pinia] }
    })
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('Sign in with Organization')
    expect(text).toContain('Sign in with Animal Aid Unlimited')
    expect(text).not.toContain('gpt-4o-transcribe-diarize')
    expect(text).not.toContain('gpt-4.1-mini')
    expect(text).not.toMatch(FORBIDDEN_STAFF_JARGON)
    expect(wrapper.find('input[type="text"]').exists()).toBe(false)
    expect(wrapper.find('select').exists()).toBe(false)
  })

  it('Step 1 hides URL input & "Use my own API key" when managed lockProvider is true, and supports manual discovery otherwise', async () => {
    const lockedStatus = makeSettingsStatus({
      proxy: {
        baseUrl: 'https://ai.animalaidunlimited.org',
        orgName: 'Animal Aid Unlimited',
        logoUrl: 'https://ai.animalaidunlimited.org/logo.png',
        capabilities: sampleDiscovery.capabilities,
        accountEmail: null,
        accountName: null,
        connectPending: false,
        connectError: null,
        managed: {
          proxyUrl: 'https://ai.animalaidunlimited.org',
          orgName: 'Animal Aid Unlimited',
          lockProvider: true
        }
      }
    })
    installFakeMeetrec(lockedStatus)
    const piniaLocked = createPinia()
    setActivePinia(piniaLocked)
    await useSettingsStore().refresh()

    const lockedWrapper = mount(OnboardingStepSignIn, { global: { plugins: [piniaLocked] } })
    await flushPromises()
    expect(lockedWrapper.text()).toContain('Sign in with Animal Aid Unlimited')
    expect(lockedWrapper.text()).not.toContain('Use my own API key')
    expect(lockedWrapper.text()).not.toMatch(FORBIDDEN_STAFF_JARGON)
    expect(lockedWrapper.find('input').exists()).toBe(false)

    // Unmanaged manual discovery flow
    const unmanagedStatus = makeSettingsStatus()
    const { discoverProxy } = installFakeMeetrec(unmanagedStatus)
    const piniaOpen = createPinia()
    setActivePinia(piniaOpen)
    await useSettingsStore().refresh()

    const openWrapper = mount(OnboardingStepSignIn, { global: { plugins: [piniaOpen] } })
    await flushPromises()
    expect(openWrapper.text()).toContain("Your organisation's address")
    expect(openWrapper.text()).toContain('Use my own API key')
    expect(openWrapper.text()).not.toMatch(FORBIDDEN_STAFF_JARGON)

    await openWrapper.find('input').setValue('ai.animalaidunlimited.org')
    await openWrapper.find('form').trigger('submit')
    await flushPromises()

    expect(discoverProxy).toHaveBeenCalledWith('https://ai.animalaidunlimited.org')
    expect(openWrapper.text()).toContain('Sign in with Animal Aid Unlimited')
    expect(openWrapper.text()).not.toMatch(FORBIDDEN_STAFF_JARGON)
  })

  it('Step 2 starts audio probe on mount, updates Next anyway -> Next after signal, and stops probe on unmount', async () => {
    const status = makeSettingsStatus()
    const { startProbe, stopProbe } = installFakeMeetrec(status)
    const pinia = createPinia()
    setActivePinia(pinia)
    await useSettingsStore().refresh()
    const session = useRecordingSessionStore()

    const wrapper = mount(OnboardingStepSound, { global: { plugins: [pinia] } })
    await flushPromises()

    expect(startProbe).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('Check your sound')
    expect(wrapper.text()).toContain('Next anyway')
    expect(wrapper.text()).not.toMatch(FORBIDDEN_STAFF_JARGON)

    session.micRms = 0.08
    await flushPromises()
    expect(wrapper.text()).toContain('Next anyway')

    session.sysRms = 0.06
    await flushPromises()
    expect(wrapper.text()).not.toContain('Next anyway')
    expect(wrapper.text()).toContain('Next')

    wrapper.unmount()
    expect(stopProbe).toHaveBeenCalledTimes(1)
  })

  it('Step 3 shows Google and Microsoft buttons and switches Skip for now -> Finish when connected', async () => {
    const disconnected = makeCalendarStatus()
    installFakeMeetrec(makeSettingsStatus(), disconnected)
    const pinia1 = createPinia()
    setActivePinia(pinia1)
    const w1 = mount(OnboardingStepCalendar, { global: { plugins: [pinia1] } })
    await flushPromises()
    expect(w1.text()).toContain('Connect your calendar (optional)')
    expect(w1.text()).toContain('Google')
    expect(w1.text()).toContain('Microsoft')
    expect(w1.text()).toContain('Skip for now')
    expect(w1.text()).not.toMatch(FORBIDDEN_STAFF_JARGON)

    const connected = makeCalendarStatus({
      connected: true,
      googleAccounts: [
        {
          id: 'g1',
          accountEmail: 'priya@animalaidunlimited.org',
          error: null,
          uploadScopeGranted: false,
          calendars: []
        }
      ]
    })
    installFakeMeetrec(makeSettingsStatus(), connected)
    const pinia2 = createPinia()
    setActivePinia(pinia2)
    const w2 = mount(OnboardingStepCalendar, { global: { plugins: [pinia2] } })
    await flushPromises()
    expect(w2.text()).toContain('priya@animalaidunlimited.org')
    expect(w2.text()).toContain('Finish')
    expect(w2.text()).not.toMatch(FORBIDDEN_STAFF_JARGON)
  })

  it('uses zero v-html or innerHTML across onboarding and org sign-in components', () => {
    const files = [
      'src/views/OnboardingView.vue',
      'src/components/OrgLogo.vue',
      'src/components/OrgSignInForm.vue',
      'src/components/onboarding/OnboardingStepSignIn.vue',
      'src/components/onboarding/OnboardingStepSound.vue',
      'src/components/onboarding/OnboardingStepCalendar.vue'
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(rel), 'utf8')
      expect(src, rel).not.toContain('v-html')
      expect(src, rel).not.toContain('innerHTML')
    }
  })
})
