import type {
  ProviderId,
  ProviderCardStatus,
  ProxySettingsView,
  RoleProbe,
  SettingsStatus
} from '../../shared/ipc-contract'
import {
  canUseRole,
  isProviderConfigured,
  providerGateHint,
  providerKeySources,
  type StoredSecretsView
} from '../providers/auth'
import { PROVIDER_IDS } from '../providers/ids'
import { providerDefinition } from '../providers/registry'
import { idleProbe } from '../providers/probes'
import type { PublicOAuthPending } from './oauth-session'
import type { AppSettings } from './settings-file'

export function snapshotOauthFrom(pending: PublicOAuthPending | null): SnapshotOauth {
  return {
    pending: Boolean(pending),
    userCode: pending?.userCode ?? null,
    verificationUrl: pending?.verificationUrl ?? null,
    expiresAt: pending?.expiresAt ?? null,
    intervalSec: pending?.intervalSec ?? null
  }
}

export interface LiveEntry {
  state: 'ok' | 'bad'
  message: string
}

export interface ProbePair {
  voice: RoleProbe
  ai: RoleProbe
}

export interface SnapshotOauth {
  pending: boolean
  userCode: string | null
  verificationUrl: string | null
  expiresAt: number | null
  intervalSec: number | null
}

export function emptyProxyView(): ProxySettingsView {
  return {
    baseUrl: null,
    orgName: null,
    logoUrl: null,
    capabilities: null,
    accountEmail: null,
    accountName: null,
    connectPending: false,
    connectError: null,
    managed: null
  }
}

export function buildSettingsSnapshot(input: {
  settings: AppSettings
  secrets: StoredSecretsView
  env?: NodeJS.ProcessEnv
  live: Partial<Record<ProviderId, LiveEntry>>
  probes: Partial<Record<ProviderId, ProbePair>>
  oauth: SnapshotOauth
  proxy?: ProxySettingsView
}): SettingsStatus {
  const proxy = input.proxy ?? emptyProxyView()
  const voiceProviderId: ProviderId = proxy.managed?.lockProvider
    ? 'org-proxy'
    : input.settings.voiceProviderId
  const aiProviderId: ProviderId = proxy.managed?.lockProvider
    ? 'org-proxy'
    : input.settings.aiProviderId
  const effectiveSettings: AppSettings = {
    ...input.settings,
    voiceProviderId,
    aiProviderId
  }
  const sources = providerKeySources(input.secrets, input.env)
  const cards = PROVIDER_IDS.map((id) =>
    cardFor(
      id,
      effectiveSettings,
      input.secrets,
      input.env,
      input.live[id],
      input.probes[id],
      proxy
    )
  )
  const voice = cards.find((card) => card.id === voiceProviderId) ?? cards[0]
  const ai = cards.find((card) => card.id === aiProviderId) ?? cards[0]
  const voiceReady = roleReady(voice)
  const aiReady = roleReady(ai)
  return {
    voiceProviderId,
    aiProviderId,
    cards,
    canTranscribe: voiceReady.enabled,
    canSummarize: aiReady.enabled,
    voiceGate: voiceReady.gate,
    aiGate: aiReady.gate,
    xaiKeySource: sources.xaiKeySource,
    openaiKeySource: sources.openaiKeySource,
    oauthPending: input.oauth.pending,
    oauthUserCode: input.oauth.userCode,
    verificationUrl: input.oauth.verificationUrl,
    oauthExpiresAt: input.oauth.expiresAt,
    oauthIntervalSec: input.oauth.intervalSec,
    proxy,
    destination: input.settings.destination,
    autoRecord: input.settings.autoRecord,
    silenceAutoStop: input.settings.silenceAutoStop,
    silenceAutoStopSeconds: input.settings.silenceAutoStopSeconds,
    capture: input.settings.capture,
    onboardingCompleted: input.settings.onboardingCompleted,
    showConsentReminder: input.settings.showConsentReminder
  }
}

function cardFor(
  id: ProviderId,
  settings: AppSettings,
  secrets: StoredSecretsView,
  env: NodeJS.ProcessEnv | undefined,
  live: LiveEntry | undefined,
  probes: ProbePair | undefined,
  proxy: ProxySettingsView
): ProviderCardStatus {
  const definition = providerDefinition(id)
  const configured = isProviderConfigured(id, secrets, env)
  const sources = providerKeySources(secrets, env)
  const liveState = live?.state ?? 'unknown'
  return {
    id,
    label: id === 'org-proxy' && proxy.orgName ? proxy.orgName : definition.label,
    credential: definition.credential,
    configured,
    statusLabel: statusLabel(id, configured, sources.xaiKeySource, sources.openaiKeySource, proxy),
    supportsVoice: definition.supportsVoice,
    supportsAi: definition.supportsAi,
    voiceModels: settings.modelCache[id].voice.ids.map((modelId) => ({
      id: modelId,
      label: modelId
    })),
    aiModels: settings.modelCache[id].ai.ids.map((modelId) => ({
      id: modelId,
      label: modelId
    })),
    voiceModel: settings.models[id].voice,
    aiModel: settings.models[id].ai,
    isVoiceDefault: settings.voiceProviderId === id,
    isAiDefault: settings.aiProviderId === id,
    live: liveState,
    liveMessage: liveState === 'unknown' ? '' : (live?.message ?? ''),
    voiceProbe: probes?.voice ?? idleProbe(),
    aiProbe: probes?.ai ?? idleProbe()
  }
}

function roleReady(card: ProviderCardStatus | undefined): {
  enabled: boolean
  gate: string | null
} {
  if (!card) return { enabled: false, gate: providerGateHint('xai-key') }
  const enabled = canUseRole(card.configured, card.live === 'ok')
  if (enabled) return { enabled: true, gate: null }
  if (card.live === 'bad' && card.liveMessage) return { enabled: false, gate: card.liveMessage }
  return { enabled: false, gate: providerGateHint(card.id) }
}

function statusLabel(
  id: ProviderId,
  configured: boolean,
  xaiKeySource: SettingsStatus['xaiKeySource'],
  openaiKeySource: SettingsStatus['openaiKeySource'],
  proxy: ProxySettingsView
): string {
  if (id === 'org-proxy') {
    if (configured) {
      return proxy.accountEmail
        ? `Signed in as ${proxy.accountEmail}.`
        : 'Signed in to organization proxy.'
    }
    if (proxy.managed?.orgName) return `Managed by ${proxy.managed.orgName}. Sign in to continue.`
    if (proxy.baseUrl) return 'Proxy configured. Not signed in.'
    return 'Not configured.'
  }
  if (id === 'xai-oauth') return configured ? 'Signed in with xAI.' : 'Not signed in.'
  if (id === 'openai') {
    if (openaiKeySource === 'settings') return 'OpenAI key saved.'
    if (openaiKeySource === 'env') return 'Using OPENAI_API_KEY from the environment.'
    return 'Not configured.'
  }
  if (xaiKeySource === 'settings') return 'xAI key saved.'
  if (xaiKeySource === 'env') return 'Using XAI_API_KEY from the environment.'
  return 'Not configured.'
}
