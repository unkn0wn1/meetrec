import type {
  ManagedProxyInfo,
  ProxyDiscoveryInfo,
  ProxySettingsView
} from '../../shared/proxy-contract'
import { codeChallenge, codeVerifier, oauthState } from '../oauth/pkce'
import { openLoopback } from '../oauth/loopback'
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
  private connectGeneration = 0
  private connectCancel: (() => void) | null = null
  private connectPending = false
  private connectError: string | null = null

  constructor(private readonly deps: ProxyControllerDeps) {}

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

    this.connectGeneration += 1
    const generation = this.connectGeneration
    this.connectCancel?.()
    this.connectCancel = null
    this.connectPending = true
    this.connectError = null

    try {
      const { baseUrl, discovery } = await this.discover(validatedTarget)
      if (generation !== this.connectGeneration) return

      const verifier = codeVerifier()
      const state = oauthState()
      const session = await openLoopback({
        expectedState: state,
        timeoutMs: this.deps.oauthTimeoutMs ?? PROXY_OAUTH_TIMEOUT_MS,
        publicHost: '127.0.0.1'
      })
      if (generation !== this.connectGeneration) {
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
      if (generation !== this.connectGeneration) return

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
      if (generation !== this.connectGeneration) return

      await this.deps.secrets.writeProxyOAuth(tokens)

      const latest = await input.loadSettings()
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
      if (input.managed?.lockProvider) {
        updated = { ...updated, voiceProviderId: 'org-proxy', aiProviderId: 'org-proxy' }
      }
      await input.saveSettings(updated)
    } catch (err) {
      if (generation === this.connectGeneration) {
        const message = err instanceof Error ? err.message : 'Organization sign-in failed.'
        if (message !== 'Sign-in cancelled.') {
          this.connectError = message
          throw err instanceof Error ? err : new Error(message)
        }
      }
    } finally {
      if (generation === this.connectGeneration) {
        this.connectPending = false
        this.connectCancel = null
      }
    }
  }

  cancelConnect(): void {
    this.connectGeneration += 1
    this.connectCancel?.()
    this.connectCancel = null
    this.connectPending = false
  }

  async signOut(settings: AppSettings): Promise<void> {
    this.cancelConnect()
    this.connectError = null
    const tokens = await this.deps.secrets.readProxyOAuth()
    const revokeEndpoint = settings.proxy?.discovery.revokeEndpoint
    const baseUrl = settings.proxy?.baseUrl
    if (tokens && revokeEndpoint && baseUrl) {
      await revokeProxyToken({
        revokeEndpoint,
        expectedOrigin: baseUrl,
        token: tokens.refreshToken,
        fetchImpl: this.proxyFetch(),
        httpOptions: this.httpOptions()
      }).catch(() => undefined)
    }
    await this.deps.secrets.clearProxyOAuth()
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
