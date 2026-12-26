import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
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

const servers: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve())
        })
    )
  )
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

async function startMockProxy(): Promise<{ baseUrl: string }> {
  let baseUrl = ''
  let tokenSeq = 0
  let pendingCode: { code: string; challenge: string; redirectUri: string } | null = null

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1')
    const body = await readBody(req)

    if (req.method === 'GET' && url.pathname === '/.well-known/meetrec-proxy.json') {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          version: 1,
          orgName: 'Animal Aid Unlimited',
          logoUrl: null,
          authMethod: 'pkce',
          authorizationEndpoint: `${baseUrl}/oauth/authorize`,
          tokenEndpoint: `${baseUrl}/oauth/token`,
          revokeEndpoint: `${baseUrl}/oauth/revoke`,
          apiBaseUrl: baseUrl,
          models: { voice: ['gpt-4o-transcribe-diarize'], ai: ['gpt-4.1-mini'] },
          capabilities: { diarize: true, maxUploadBytes: 10_485_760, maxChunkSeconds: 600 }
        })
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const challenge = url.searchParams.get('code_challenge') ?? ''
      const state = url.searchParams.get('state') ?? ''
      pendingCode = { code: 'pkce-code-1', challenge, redirectUri }
      res.statusCode = 302
      res.setHeader('Location', `${redirectUri}?code=pkce-code-1&state=${state}`)
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const params = new URLSearchParams(body)
      const verifier = params.get('code_verifier') ?? ''
      const expectedChallenge = createHash('sha256').update(verifier).digest('base64url')
      if (!pendingCode || expectedChallenge !== pendingCode.challenge) {
        res.statusCode = 400
        res.end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      pendingCode = null
      tokenSeq += 1
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          access_token: `jwt-access-${tokenSeq}`,
          token_type: 'Bearer',
          expires_in: 1800,
          refresh_token: `mr_rt_${tokenSeq}`,
          user: { email: 'priya@animalaidunlimited.org', name: 'Priya' }
        })
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      res.statusCode = 200
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ object: 'list', data: [] }))
      return
    }
    res.statusCode = 404
    res.end()
  })

  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Could not bind mock proxy')
  baseUrl = `http://127.0.0.1:${addr.port}`
  return { baseUrl }
}

async function followAuthorize(authUrl: string): Promise<void> {
  const first = await fetch(authUrl, { redirect: 'manual' })
  const callbackUrl = first.headers.get('location')
  if (!callbackUrl) throw new Error('Missing redirect')
  await fetch(callbackUrl)
}

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'meetrec-proxy-ctrl-'))
  dirs.push(root)
  return root
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

describe('ProxySettingsController cancel race & sign-out fallback', () => {
  it('clears tokens and leaves defaults untouched if cancelConnect fires while writeProxyOAuth is in flight', async () => {
    const proxy = await startMockProxy()
    const dir = tempDir()
    const devEnv = { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }
    await writeAppSettings(
      dir,
      { ...defaultAppSettings(), voiceProviderId: 'openai', aiProviderId: 'openai' },
      { isPackaged: false, env: devEnv }
    )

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
      env: devEnv,
      isPackaged: false,
      now: () => 1_700_000_000_000,
      openProxyExternal: followAuthorize
    })

    const connectCall = service.connectProxy(proxy.baseUrl)
    await writeEntered.promise

    // User cancels while writeProxyOAuth is still writing secrets.bin.
    const afterCancel = await service.cancelProxyConnect()
    writeRelease.resolve()
    const connectResult = await connectCall

    expect(afterCancel.proxy.connectPending).toBe(false)
    expect(await secrets.readProxyOAuth()).toBeNull()
    expect(connectResult.cards.find((c) => c.id === 'org-proxy')?.configured).toBe(false)
    expect(connectResult.voiceProviderId).toBe('openai')
    expect(connectResult.aiProviderId).toBe('openai')
    const saved = await readAppSettings(dir, { isPackaged: false, env: devEnv })
    expect(saved.settings.voiceProviderId).toBe('openai')
    expect(saved.settings.aiProviderId).toBe('openai')
  })

  it('clears tokens and reverts defaults if cancelConnect fires while saveSettings is in flight', async () => {
    const proxy = await startMockProxy()
    const dir = tempDir()
    const devEnv = { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
    const controller = new ProxySettingsController({
      secrets,
      env: () => devEnv,
      now: () => 1_700_000_000_000,
      isPackaged: () => false,
      openExternal: followAuthorize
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
      proxyUrl: proxy.baseUrl,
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

  it('skips cancel rollback when a newer connectProxy has already started and succeeded', async () => {
    const proxy = await startMockProxy()
    const dir = tempDir()
    const devEnv = { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
    const controller = new ProxySettingsController({
      secrets,
      env: () => devEnv,
      now: () => 1_700_000_000_000,
      isPackaged: () => false,
      openExternal: followAuthorize
    })

    let persisted: AppSettings = {
      ...defaultAppSettings(),
      voiceProviderId: 'openai',
      aiProviderId: 'openai'
    }
    const firstSaveEntered = deferred<void>()
    const firstSaveRelease = deferred<void>()
    let saveCalls = 0

    const firstAttempt = controller.connect({
      proxyUrl: proxy.baseUrl,
      managed: null,
      loadSettings: async () => persisted,
      saveSettings: async (next) => {
        saveCalls += 1
        if (saveCalls === 1) {
          firstSaveEntered.resolve()
          await firstSaveRelease.promise
        }
        persisted = next
      }
    })

    await firstSaveEntered.promise
    // Cancel attempt #1 while its saveSettings is paused, then immediately start attempt #2.
    controller.cancelConnect()

    await controller.connect({
      proxyUrl: proxy.baseUrl,
      managed: null,
      loadSettings: async () => persisted,
      saveSettings: async (next) => {
        persisted = next
      }
    })

    const secondTokens = await secrets.readProxyOAuth()
    expect(secondTokens?.accessToken).toBe('jwt-access-2')
    expect(persisted.voiceProviderId).toBe('org-proxy')
    expect(persisted.aiProviderId).toBe('org-proxy')

    // Now let cancelled attempt #1 finish -> must NOT erase attempt #2's tokens or defaults.
    firstSaveRelease.resolve()
    await firstAttempt

    expect((await secrets.readProxyOAuth())?.accessToken).toBe('jwt-access-2')
    expect(persisted.voiceProviderId).toBe('org-proxy')
    expect(persisted.aiProviderId).toBe('org-proxy')
  })

  it('falls back voice/AI defaults to an already-configured non-org provider on signOutProxy (unless lockProvider)', async () => {
    const proxy = await startMockProxy()
    const dir = tempDir()
    const devEnv = { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: plainStorage })
    await secrets.writeOpenAiApiKey('oa-existing-key')

    const service = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: devEnv,
      isPackaged: false,
      now: () => 1_700_000_000_000,
      openProxyExternal: followAuthorize,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('https://api.openai.com/')) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 })
        }
        return fetch(input, init)
      }) as typeof fetch
    })

    const signedIn = await service.connectProxy(proxy.baseUrl)
    expect(signedIn.voiceProviderId).toBe('org-proxy')
    expect(signedIn.aiProviderId).toBe('org-proxy')

    const signedOut = await service.signOutProxy()
    expect(signedOut.cards.find((c) => c.id === 'org-proxy')?.configured).toBe(false)
    expect(signedOut.voiceProviderId).toBe('openai')
    expect(signedOut.aiProviderId).toBe('openai')
    expect(signedOut.canTranscribe).toBe(true)
    expect(signedOut.canSummarize).toBe(true)

    // When managed.json has lockProvider: true, defaults stay on org-proxy even if OpenAI is configured.
    const managedPath = join(dir, 'managed.json')
    writeFileSync(
      managedPath,
      JSON.stringify({
        proxyUrl: proxy.baseUrl,
        orgName: 'Animal Aid Unlimited',
        lockProvider: true
      }),
      'utf8'
    )
    const lockedService = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: { ...devEnv, MEETREC_MANAGED_CONFIG_PATH: managedPath },
      isPackaged: false,
      now: () => 1_700_000_000_000,
      openProxyExternal: followAuthorize
    })
    await lockedService.connectProxy(proxy.baseUrl)
    const lockedOut = await lockedService.signOutProxy()
    expect(lockedOut.voiceProviderId).toBe('org-proxy')
    expect(lockedOut.aiProviderId).toBe('org-proxy')
  })
})
