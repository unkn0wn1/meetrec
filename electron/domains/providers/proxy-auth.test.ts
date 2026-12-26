import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readAppSettings } from '../settings/settings-file'
import { SettingsService } from '../settings/settings-service'
import { SecretStore, type SafeStorageLike } from '../settings/secret-store'
import { ProxyRefreshCoordinator } from './proxy-auth'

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

interface MockProxyState {
  baseUrl: string
  activeAccessToken: string
  activeRefreshToken: string
  usedRefreshTokens: Set<string>
  refreshCalls: number
  revokeCalls: string[]
  sessionRevoked: boolean
  pendingCode: { code: string; challenge: string; redirectUri: string } | null
}

async function startMockProxy(options?: { refreshDelayMs?: number }): Promise<MockProxyState> {
  let tokenSeq = 0
  const state: MockProxyState = {
    baseUrl: '',
    activeAccessToken: '',
    activeRefreshToken: '',
    usedRefreshTokens: new Set(),
    refreshCalls: 0,
    revokeCalls: [],
    sessionRevoked: false,
    pendingCode: null
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', state.baseUrl || 'http://127.0.0.1')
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
          authorizationEndpoint: `${state.baseUrl}/oauth/authorize`,
          tokenEndpoint: `${state.baseUrl}/oauth/token`,
          revokeEndpoint: `${state.baseUrl}/oauth/revoke`,
          apiBaseUrl: state.baseUrl,
          models: {
            voice: ['gpt-4o-transcribe-diarize'],
            ai: ['gpt-4.1-mini']
          },
          capabilities: {
            diarize: true,
            maxUploadBytes: 10_485_760,
            maxChunkSeconds: 600
          }
        })
      )
      return
    }

    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      expect(url.searchParams.get('client_id')).toBe('meetrec-desktop')
      expect(url.searchParams.get('response_type')).toBe('code')
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const challenge = url.searchParams.get('code_challenge') ?? ''
      const oauthState = url.searchParams.get('state') ?? ''
      state.pendingCode = { code: 'pkce-code-1', challenge, redirectUri }
      res.statusCode = 302
      res.setHeader('Location', `${redirectUri}?code=pkce-code-1&state=${oauthState}`)
      res.end()
      return
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const params = new URLSearchParams(body)
      const grantType = params.get('grant_type')
      if (grantType === 'authorization_code') {
        const pending = state.pendingCode
        const verifier = params.get('code_verifier') ?? ''
        const expectedChallenge = createHash('sha256').update(verifier).digest('base64url')
        if (
          !pending ||
          params.get('code') !== pending.code ||
          params.get('redirect_uri') !== pending.redirectUri ||
          expectedChallenge !== pending.challenge
        ) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        state.pendingCode = null
        tokenSeq += 1
        state.activeAccessToken = `jwt-access-${tokenSeq}`
        state.activeRefreshToken = `mr_rt_${tokenSeq}`
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            access_token: state.activeAccessToken,
            token_type: 'Bearer',
            expires_in: 1800,
            refresh_token: state.activeRefreshToken,
            user: { email: 'vet@animalaid.org', name: 'Dr. Priya' }
          })
        )
        return
      }

      if (grantType === 'refresh_token') {
        state.refreshCalls += 1
        if (options?.refreshDelayMs) {
          await new Promise((r) => setTimeout(r, options.refreshDelayMs))
        }
        const rt = params.get('refresh_token') ?? ''
        if (
          state.sessionRevoked ||
          state.usedRefreshTokens.has(rt) ||
          rt !== state.activeRefreshToken
        ) {
          state.sessionRevoked = true
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token reused' }))
          return
        }
        state.usedRefreshTokens.add(rt)
        tokenSeq += 1
        state.activeAccessToken = `jwt-access-${tokenSeq}`
        state.activeRefreshToken = `mr_rt_${tokenSeq}`
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            access_token: state.activeAccessToken,
            token_type: 'Bearer',
            expires_in: 1800,
            refresh_token: state.activeRefreshToken,
            user: { email: 'vet@animalaid.org', name: 'Dr. Priya' }
          })
        )
        return
      }
    }

    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const params = new URLSearchParams(body)
      state.revokeCalls.push(params.get('token') ?? '')
      state.sessionRevoked = true
      res.statusCode = 200
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const auth = req.headers.authorization ?? ''
      if (state.sessionRevoked || auth !== `Bearer ${state.activeAccessToken}`) {
        res.statusCode = 401
        res.end(JSON.stringify({ error: { message: 'expired' } }))
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-4o-transcribe-diarize' }, { id: 'gpt-4.1-mini' }]
        })
      )
      return
    }

    res.statusCode = 404
    res.end()
  })

  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Could not bind mock proxy')
  state.baseUrl = `http://127.0.0.1:${addr.port}`
  return state
}

function makeEncryptedStorage(): { storage: SafeStorageLike; encryptCalls: number } {
  const tracker = { encryptCalls: 0 }
  const storage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => {
      tracker.encryptCalls += 1
      return Buffer.from(`ENC:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8')
    },
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('corrupt')
      return Buffer.from(text.slice(4), 'base64').toString('utf8')
    }
  }
  return {
    storage,
    get encryptCalls() {
      return tracker.encryptCalls
    }
  }
}

describe('org-proxy OAuth PKCE flow, safeStorage persistence & refresh deduplication', () => {
  it('completes end-to-end PKCE sign-in, encrypts tokens in safeStorage, and revokes on sign-out', async () => {
    const proxy = await startMockProxy()
    const dir = tempDir()
    const enc = makeEncryptedStorage()
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: enc.storage })
    const devEnv = { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }

    const service = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: devEnv,
      isPackaged: false,
      now: () => 1_700_000_000_000,
      openProxyExternal: async (authUrl) => {
        // Simulate system browser following proxy /oauth/authorize -> 302 -> loopback /callback.
        const first = await fetch(authUrl, { redirect: 'manual' })
        expect(first.status).toBe(302)
        const callbackUrl = first.headers.get('location')
        expect(callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback\?/)
        const done = await fetch(callbackUrl!)
        expect(done.status).toBe(200)
      }
    })

    const status = await service.connectProxy(proxy.baseUrl)
    const card = status.cards.find((c) => c.id === 'org-proxy')
    expect(status.voiceProviderId).toBe('org-proxy')
    expect(status.aiProviderId).toBe('org-proxy')
    expect(card?.configured).toBe(true)
    expect(card?.live).toBe('ok')
    expect(card?.label).toBe('Animal Aid Unlimited')
    expect(card?.statusLabel).toBe('Signed in as vet@animalaid.org.')
    expect(status.proxy.baseUrl).toBe(proxy.baseUrl)
    expect(status.proxy.accountEmail).toBe('vet@animalaid.org')
    expect(status.proxy.accountName).toBe('Dr. Priya')
    expect(status.proxy.capabilities).toEqual({
      diarize: true,
      maxUploadBytes: 10_485_760,
      maxChunkSeconds: 600
    })

    // Tokens are encrypted via safeStorage in secrets.bin, and never written to settings.json.
    expect(enc.encryptCalls).toBeGreaterThan(0)
    const rawSecrets = readFileSync(secrets.filePath()).toString('utf8')
    expect(rawSecrets).toContain('meetrec-secret-v1')
    expect(rawSecrets).not.toContain('jwt-access-1')
    expect(rawSecrets).not.toContain('mr_rt_1')

    const savedSettings = await readAppSettings(dir, { isPackaged: false, env: devEnv })
    expect(savedSettings.settings.proxy?.orgName).toBe('Animal Aid Unlimited')
    expect(JSON.stringify(savedSettings.settings)).not.toContain('jwt-access-1')
    expect(JSON.stringify(savedSettings.settings)).not.toContain('mr_rt_1')

    // Sign out revokes refresh token at /oauth/revoke and clears secrets.
    const signedOut = await service.signOutProxy()
    expect(proxy.revokeCalls).toEqual(['mr_rt_1'])
    expect(signedOut.cards.find((c) => c.id === 'org-proxy')?.configured).toBe(false)
    expect(await secrets.readProxyOAuth()).toBeNull()
  })

  it('deduplicates concurrent refresh_token rotations so rotating tokens never race', async () => {
    const proxy = await startMockProxy({ refreshDelayMs: 40 })
    const dir = tempDir()
    const enc = makeEncryptedStorage()
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: enc.storage })

    // Seed an active token pair on both mock proxy and encrypted store.
    proxy.activeAccessToken = 'jwt-expired-1'
    proxy.activeRefreshToken = 'mr_rt_initial'
    await secrets.writeProxyOAuth({
      accessToken: 'jwt-expired-1',
      refreshToken: 'mr_rt_initial',
      expiresAt: 1_700_000_000_000 + 1_800_000,
      accountEmail: 'vet@animalaid.org',
      accountName: 'Dr. Priya'
    })

    const coordinator = new ProxyRefreshCoordinator()
    const httpOptions = {
      isPackaged: false,
      env: { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }
    }
    const now = () => 1_700_000_000_000

    // Fire 5 concurrent 401 refresh calls simultaneously.
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        coordinator.ensureFresh({
          secrets,
          baseUrl: proxy.baseUrl,
          tokenEndpoint: `${proxy.baseUrl}/oauth/token`,
          failedAccessToken: 'jwt-expired-1',
          now,
          httpOptions
        })
      )
    )

    expect(proxy.refreshCalls).toBe(1)
    expect(proxy.sessionRevoked).toBe(false)
    for (const item of results) {
      expect(item?.accessToken).toBe('jwt-access-1')
      expect(item?.refreshToken).toBe('mr_rt_1')
    }

    // A staggered late 401 still reporting the old 'jwt-expired-1' reuses the rotated token without refreshing again.
    const late = await coordinator.ensureFresh({
      secrets,
      baseUrl: proxy.baseUrl,
      tokenEndpoint: `${proxy.baseUrl}/oauth/token`,
      failedAccessToken: 'jwt-expired-1',
      now,
      httpOptions
    })
    expect(proxy.refreshCalls).toBe(1)
    expect(late?.accessToken).toBe('jwt-access-1')
  })

  it('cancels an in-flight proxy connect loopback cleanly', async () => {
    const proxy = await startMockProxy()
    const dir = tempDir()
    const enc = makeEncryptedStorage()
    const secrets = new SecretStore({ userDataDir: () => dir, safeStorage: enc.storage })

    let openedResolve!: () => void
    const opened = new Promise<void>((resolve) => {
      openedResolve = resolve
    })

    const service = new SettingsService({
      secrets,
      userDataDir: () => dir,
      env: { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' },
      isPackaged: false,
      openProxyExternal: async () => {
        openedResolve()
      }
    })

    const connectPromise = service.connectProxy(proxy.baseUrl)
    await opened
    const afterCancel = await service.cancelProxyConnect()
    await connectPromise

    expect(afterCancel.proxy.connectPending).toBe(false)
    expect(afterCancel.proxy.connectError).toBeNull()
    expect(await secrets.readProxyOAuth()).toBeNull()
  })
})

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'meetrec-proxy-auth-'))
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
