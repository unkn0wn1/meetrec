import type { CaptureDeviceSelection } from './capture-contract'
import type { RecordingDestination } from './destination'
import type { ProxySettingsView } from './proxy-contract'

export type ProviderId = 'org-proxy' | 'xai-oauth' | 'xai-key' | 'openai'

export type ProviderRole = 'voice' | 'ai'

export type KeySource = 'settings' | 'env' | 'none'

export type LiveState = 'unknown' | 'ok' | 'bad'

export type ProbeState = 'idle' | 'pass' | 'fail' | 'na'

export type CredentialKind = 'org-proxy-oauth' | 'xai-oauth' | 'xai-key' | 'openai-key'

export interface RoleProbe {
  state: ProbeState
  message: string
}

export interface ModelOption {
  id: string
  label: string
}

export interface ProviderCardStatus {
  id: ProviderId
  label: string
  credential: CredentialKind
  configured: boolean
  statusLabel: string
  supportsVoice: boolean
  supportsAi: boolean
  voiceModels: ModelOption[]
  aiModels: ModelOption[]
  voiceModel: string
  aiModel: string
  isVoiceDefault: boolean
  isAiDefault: boolean
  live: LiveState
  liveMessage: string
  voiceProbe: RoleProbe
  aiProbe: RoleProbe
}

export const SILENCE_AUTO_STOP_SECONDS_MIN = 30
export const SILENCE_AUTO_STOP_SECONDS_MAX = 600
export const SILENCE_AUTO_STOP_SECONDS_DEFAULT = 120

export interface SilenceAutoStopInput {
  enabled: boolean
  seconds: number
}

export interface SettingsStatus {
  voiceProviderId: ProviderId
  aiProviderId: ProviderId
  cards: ProviderCardStatus[]
  canTranscribe: boolean
  canSummarize: boolean
  voiceGate: string | null
  aiGate: string | null
  xaiKeySource: KeySource
  openaiKeySource: KeySource
  oauthPending: boolean
  oauthUserCode: string | null
  verificationUrl: string | null
  oauthExpiresAt: number | null
  oauthIntervalSec: number | null
  proxy: ProxySettingsView
  destination: RecordingDestination
  autoRecord: boolean
  silenceAutoStop: boolean
  silenceAutoStopSeconds: number
  capture: CaptureDeviceSelection
  onboardingCompleted: boolean
  showConsentReminder?: boolean
}

export interface SetModelInput {
  providerId: ProviderId
  role: ProviderRole
  modelId: string
}
