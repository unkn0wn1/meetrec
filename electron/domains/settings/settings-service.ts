import type { RecordingDestination } from '../../shared/destination'
import type {
  CaptureDeviceSelection,
  ManagedProxyInfo,
  ProviderId,
  ProviderRole,
  ProxyDiscoveryInfo,
  SettingsStatus
} from '../../shared/ipc-contract'
import { isProviderConfigured, type ActiveAuth, type StoredSecretsView } from '../providers/auth'
import { PROVIDER_IDS } from '../providers/ids'
import {
  buildSettingsSnapshot,
  snapshotOauthFrom,
  type LiveEntry,
  type ProbePair
} from './card-snapshot'
import { loadManagedConfig } from './managed-config'
import { OAuthSession } from './oauth-session'
import {
  applyDefaultProvider,
  applyModelSelection,
  requireProviderId,
  resolveRoleAuth,
  runLiveValidation,
  runProviderTest,
  runSettingsMigration,
  toSecretsView
} from './provider-probe-runner'
import { readProviderToken } from './provider-token'
import { ProxySettingsController } from './proxy-controller'
import type { SettingsServiceDeps } from './settings-deps'
import { readAppSettings, writeAppSettings, type AppSettings } from './settings-file'

export type { SettingsServiceDeps }

export class SettingsService {
  private readonly live = new Map<ProviderId, LiveEntry>()
  private readonly probes = new Map<ProviderId, ProbePair>()
  private readonly liveInflight = new Map<ProviderId, Promise<void>>()
  private migrated = false
  private migrating: Promise<void> | null = null
  private afterAutoRecord: (() => void) | null = null
  private readonly session: OAuthSession
  private readonly proxy: ProxySettingsController

  constructor(private readonly deps: SettingsServiceDeps) {
    this.session = deps.session ?? new OAuthSession()
    this.proxy = new ProxySettingsController({
      secrets: deps.secrets,
      env: () => this.env(),
      now: () => this.now(),
      isPackaged: () => this.isPackaged(),
      fetchImpl: deps.fetchImpl,
      lookupImpl: deps.lookupImpl,
      openExternal: deps.openProxyExternal ?? deps.openExternal,
      oauthTimeoutMs: deps.proxyOauthTimeoutMs
    })
  }

  async status(): Promise<SettingsStatus> {
    return this.snapshot()
  }
  async setVoiceDefault(provider: ProviderId): Promise<SettingsStatus> {
    return this.setDefault(provider, 'voice')
  }
  async setAiDefault(provider: ProviderId): Promise<SettingsStatus> {
    return this.setDefault(provider, 'ai')
  }

  async setModel(
    provider: ProviderId,
    role: ProviderRole,
    modelId: string
  ): Promise<SettingsStatus> {
    const next = applyModelSelection(await this.loadSettings(), provider, role, modelId)
    await this.saveSettings(next)
    const pair = this.probes.get(provider)
    if (pair) this.probes.set(provider, { ...pair, [role]: { state: 'idle', message: '' } })
    return this.snapshot()
  }

  async setXaiKey(key: string): Promise<SettingsStatus> {
    await this.deps.secrets.writeXaiApiKey(key)
    return this.afterCredentialChange('xai-key')
  }
  async clearXaiKey(): Promise<SettingsStatus> {
    await this.deps.secrets.clearXaiApiKey()
    return this.afterCredentialChange('xai-key')
  }
  async setOpenAiKey(key: string): Promise<SettingsStatus> {
    await this.deps.secrets.writeOpenAiApiKey(key)
    return this.afterCredentialChange('openai')
  }
  async clearOpenAiKey(): Promise<SettingsStatus> {
    await this.deps.secrets.clearOpenAiApiKey()
    return this.afterCredentialChange('openai')
  }

  async startXaiOAuth(): Promise<SettingsStatus> {
    this.clearCard('xai-oauth')
    await this.session.beginDeviceFlow({
      fetchImpl: this.deps.fetchImpl,
      now: this.now(),
      openExternal: this.deps.openExternal
    })
    return this.snapshot()
  }

  async pollXaiOAuth(): Promise<SettingsStatus> {
    const result = await this.session.pollDeviceFlow({
      secrets: this.deps.secrets,
      fetchImpl: this.deps.fetchImpl,
      now: this.now()
    })
    if (result.kind === 'pending') return this.snapshot()
    if (result.kind === 'signed-in') return this.afterCredentialChange('xai-oauth')
    if (result.clearCard) this.clearCard('xai-oauth')
    this.live.set('xai-oauth', { state: 'bad', message: result.message })
    return this.snapshot()
  }

  async signOutXaiOAuth(): Promise<SettingsStatus> {
    this.session.clear()
    await this.deps.secrets.clearXaiOAuth()
    this.clearCard('xai-oauth')
    return this.snapshot()
  }

  async discoverProxy(proxyUrl: string): Promise<ProxyDiscoveryInfo> {
    return (await this.proxy.discover(proxyUrl)).discovery
  }

  async connectProxy(proxyUrl?: string): Promise<SettingsStatus> {
    const managed = await this.managedConfig()
    await this.proxy.connect({
      proxyUrl,
      managed,
      loadSettings: () => this.loadSettings(),
      saveSettings: (next) => this.saveSettings(next)
    })
    return this.afterCredentialChange('org-proxy')
  }

  async cancelProxyConnect(): Promise<SettingsStatus> {
    this.proxy.cancelConnect()
    return this.snapshot()
  }

  async signOutProxy(): Promise<SettingsStatus> {
    const [settings, managed] = await Promise.all([this.loadSettings(), this.managedConfig()])
    const fallback = await this.proxy.signOut({
      settings,
      managed,
      saveSettings: (next) => this.saveSettings(next)
    })
    this.clearCard('org-proxy')
    if (fallback && !this.live.has(fallback)) await this.checkLive(fallback)
    return this.snapshot()
  }

  async validate(): Promise<SettingsStatus> {
    await this.migrateIfNeeded()
    const secrets = await this.secretView()
    const configured = PROVIDER_IDS.filter((id) => isProviderConfigured(id, secrets, this.env()))
    await Promise.all(configured.map((id) => this.checkLive(id)))
    return this.snapshot()
  }

  async testProvider(provider: ProviderId): Promise<SettingsStatus> {
    requireProviderId(provider)
    const settings = await this.loadSettings()
    const token = await this.tokenFor(provider, settings)
    if (!token) this.live.delete(provider)
    const { probes, nextSettings } = await runProviderTest({
      provider,
      settings,
      proxy: this.proxy,
      token,
      nowIso: new Date(this.now()).toISOString(),
      fetchImpl: this.deps.fetchImpl,
      checkLive: (id) => this.checkLive(id)
    })
    this.probes.set(provider, probes)
    if (nextSettings !== settings) await this.saveSettings(nextSettings)
    return this.snapshot()
  }

  watchAutoRecord(listener: () => void): void {
    this.afterAutoRecord = listener
  }

  async setDestination(destination: RecordingDestination): Promise<SettingsStatus> {
    return this.patchSettings((s) => (s.destination === destination ? null : { ...s, destination }))
  }

  async setAutoRecord(enabled: boolean): Promise<SettingsStatus> {
    return this.patchSettings(
      (s) => (s.autoRecord === enabled ? null : { ...s, autoRecord: enabled }),
      () => this.afterAutoRecord?.()
    )
  }

  async setSilenceAutoStop(enabled: boolean, seconds: number): Promise<SettingsStatus> {
    return this.patchSettings((s) =>
      s.silenceAutoStop === enabled && s.silenceAutoStopSeconds === seconds
        ? null
        : { ...s, silenceAutoStop: enabled, silenceAutoStopSeconds: seconds }
    )
  }

  async setCaptureDevices(capture: CaptureDeviceSelection): Promise<SettingsStatus> {
    return this.patchSettings((s) =>
      s.capture.micId === capture.micId && s.capture.renderId === capture.renderId
        ? null
        : { ...s, capture }
    )
  }

  async completeOnboarding(): Promise<SettingsStatus> {
    return this.patchSettings((s) =>
      s.onboardingCompleted ? null : { ...s, onboardingCompleted: true }
    )
  }

  async setShowConsentReminder(enabled: boolean): Promise<SettingsStatus> {
    return this.patchSettings((s) =>
      s.showConsentReminder === enabled ? null : { ...s, showConsentReminder: enabled }
    )
  }

  async isTrayNoticeShown(): Promise<boolean> {
    return (await this.loadSettings()).trayNoticeShown
  }

  async markTrayNoticeShown(): Promise<void> {
    const current = await this.loadSettings()
    if (!current.trayNoticeShown) {
      await this.saveSettings({ ...current, trayNoticeShown: true })
    }
  }

  async readRawSettings(): Promise<AppSettings> {
    return this.loadSettings()
  }

  private async patchSettings(
    mutate: (current: AppSettings) => AppSettings | null,
    onChanged?: () => void
  ): Promise<SettingsStatus> {
    const next = mutate(await this.loadSettings())
    if (next) {
      await this.saveSettings(next)
      onChanged?.()
    }
    return this.snapshot()
  }

  async readAuth(role: ProviderRole): Promise<ActiveAuth> {
    const [settings, managed] = await Promise.all([this.loadSettings(), this.managedConfig()])
    return resolveRoleAuth({
      role,
      settings,
      managed,
      proxy: this.proxy,
      tokenFor: (id, s) => this.tokenFor(id, s)
    })
  }

  private async setDefault(provider: ProviderId, role: ProviderRole): Promise<SettingsStatus> {
    const [settings, managed] = await Promise.all([this.loadSettings(), this.managedConfig()])
    await this.saveSettings(applyDefaultProvider(settings, provider, role, managed))
    if (
      isProviderConfigured(provider, await this.secretView(), this.env()) &&
      !this.live.has(provider)
    ) {
      await this.checkLive(provider)
    }
    return this.snapshot()
  }

  private async afterCredentialChange(provider: ProviderId): Promise<SettingsStatus> {
    this.clearCard(provider)
    if (isProviderConfigured(provider, await this.secretView(), this.env())) {
      await this.checkLive(provider)
    }
    return this.snapshot()
  }

  private clearCard(provider: ProviderId): void {
    this.live.delete(provider)
    this.probes.delete(provider)
  }

  private checkLive(provider: ProviderId): Promise<void> {
    const existing = this.liveInflight.get(provider)
    if (existing) return existing
    const job = this.runLive(provider).finally(() => {
      this.liveInflight.delete(provider)
    })
    this.liveInflight.set(provider, job)
    return job
  }

  private async runLive(provider: ProviderId): Promise<void> {
    const settings = await this.loadSettings()
    const outcome = await runLiveValidation({
      provider,
      settings,
      proxy: this.proxy,
      tokenFor: (id, s) => this.tokenFor(id, s),
      fetchImpl: this.deps.fetchImpl
    })
    if (outcome.clear) this.live.delete(provider)
    else if (outcome.entry) this.live.set(provider, outcome.entry)
  }

  private async tokenFor(provider: ProviderId, settings?: AppSettings): Promise<string | null> {
    if (provider === 'org-proxy') {
      return this.proxy.readAccessToken(settings ?? (await this.loadSettings()))
    }
    return readProviderToken({
      provider,
      secrets: this.deps.secrets,
      secretView: () => this.secretView(),
      env: this.env(),
      now: this.now(),
      fetchImpl: this.deps.fetchImpl
    })
  }

  private async snapshot(): Promise<SettingsStatus> {
    await this.migrateIfNeeded()
    const [parsed, bag, managed] = await Promise.all([
      readAppSettings(this.deps.userDataDir(), this.proxyUrlOptions()),
      this.deps.secrets.readBag(),
      this.managedConfig()
    ])
    return buildSettingsSnapshot({
      settings: parsed.settings,
      secrets: toSecretsView(bag),
      env: this.env(),
      live: Object.fromEntries(this.live) as Partial<Record<ProviderId, LiveEntry>>,
      probes: Object.fromEntries(this.probes) as Partial<Record<ProviderId, ProbePair>>,
      oauth: snapshotOauthFrom(this.session.current(this.now())),
      proxy: this.proxy.view(parsed.settings, bag.proxyOAuth, managed)
    })
  }

  private migrateIfNeeded(): Promise<void> {
    if (this.migrated) return Promise.resolve()
    this.migrating ??= runSettingsMigration({
      userDataDir: this.deps.userDataDir(),
      secrets: this.deps.secrets,
      env: this.env(),
      isPackaged: this.isPackaged()
    })
      .then(() => {
        this.migrated = true
      })
      .finally(() => {
        this.migrating = null
      })
    return this.migrating
  }

  private async loadSettings(): Promise<AppSettings> {
    await this.migrateIfNeeded()
    return (await readAppSettings(this.deps.userDataDir(), this.proxyUrlOptions())).settings
  }

  private saveSettings(settings: AppSettings): Promise<void> {
    return writeAppSettings(this.deps.userDataDir(), settings, this.proxyUrlOptions())
  }

  private managedConfig(): Promise<ManagedProxyInfo | null> {
    return loadManagedConfig({
      platform: this.deps.platform,
      env: this.env(),
      isPackaged: this.isPackaged(),
      warn: this.deps.warn
    })
  }

  private secretView = async (): Promise<StoredSecretsView> =>
    toSecretsView(await this.deps.secrets.readBag())

  private proxyUrlOptions = (): { isPackaged: boolean; env: NodeJS.ProcessEnv } => ({
    isPackaged: this.isPackaged(),
    env: this.env()
  })

  private isPackaged = (): boolean => this.deps.isPackaged ?? true
  private env = (): NodeJS.ProcessEnv => this.deps.env ?? process.env
  private now = (): number => this.deps.now?.() ?? Date.now()
}
