import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  MeetrecApi,
  ProxyDiscoveryInfo,
  SettingsStatus
} from '../../electron/shared/ipc-contract'
import { useSettingsStore } from './settings'

function makeStatus(
  live: 'unknown' | 'ok' | 'bad',
  configured = true,
  patch: Partial<SettingsStatus> = {}
): SettingsStatus {
  return {
    voiceProviderId: 'openai',
    aiProviderId: 'openai',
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
      },
      {
        id: 'openai',
        label: 'OpenAI',
        credential: 'openai-key',
        configured,
        statusLabel: configured ? 'OpenAI key saved.' : 'Not configured.',
        supportsVoice: true,
        supportsAi: true,
        voiceModels: [],
        aiModels: [],
        voiceModel: 'gpt-4o-transcribe-diarize',
        aiModel: 'gpt-4.1-mini',
        isVoiceDefault: true,
        isAiDefault: true,
        live,
        liveMessage: live === 'ok' ? 'OpenAI accepted the API key.' : '',
        voiceProbe: { state: 'idle', message: '' },
        aiProbe: { state: 'idle', message: '' }
      }
    ],
    canTranscribe: configured && live === 'ok',
    canSummarize: configured && live === 'ok',
    voiceGate: null,
    aiGate: null,
    xaiKeySource: 'none',
    openaiKeySource: configured ? 'settings' : 'none',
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
    onboardingCompleted: configured,
    ...patch
  }
}

const discoverySample: ProxyDiscoveryInfo = {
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

describe('useSettingsStore focus, validation, proxy & onboarding actions', () => {
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })

  function installFakeMeetrec(overrides: Partial<MeetrecApi['settings']> = {}) {
    const discoverProxy = vi.fn(overrides.discoverProxy ?? (async () => discoverySample))
    const settingsApi = {
      get: vi.fn(overrides.get ?? (async () => makeStatus('ok'))),
      validate: vi.fn(overrides.validate ?? (async () => makeStatus('ok'))),
      discoverProxy,
      connectProxy: vi.fn(overrides.connectProxy ?? (async () => makeStatus('ok'))),
      cancelProxyConnect: vi.fn(
        overrides.cancelProxyConnect ?? (async () => makeStatus('unknown', false))
      ),
      signOutProxy: vi.fn(overrides.signOutProxy ?? (async () => makeStatus('unknown', false))),
      completeOnboarding: vi.fn(
        overrides.completeOnboarding ??
          (async () => makeStatus('unknown', false, { onboardingCompleted: true }))
      )
    }
    const meetrec = { settings: settingsApi } as unknown as MeetrecApi
    ;(globalThis as { window?: { meetrec: MeetrecApi } }).window = { meetrec }
    return settingsApi
  }

  it('refresh() fetches local settings snapshot without calling live validate()', async () => {
    setActivePinia(createPinia())
    const api = installFakeMeetrec()
    const store = useSettingsStore()

    await store.refresh()
    await store.refresh()

    expect(api.get).toHaveBeenCalledTimes(2)
    expect(api.validate).not.toHaveBeenCalled()
    expect(store.canTranscribe).toBe(true)
  })

  it('refreshAndValidate() skips live validate() when providers are already live', async () => {
    setActivePinia(createPinia())
    const api = installFakeMeetrec()
    const store = useSettingsStore()

    await store.refreshAndValidate()

    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.validate).not.toHaveBeenCalled()
  })

  it('normalizes bare hostnames on discoverProxy and sanitizes IPC errors', async () => {
    setActivePinia(createPinia())
    const api = installFakeMeetrec()
    const store = useSettingsStore()

    const info = await store.discoverProxy('ai.animalaidunlimited.org')
    expect(api.discoverProxy).toHaveBeenCalledWith('https://ai.animalaidunlimited.org')
    expect(info?.orgName).toBe('Animal Aid Unlimited')
    expect(store.proxyError).toBeNull()

    api.discoverProxy.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'settings:discoverProxy': Error: Could not reach the organization proxy discovery endpoint."
      )
    )
    const failed = await store.discoverProxy('bad.example.org')
    expect(failed).toBeNull()
    expect(store.proxyError).not.toContain('Error invoking remote method')
    expect(store.proxyError).not.toMatch(/endpoint/i)
  })

  it('tracks proxyPending during connectProxy, supports cancelProxyConnect and signOutProxy', async () => {
    setActivePinia(createPinia())
    let finishConnect!: (status: SettingsStatus) => void
    const pendingConnect = new Promise<SettingsStatus>((resolve) => {
      finishConnect = resolve
    })
    const signedInStatus = makeStatus('ok', false, {
      voiceProviderId: 'org-proxy',
      aiProviderId: 'org-proxy',
      onboardingCompleted: false,
      proxy: {
        baseUrl: 'https://ai.animalaidunlimited.org',
        orgName: 'Animal Aid Unlimited',
        logoUrl: 'https://ai.animalaidunlimited.org/logo.png',
        capabilities: discoverySample.capabilities,
        accountEmail: 'priya@animalaidunlimited.org',
        accountName: 'Priya',
        connectPending: false,
        connectError: null,
        managed: null
      },
      cards: [
        {
          ...makeStatus('ok', false).cards[0]!,
          configured: true,
          live: 'ok',
          isVoiceDefault: true,
          isAiDefault: true
        }
      ]
    })
    const api = installFakeMeetrec({
      connectProxy: vi.fn(() => pendingConnect)
    })
    const store = useSettingsStore()

    const connectCall = store.connectProxy('ai.animalaidunlimited.org')
    expect(api.connectProxy).toHaveBeenCalledWith('https://ai.animalaidunlimited.org')
    expect(store.proxyPending).toBe(true)

    finishConnect(signedInStatus)
    const ok = await connectCall
    expect(ok).toBe(true)
    expect(store.proxyPending).toBe(false)
    expect(store.voiceProviderId).toBe('org-proxy')
    expect(store.aiProviderId).toBe('org-proxy')
    expect(store.proxy.accountEmail).toBe('priya@animalaidunlimited.org')

    await store.cancelProxyConnect()
    expect(api.cancelProxyConnect).toHaveBeenCalledTimes(1)

    await store.signOutProxy()
    expect(api.signOutProxy).toHaveBeenCalledTimes(1)
  })

  it('tracks needsOnboarding and calls completeOnboarding()', async () => {
    setActivePinia(createPinia())
    const api = installFakeMeetrec({
      get: vi.fn(async () => makeStatus('unknown', false, { onboardingCompleted: false }))
    })
    const store = useSettingsStore()

    await store.ensureLoaded()
    expect(store.needsOnboarding).toBe(true)

    await store.completeOnboarding()
    expect(api.completeOnboarding).toHaveBeenCalledTimes(1)
    expect(store.onboardingCompleted).toBe(true)
    expect(store.needsOnboarding).toBe(false)
  })

  it('App.vue focus handler refreshes local settings without triggering live validation', () => {
    const appSource = readFileSync(resolve('src/App.vue'), 'utf8')
    const focusBlock = /function onFocus\(\): void \{[\s\S]*?\}/.exec(appSource)?.[0] ?? ''
    expect(focusBlock).toContain('settings.refresh()')
    expect(focusBlock).not.toContain('refreshAndValidate')
    expect(focusBlock).not.toContain('validate')
  })
})
