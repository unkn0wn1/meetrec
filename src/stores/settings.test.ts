import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeetrecApi, SettingsStatus } from '../../electron/shared/ipc-contract'
import { useSettingsStore } from './settings'

function makeStatus(live: 'unknown' | 'ok' | 'bad', configured = true): SettingsStatus {
  return {
    voiceProviderId: 'openai',
    aiProviderId: 'openai',
    cards: [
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
    capture: { micId: null, renderId: null }
  }
}

describe('useSettingsStore focus & validation hygiene', () => {
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })

  function installFakeMeetrec(
    getImpl: () => Promise<SettingsStatus>,
    validateImpl: () => Promise<SettingsStatus>
  ) {
    const get = vi.fn(getImpl)
    const validate = vi.fn(validateImpl)
    const meetrec = {
      settings: { get, validate }
    } as unknown as MeetrecApi
    ;(globalThis as { window?: { meetrec: MeetrecApi } }).window = { meetrec }
    return { get, validate }
  }

  it('refresh() fetches local settings snapshot without calling live validate()', async () => {
    setActivePinia(createPinia())
    const { get, validate } = installFakeMeetrec(
      async () => makeStatus('ok'),
      async () => makeStatus('ok')
    )
    const store = useSettingsStore()

    await store.refresh()
    await store.refresh()

    expect(get).toHaveBeenCalledTimes(2)
    expect(validate).not.toHaveBeenCalled()
    expect(store.canTranscribe).toBe(true)
  })

  it('refreshAndValidate() skips live validate() when providers are already live', async () => {
    setActivePinia(createPinia())
    const { get, validate } = installFakeMeetrec(
      async () => makeStatus('ok'),
      async () => makeStatus('ok')
    )
    const store = useSettingsStore()

    await store.refreshAndValidate()

    expect(get).toHaveBeenCalledTimes(1)
    expect(validate).not.toHaveBeenCalled()
  })

  it('App.vue focus handler refreshes local settings without triggering live validation', () => {
    const appSource = readFileSync(resolve('src/App.vue'), 'utf8')
    const focusBlock = /function onFocus\(\): void \{[\s\S]*?\}/.exec(appSource)?.[0] ?? ''
    expect(focusBlock).toContain('settings.refresh()')
    expect(focusBlock).not.toContain('refreshAndValidate')
    expect(focusBlock).not.toContain('validate')
  })
})
