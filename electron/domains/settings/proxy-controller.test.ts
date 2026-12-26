import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProxySettingsController } from './proxy-controller'
import { SecretStore, type SafeStorageLike } from './secret-store'
import {
  defaultAppSettings,
  readAppSettings,
  writeAppSettings,
  type AppSettings
} from './settings-file'
import { SettingsService } from './settings-service'

const ORG_A = 'https://org-a.example.com'
const ORG_B = 'https://org-b.example.com'
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const plainStorage: SafeStorageLike = {
  isEncryptionAvailable: () => false,
  encryptString: (plain: string) => Buffer.from(plain),
  decryptString: (encrypted: Buffer) => encrypted.toString('utf8')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'meetrec-proxy-ctrl-'))
  dirs.push(root)
  return root
}

function createVirtualProxyHarness() {
  const pendingByOrigin = new Map<string, { code: string; challenge: string }>()
  let seq = 0

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin === 'https://api.openai.com') {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const origin = url.origin
    const orgTag = origin === ORG_A ? 'org-a' : 'org-b'
    if (url.pathname === '/.well-known/meetrec-proxy.json') {
      return new Response(
        JSON.stringify({
          version: 1,
          orgName: origin === ORG_A ? 'Org A' : 'Org B',
          logoUrl: null,
          authMethod: 'pkce',
          authorizationEndpoint: `${origin}/oauth/authorize`,
          tokenEndpoint: `${origin}/oauth/token`,
          revokeEndpoint: `${origin}/oauth/revoke`,
          apiBaseUrl: origin,
          models: { voice: ['gpt-4o-transcribe-diarize'], ai: ['gpt-4.1-mini'] },
          capabilities: { diarize: true, maxUploadBytes: 10_485_760, maxChunkSeconds: 600 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.pathname === '/oauth/token') {
      const params = new URLSearchParams(String(init?.body ?? ''))
      const verifier = params.get('code_verifier') ?? ''
      const expected = createHash('sha256').update(verifier).digest('base64url')
      const pending = pendingByOrigin.get(origin)
      if (!pending || pending.challenge !== expected) {
        return new Response('{"error":"invalid_grant"}', { status: 400 })
      }
      seq += 1
      return new Response(
        JSON.stringify({
          access_token: `jwt-${orgTag}-${seq}`,
          token_type: 'Bearer',
          expires_in: 1800,
          refresh_token: `rt-${orgTag}-${seq}`,
          user: { email: `staff@${orgTag}.example.com`, name: orgTag }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.pathname === '/oauth/revoke') {
      return new Response('{"ok":true}', { status: 200 })
    }
    if (url.pathname === '/v1/models') {
      return new Response(JSON.stringify({ object: 'list', data: [] }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const openExternal = async (authUrl: string): Promise<void> => {
    const parsed = new URL(authUrl)
    const code = `code-${parsed.origin}`
    pendingByOrigin.set(parsed.origin, {
      code,
      challenge: parsed.searchParams.get('code_challenge') ?? ''
    })
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!
    await fetch(`${redirectUri}?code=${encodeURIComponent(code)}&state=${state}`)
  }

  return { fetchImpl, openExternal }
}

function createPausedCommitHarness(
  pausePoint: 'writeProxyOAuth' | 'saveSettings',
  wrapFetch?: (baseFetch: typeof fetch) => typeof fetch
) {
  const { fetchImpl, openExternal } = createVirtualProxyHarness()
  const dir = tempDir()
  const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
  const controller = new ProxySettingsController({
    secrets,
    env: () => ({}),
    now: () => 1_700_000_000_000,
    isPackaged: () => true,
    fetchImpl: wrapFetch ? wrapFetch(fetchImpl) : fetchImpl,
    openExternal
  })
  let persisted: AppSettings = {
    ...defaultAppSettings(),
    voiceProviderId: 'openai',
    aiProviderId: 'openai'
  }
  const pauseEntered = deferred<void>()
  const pauseRelease = deferred<void>()
  let pausedOnce = false

  if (pausePoint === 'writeProxyOAuth') {
    const origWrite = secrets.writeProxyOAuth.bind(secrets)
    secrets.writeProxyOAuth = async (tokens) => {
      if (!pausedOnce) {
        pausedOnce = true
        pauseEntered.resolve()
        await pauseRelease.promise
      }
      return origWrite(tokens)
    }
  }
  const saveSettings = async (next: AppSettings): Promise<void> => {
    if (pausePoint === 'saveSettings' && !pausedOnce) {
      pausedOnce = true
      pauseEntered.resolve()
      await pauseRelease.promise
    }
    persisted = next
  }
  return {
    secrets,
    controller,
    pauseEntered,
    pauseRelease,
    loadSettings: async () => persisted,
    saveSettings,
    getPersisted: () => persisted
  }
}

describe('ProxySettingsController serialized persist, cancel race & sign-out fallback', () => {
  it('clears tokens and leaves defaults untouched if cancelConnect fires while writeProxyOAuth is in flight', async () => {
    const { fetchImpl, openExternal } = createVirtualProxyHarness()
    const dir = tempDir()
    await writeAppSettings(dir, {
      ...defaultAppSettings(),
      voiceProviderId: 'openai',
      aiProviderId: 'openai'
    })

    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
    const writeEntered = deferred<void>()
    const writeRelease = deferred<void>()
    const origWrite = secrets.writeProxyOAuth.bind(secrets)
    secrets.writeProxyOAuth = async (tokens) => {
      writeEntered.resolve()
      await writeRelease.promise
      return origWrite(tokens)
    }

    const service = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: {},
      isPackaged: true,
      now: () => 1_700_000_000_000,
      fetchImpl,
      openProxyExternal: openExternal
    })

    const connectCall = service.connectProxy(ORG_A)
    await writeEntered.promise

    const afterCancel = await service.cancelProxyConnect()
    writeRelease.resolve()
    const connectResult = await connectCall

    expect(afterCancel.proxy.connectPending).toBe(false)
    expect(await secrets.readProxyOAuth()).toBeNull()
    expect(connectResult.cards.find((c) => c.id === 'org-proxy')?.configured).toBe(false)
    expect(connectResult.voiceProviderId).toBe('openai')
    expect(connectResult.aiProviderId).toBe('openai')
    const saved = await readAppSettings(dir)
    expect(saved.settings.voiceProviderId).toBe('openai')
    expect(saved.settings.aiProviderId).toBe('openai')
  })

  it('clears tokens and reverts defaults if cancelConnect fires while saveSettings is in flight', async () => {
    const { fetchImpl, openExternal } = createVirtualProxyHarness()
    const dir = tempDir()
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
    const controller = new ProxySettingsController({
      secrets,
      env: () => ({}),
      now: () => 1_700_000_000_000,
      isPackaged: () => true,
      fetchImpl,
      openExternal
    })

    let persisted: AppSettings = {
      ...defaultAppSettings(),
      voiceProviderId: 'openai',
      aiProviderId: 'openai'
    }
    const saveEntered = deferred<void>()
    const saveRelease = deferred<void>()
    let saveCount = 0

    const connectCall = controller.connect({
      proxyUrl: ORG_A,
      managed: null,
      loadSettings: async () => persisted,
      saveSettings: async (next) => {
        saveCount += 1
        if (saveCount === 1) {
          saveEntered.resolve()
          await saveRelease.promise
        }
        persisted = next
      }
    })

    await saveEntered.promise
    controller.cancelConnect()
    saveRelease.resolve()
    await connectCall

    expect(await secrets.readProxyOAuth()).toBeNull()
    expect(persisted.voiceProviderId).toBe('openai')
    expect(persisted.aiProviderId).toBe('openai')
  })

  it.each(['writeProxyOAuth', 'saveSettings'] as const)(
    'serializes commits so cancelling org-a during %s and connecting org-b always ends with org-b tokens and baseUrl',
    async (pausePoint) => {
      const h = createPausedCommitHarness(pausePoint)
      const attemptA = h.controller.connect({
        proxyUrl: ORG_A,
        managed: null,
        loadSettings: h.loadSettings,
        saveSettings: h.saveSettings
      })
      await h.pauseEntered.promise

      h.controller.cancelConnect()
      const attemptB = h.controller.connect({
        proxyUrl: ORG_B,
        managed: null,
        loadSettings: h.loadSettings,
        saveSettings: h.saveSettings
      })

      h.pauseRelease.resolve()
      await Promise.all([attemptA, attemptB])

      const finalTokens = await h.secrets.readProxyOAuth()
      expect(finalTokens?.accessToken).toMatch(/^jwt-org-b-/)
      expect(finalTokens?.refreshToken).toMatch(/^rt-org-b-/)
      expect(finalTokens?.accountEmail).toBe('staff@org-b.example.com')
      expect(h.getPersisted().proxy?.baseUrl).toBe(ORG_B)
      expect(h.getPersisted().voiceProviderId).toBe('org-proxy')
      expect(h.getPersisted().aiProviderId).toBe('org-proxy')
    }
  )

  it.each(['writeProxyOAuth', 'saveSettings'] as const)(
    'always rolls back org-a during %s even when org-b starts and fails before persist',
    async (pausePoint) => {
      const h = createPausedCommitHarness(
        pausePoint,
        (baseFetch) =>
          (async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input).startsWith(ORG_B)) return new Response('unavailable', { status: 503 })
            return baseFetch(input, init)
          }) as typeof fetch
      )
      const attemptA = h.controller.connect({
        proxyUrl: ORG_A,
        managed: null,
        loadSettings: h.loadSettings,
        saveSettings: h.saveSettings
      })
      await h.pauseEntered.promise

      h.controller.cancelConnect()
      await expect(
        h.controller.connect({
          proxyUrl: ORG_B,
          managed: null,
          loadSettings: h.loadSettings,
          saveSettings: h.saveSettings
        })
      ).rejects.toThrow(/503/)

      h.pauseRelease.resolve()
      await attemptA

      expect(await h.secrets.readProxyOAuth()).toBeNull()
      expect(h.getPersisted().proxy).toBeNull()
      expect(h.getPersisted().voiceProviderId).toBe('openai')
      expect(h.getPersisted().aiProviderId).toBe('openai')
    }
  )

  it('falls back voice/AI defaults to an already-configured non-org provider on signOutProxy (unless lockProvider)', async () => {
    const { fetchImpl, openExternal } = createVirtualProxyHarness()
    const dir = tempDir()
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
    await secrets.writeOpenAiApiKey('oa-existing-key')

    const service = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: {},
      isPackaged: true,
      now: () => 1_700_000_000_000,
      fetchImpl,
      openProxyExternal: openExternal
    })

    const signedIn = await service.connectProxy(ORG_A)
    expect(signedIn.voiceProviderId).toBe('org-proxy')
    expect(signedIn.aiProviderId).toBe('org-proxy')

    const signedOut = await service.signOutProxy()
    expect(signedOut.cards.find((c) => c.id === 'org-proxy')?.configured).toBe(false)
    expect(signedOut.voiceProviderId).toBe('openai')
    expect(signedOut.aiProviderId).toBe('openai')
    expect(signedOut.canTranscribe).toBe(true)
    expect(signedOut.canSummarize).toBe(true)

    const managedPath = join(dir, 'managed.json')
    writeFileSync(
      managedPath,
      JSON.stringify({ proxyUrl: ORG_A, orgName: 'Org A', lockProvider: true }),
      'utf8'
    )
    const lockedService = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: { MEETREC_MANAGED_CONFIG_PATH: managedPath },
      isPackaged: true,
      now: () => 1_700_000_000_000,
      fetchImpl,
      openProxyExternal: openExternal
    })
    await lockedService.connectProxy(ORG_A)
    const lockedOut = await lockedService.signOutProxy()
    expect(lockedOut.voiceProviderId).toBe('org-proxy')
    expect(lockedOut.aiProviderId).toBe('org-proxy')
  })
})
