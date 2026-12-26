import type {
  ManagedProxyInfo,
  ProxyDiscoveryInfo,
  ProxySettingsView
} from '../../shared/proxy-contract'
import { codeChallenge, codeVerifier, oauthState } from '../oauth/pkce'
import { openLoopback } from '../oauth/loopback'
import { isProviderConfigured } from '../providers/auth'
import { PROVIDER_IDS, type ProviderId } from '../providers/ids'
import {
  PROXY_OAUTH_TIMEOUT_MS,
  ProxyRefreshCoordinator,
  buildProxyAuthorizeUrl,
  exchangeProxyCode,
  revokeProxyToken,
  validateProxySession,
  type ProxyValidation
} from '../providers/proxy-auth'
import { discoverProxy } from '../providers/proxy-discovery'
import {
  createProxyFetch,
  type ProxyHttpOptions,
  type ProxyLookupFn
} from '../providers/proxy-http'
import { validateProxyUrl } from '../providers/proxy-url'
import { applyRoleList } from './model-cache'
import type { ProxyOAuthTokenSet } from './secret-codec'
import type { SecretStore } from './secret-store'
import type { AppSettings } from './settings-file'

export interface ProxyControllerDeps {
  secrets: SecretStore
  env: () => NodeJS.ProcessEnv
  now: () => number
  isPackaged: () => boolean
  fetchImpl?: typeof fetch
  lookupImpl?: ProxyLookupFn
  openExternal?: (url: string) => Promise<void>
  oauthTimeoutMs?: number
}

export class ProxySettingsController {
  private readonly refreshCoordinator = new ProxyRefreshCoordinator()
  private persistChain: Promise<void> = Promise.resolve()
  private latestConnectAttempt = 0
  private cancelledAttempt = 0
  private connectCancel: (() => void) | null = null
  private connectPending = false
  private connectError: string | null = null

  constructor(private readonly deps: ProxyControllerDeps) {}

  private isAttemptActive(attemptId: number): boolean {
    return attemptId === this.latestConnectAttempt && attemptId > this.cancelledAttempt
  }

  private serializePersist<T>(work: () => Promise<T>): Promise<T> {
    const run = this.persistChain.then(work, work)
    this.persistChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  httpOptions(): ProxyHttpOptions {
    return {
      isPackaged: this.deps.isPackaged(),
      env: this.deps.env(),
      lookupImpl: this.deps.lookupImpl
    }
  }

  proxyFetch(): typeof fetch {
    return this.deps.fetchImpl ?? createProxyFetch(this.httpOptions())
  }

  view(
    settings: AppSettings,
    tokens: ProxyOAuthTokenSet | null,
    managed: ManagedProxyInfo | null
  ): ProxySettingsView {
    return {
      baseUrl: settings.proxy?.baseUrl ?? managed?.proxyUrl ?? null,
      orgName: settings.proxy?.orgName ?? managed?.orgName ?? null,
      logoUrl: settings.proxy?.logoUrl ?? null,
      capabilities: settings.proxy?.capabilities ?? null,
      accountEmail: tokens?.accountEmail ?? null,
      accountName: tokens?.accountName ?? null,
      connectPending: this.connectPending,
      connectError: this.connectError,
      managed
    }
  }

  async discover(rawProxyUrl: string): Promise<{ baseUrl: string; discovery: ProxyDiscoveryInfo }> {
    return discoverProxy(rawProxyUrl, {
      ...this.httpOptions(),
      fetchImpl: this.deps.fetchImpl
    })
  }

  async connect(input: {
    proxyUrl?: string
    managed: ManagedProxyInfo | null
    loadSettings: () => Promise<AppSettings>
    saveSettings: (next: AppSettings) => Promise<void>
  }): Promise<void> {
    const settings = await input.loadSettings()
    const targetUrl = resolveTargetProxyUrl(input.proxyUrl, input.managed, settings)
    const validatedTarget = validateProxyUrl(targetUrl, this.httpOptions())

    this.latestConnectAttempt += 1
    const attemptId = this.latestConnectAttempt
    this.connectCancel?.()
    this.connectCancel = null
    this.connectPending = true
    this.connectError = null

    try {
      const { baseUrl, discovery } = await this.discover(validatedTarget)
      if (!this.isAttemptActive(attemptId)) return

      const verifier = codeVerifier()
      const state = oauthState()
      const session = await openLoopback({
        expectedState: state,
        timeoutMs: this.deps.oauthTimeoutMs ?? PROXY_OAUTH_TIMEOUT_MS,
        publicHost: '127.0.0.1'
      })
      if (!this.isAttemptActive(attemptId)) {
        session.cancel()
        return
      }
      this.connectCancel = () => {
        session.cancel()
      }

      const authUrl = buildProxyAuthorizeUrl({
        authorizationEndpoint: discovery.authorizationEndpoint,
        expectedOrigin: baseUrl,
        redirectUri: session.redirectUri,
        codeChallenge: codeChallenge(verifier),
        state,
        isPackaged: this.deps.isPackaged(),
        env: this.deps.env()
      })
      if (!this.deps.openExternal) {
        session.cancel()
        throw new Error('Browser sign-in is unavailable.')
      }
      await this.deps.openExternal(authUrl)

      const code = await session.result
      if (!this.isAttemptActive(attemptId)) return

      const tokens = await exchangeProxyCode({
        tokenEndpoint: discovery.tokenEndpoint,
        expectedOrigin: baseUrl,
        code,
        redirectUri: session.redirectUri,
        codeVerifier: verifier,
        now: this.deps.now(),
        fetchImpl: this.proxyFetch(),
        httpOptions: this.httpOptions()
      })
      if (!this.isAttemptActive(attemptId)) return

      await this.serializePersist(async () => {
        if (!this.isAttemptActive(attemptId)) return

        await this.deps.secrets.writeProxyOAuth(tokens)
        if (!this.isAttemptActive(attemptId)) {
          if (this.latestConnectAttempt === attemptId) {
            await this.deps.secrets.clearProxyOAuth().catch(() => undefined)
          }
          return
        }

        const latest = await input.loadSettings()
        if (!this.isAttemptActive(attemptId)) {
          if (this.latestConnectAttempt === attemptId) {
            await this.deps.secrets.clearProxyOAuth().catch(() => undefined)
          }
          return
        }
        const previousVoice = latest.voiceProviderId
        const previousAi = latest.aiProviderId
        const fetchedAt = new Date(this.deps.now()).toISOString()
        let updated: AppSettings = {
          ...latest,
          proxy: {
            baseUrl,
            orgName: discovery.orgName,
            logoUrl: discovery.logoUrl,
            discovery,
            capabilities: discovery.capabilities
          }
        }
        updated = applyRoleList(updated, 'org-proxy', 'voice', discovery.models.voice, fetchedAt)
        updated = applyRoleList(updated, 'org-proxy', 'ai', discovery.models.ai, fetchedAt)
        updated = { ...updated, voiceProviderId: 'org-proxy', aiProviderId: 'org-proxy' }
        await input.saveSettings(updated)

        if (!this.isAttemptActive(attemptId) && this.latestConnectAttempt === attemptId) {
          await this.deps.secrets.clearProxyOAuth().catch(() => undefined)
          const current = await input.loadSettings().catch(() => null)
          if (current && this.latestConnectAttempt === attemptId) {
            await input
              .saveSettings({
                ...current,
                voiceProviderId: previousVoice,
                aiProviderId: previousAi
              })
              .catch(() => undefined)
          }
        }
      })
    } catch (err) {
      if (this.isAttemptActive(attemptId)) {
        const message = err instanceof Error ? err.message : 'Organization sign-in failed.'
        if (message !== 'Sign-in cancelled.') {
          this.connectError = message
          throw err instanceof Error ? err : new Error(message)
        }
      }
    } finally {
      if (attemptId === this.latestConnectAttempt) {
        this.connectPending = false
        this.connectCancel = null
      }
    }
  }

  cancelConnect(): void {
    this.cancelledAttempt = this.latestConnectAttempt
    this.connectCancel?.()
    this.connectCancel = null
    this.connectPending = false
  }

  async signOut(input: {
    settings: AppSettings
    managed: ManagedProxyInfo | null
    saveSettings: (next: AppSettings) => Promise<void>
  }): Promise<ProviderId | null> {
    this.cancelConnect()
    this.connectError = null
    const tokens = await this.deps.secrets.readProxyOAuth()
    const revokeEndpoint = input.settings.proxy?.discovery.revokeEndpoint
    const baseUrl = input.settings.proxy?.baseUrl
    if (tokens && revokeEndpoint && baseUrl) {
      await revokeProxyToken({
        revokeEndpoint,
        expectedOrigin: baseUrl,
        token: tokens.refreshToken,
        fetchImpl: this.proxyFetch(),
        httpOptions: this.httpOptions()
      }).catch(() => undefined)
    }
    return this.serializePersist(async () => {
      await this.deps.secrets.clearProxyOAuth()

      if (input.managed?.lockProvider) return null
      const usesOrgVoice = input.settings.voiceProviderId === 'org-proxy'
      const usesOrgAi = input.settings.aiProviderId === 'org-proxy'
      if (!usesOrgVoice && !usesOrgAi) return null

      const bag = await this.deps.secrets.readBag()
      const secretsView = {
        xaiApiKey: bag.xaiApiKey,
        openaiApiKey: bag.openaiApiKey,
        xaiOAuth: Boolean(bag.xaiOAuth),
        proxyOAuth: false
      }
      const env = this.deps.env()
      const fallback =
        PROVIDER_IDS.find(
          (id) => id !== 'org-proxy' && isProviderConfigured(id, secretsView, env)
        ) ?? null
      if (!fallback) return null

      await input.saveSettings({
        ...input.settings,
        voiceProviderId: usesOrgVoice ? fallback : input.settings.voiceProviderId,
        aiProviderId: usesOrgAi ? fallback : input.settings.aiProviderId
      })
      return fallback
    })
  }

  async readAccessToken(settings: AppSettings): Promise<string | null> {
    const proxy = settings.proxy
    if (!proxy) return null
    const fresh = await this.refreshCoordinator.ensureFresh({
      secrets: this.deps.secrets,
      baseUrl: proxy.baseUrl,
      tokenEndpoint: proxy.discovery.tokenEndpoint,
      now: this.deps.now,
      fetchImpl: this.proxyFetch(),
      httpOptions: this.httpOptions()
    })
    return fresh?.accessToken ?? null
  }

  async refreshOnUnauthorized(settings: AppSettings, failedToken: string): Promise<string | null> {
    const proxy = settings.proxy
    if (!proxy) return null
    const refreshed = await this.refreshCoordinator.ensureFresh({
      secrets: this.deps.secrets,
      baseUrl: proxy.baseUrl,
      tokenEndpoint: proxy.discovery.tokenEndpoint,
      failedAccessToken: failedToken,
      now: this.deps.now,
      fetchImpl: this.proxyFetch(),
      httpOptions: this.httpOptions()
    })
    return refreshed?.accessToken ?? null
  }

  async validateLive(settings: AppSettings): Promise<ProxyValidation> {
    const proxy = settings.proxy
    if (!proxy) {
      return { ok: false, message: 'Organization proxy is not configured.' }
    }
    const token = await this.readAccessToken(settings)
    if (!token) {
      return { ok: false, message: 'Not signed in to the organization proxy.' }
    }
    return validateProxySession({
      baseUrl: proxy.baseUrl,
      token,
      fetchImpl: this.proxyFetch(),
      httpOptions: this.httpOptions(),
      onUnauthorized: (failedToken) => this.refreshOnUnauthorized(settings, failedToken)
    })
  }
}

function resolveTargetProxyUrl(
  requested: string | undefined,
  managed: ManagedProxyInfo | null,
  settings: AppSettings
): string {
  const trimmed = requested?.trim() ?? ''
  if (managed?.lockProvider) {
    if (trimmed && trimmed.replace(/\/+$/, '') !== managed.proxyUrl) {
      throw new Error('Your organization manages the proxy URL.')
    }
    return managed.proxyUrl
  }
  const chosen = trimmed || managed?.proxyUrl || settings.proxy?.baseUrl || ''
  if (!chosen) throw new Error('Enter an organization proxy URL.')
  return chosen
}
