import type { ManagedProxyInfo, ProviderId, ProviderRole } from '../../shared/ipc-contract'
import {
  isProviderConfigured,
  providerGateHint,
  type ActiveAuth,
  type StoredSecretsView
} from '../providers/auth'
import { isProviderId, PROVIDER_IDS } from '../providers/ids'
import { listProviderModels } from '../providers/list-models'
import { validateOpenAiApiKey } from '../providers/openai-ping'
import { probeAi, probeVoice } from '../providers/probes'
import { assertRole, isAllowedModel, providerDefinition } from '../providers/registry'
import { validateXaiApiKey } from '../providers/xai-ping'
import type { LiveEntry, ProbePair } from './card-snapshot'
import { mergeListedModels } from './model-cache'
import type { ProxySettingsController } from './proxy-controller'
import type { SecretStore } from './secret-store'
import { readAppSettings, writeAppSettings, type AppSettings } from './settings-file'

export function requireProviderId(provider: string): asserts provider is ProviderId {
  if (!isProviderId(provider)) throw new Error('Unknown provider.')
}

export function toSecretsView(bag: {
  xaiApiKey: string | null
  openaiApiKey: string | null
  xaiOAuth: unknown
  proxyOAuth: unknown
}): StoredSecretsView {
  return {
    xaiApiKey: bag.xaiApiKey,
    openaiApiKey: bag.openaiApiKey,
    xaiOAuth: Boolean(bag.xaiOAuth),
    proxyOAuth: Boolean(bag.proxyOAuth)
  }
}

export function migrateExistingUserOnboarding(
  settings: AppSettings,
  secrets: StoredSecretsView,
  env?: NodeJS.ProcessEnv
): { settings: AppSettings; changed: boolean } {
  if (settings.onboardingCompleted) return { settings, changed: false }
  const hasConfigured = PROVIDER_IDS.some((id) => isProviderConfigured(id, secrets, env))
  if (!hasConfigured) return { settings, changed: false }
  return { settings: { ...settings, onboardingCompleted: true }, changed: true }
}

export async function runSettingsMigration(input: {
  userDataDir: string
  secrets: SecretStore
  env: NodeJS.ProcessEnv
  isPackaged: boolean
}): Promise<void> {
  const proxyOptions = { isPackaged: input.isPackaged, env: input.env }
  const [parsed, bag] = await Promise.all([
    readAppSettings(input.userDataDir, proxyOptions),
    input.secrets.readBag()
  ])
  const onboard = migrateExistingUserOnboarding(parsed.settings, toSecretsView(bag), input.env)
  if (parsed.legacy || onboard.changed) {
    await writeAppSettings(input.userDataDir, onboard.settings, proxyOptions)
  }
}

export function applyModelSelection(
  settings: AppSettings,
  provider: ProviderId,
  role: ProviderRole,
  modelId: string
): AppSettings {
  requireProviderId(provider)
  assertRole(provider, role)
  const listed = settings.modelCache[provider][role].ids
  const allowed =
    listed.length > 0 ? listed.includes(modelId) : isAllowedModel(provider, role, modelId)
  if (!allowed) throw new Error('That model is not available.')
  return {
    ...settings,
    models: {
      ...settings.models,
      [provider]: { ...settings.models[provider], [role]: modelId }
    }
  }
}

export function applyDefaultProvider(
  settings: AppSettings,
  provider: ProviderId,
  role: ProviderRole,
  managed: ManagedProxyInfo | null
): AppSettings {
  requireProviderId(provider)
  assertRole(provider, role)
  if (managed?.lockProvider && provider !== 'org-proxy') {
    throw new Error('Your organization requires using the organization proxy.')
  }
  return role === 'voice'
    ? { ...settings, voiceProviderId: provider }
    : { ...settings, aiProviderId: provider }
}

export async function resolveRoleAuth(input: {
  role: ProviderRole
  settings: AppSettings
  managed: ManagedProxyInfo | null
  proxy: ProxySettingsController
  tokenFor: (provider: ProviderId, settings?: AppSettings) => Promise<string | null>
}): Promise<ActiveAuth> {
  const provider: ProviderId = input.managed?.lockProvider
    ? 'org-proxy'
    : input.role === 'voice'
      ? input.settings.voiceProviderId
      : input.settings.aiProviderId
  assertRole(provider, input.role)
  if (provider === 'org-proxy') {
    const token = await input.proxy.readAccessToken(input.settings)
    if (!input.settings.proxy || !token) throw new Error(providerGateHint('org-proxy'))
    return {
      provider,
      token,
      model: input.settings.models[provider][input.role],
      baseUrl: input.settings.proxy.baseUrl,
      proxyCapabilities: input.settings.proxy.capabilities,
      refreshToken: (failedToken) =>
        input.proxy.refreshOnUnauthorized(input.settings, failedToken ?? token),
      fetchImpl: input.proxy.proxyFetch()
    }
  }
  const token = await input.tokenFor(provider, input.settings)
  if (!token) throw new Error(providerGateHint(provider))
  return { provider, token, model: input.settings.models[provider][input.role] }
}

export async function runLiveValidation(input: {
  provider: ProviderId
  settings: AppSettings
  proxy: ProxySettingsController
  tokenFor: (provider: ProviderId, settings?: AppSettings) => Promise<string | null>
  fetchImpl?: typeof fetch
}): Promise<{ clear?: boolean; entry?: LiveEntry }> {
  if (input.provider === 'org-proxy') {
    const result = await input.proxy.validateLive(input.settings).catch(() => ({
      ok: false,
      message: 'Could not reach the organization proxy.',
      transient: true
    }))
    if (result.ok) return { entry: { state: 'ok', message: result.message } }
    if (!result.transient) return { entry: { state: 'bad', message: result.message } }
    return {}
  }
  let token: string | null
  try {
    token = await input.tokenFor(input.provider, input.settings)
  } catch {
    return {}
  }
  if (!token) return { clear: true }
  const result =
    input.provider === 'openai'
      ? await validateOpenAiApiKey({ apiKey: token, fetchImpl: input.fetchImpl })
      : await validateXaiApiKey({ apiKey: token, fetchImpl: input.fetchImpl })
  if (result.ok) return { entry: { state: 'ok', message: result.message } }
  if (!result.transient) return { entry: { state: 'bad', message: result.message } }
  return {}
}

export async function runProviderTest(input: {
  provider: ProviderId
  settings: AppSettings
  proxy: ProxySettingsController
  token: string | null
  nowIso: string
  fetchImpl?: typeof fetch
  checkLive: (provider: ProviderId) => Promise<void>
}): Promise<{ probes: ProbePair; nextSettings: AppSettings }> {
  const definition = providerDefinition(input.provider)
  const missing = providerGateHint(input.provider)
  const selected = input.settings.models[input.provider]
  const isProxy = input.provider === 'org-proxy'
  const baseUrl = isProxy ? input.settings.proxy?.baseUrl : undefined
  const fetchImpl = isProxy ? input.proxy.proxyFetch() : input.fetchImpl
  const onUnauthorized = isProxy
    ? (failed: string) => input.proxy.refreshOnUnauthorized(input.settings, failed)
    : undefined

  const [voice, ai, listed] = await Promise.all([
    probeVoice({
      family: definition.family,
      model: selected.voice,
      token: input.token,
      supported: definition.supportsVoice,
      missingMessage: missing,
      baseUrl,
      fetchImpl,
      onUnauthorized
    }),
    probeAi({
      family: definition.family,
      model: selected.ai,
      token: input.token,
      supported: definition.supportsAi,
      missingMessage: missing,
      baseUrl,
      fetchImpl,
      onUnauthorized
    }),
    input.token
      ? listProviderModels({
          family: definition.family,
          token: input.token,
          baseUrl,
          fetchImpl,
          onUnauthorized
        })
      : Promise.resolve(null),
    input.token ? input.checkLive(input.provider) : Promise.resolve()
  ])

  const probes: ProbePair = { voice, ai }
  const nextSettings = mergeListedModels(
    input.settings,
    input.provider,
    probes,
    listed,
    input.nowIso
  )
  return { probes, nextSettings }
}
