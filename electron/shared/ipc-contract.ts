import type {
  CalendarConnectInput,
  CalendarList,
  CalendarProviderInput,
  CalendarRecordInput,
  CalendarSelectionInput,
  CalendarStatus,
  OccurrenceInput
} from './calendar-contract'
import type {
  AudioChannels,
  CaptureDeviceInfo,
  CaptureDeviceList,
  CaptureDeviceSelection,
  CaptureMode,
  RecordingLevels,
  RecordingPhase,
  RecordingRecoveryNotice,
  RecoveredRecordingView
} from './capture-contract'
import type {
  CloudSetUploadInput,
  CloudStatusChangeEvent,
  CloudUploadInput,
  CloudUploadProvider,
  CloudUploadResult,
  CloudUploadStatus
} from './cloud-contract'
import type { RecordingDestination } from './destination'
import type { DiagnosticsExportResult, LibraryExportSummaryResult } from './diagnostics-contract'
import type {
  ManagedProxyInfo,
  ProxyCapabilities,
  ProxyDiscoveryInfo,
  ProxySettingsView
} from './proxy-contract'
import type { SearchHit, SearchSnapshot } from './search-contract'
import {
  SILENCE_AUTO_STOP_SECONDS_DEFAULT,
  SILENCE_AUTO_STOP_SECONDS_MAX,
  SILENCE_AUTO_STOP_SECONDS_MIN,
  type CredentialKind,
  type KeySource,
  type LiveState,
  type ModelOption,
  type ProbeState,
  type ProviderCardStatus,
  type ProviderId,
  type ProviderRole,
  type RoleProbe,
  type SetModelInput,
  type SettingsStatus,
  type SilenceAutoStopInput
} from './settings-contract'

export {
  SILENCE_AUTO_STOP_SECONDS_DEFAULT,
  SILENCE_AUTO_STOP_SECONDS_MAX,
  SILENCE_AUTO_STOP_SECONDS_MIN
}

export type {
  AudioChannels,
  CaptureDeviceInfo,
  CaptureDeviceList,
  CaptureDeviceSelection,
  CaptureMode,
  CredentialKind,
  DiagnosticsExportResult,
  KeySource,
  LibraryExportSummaryResult,
  LiveState,
  ManagedProxyInfo,
  ModelOption,
  ProbeState,
  ProviderCardStatus,
  ProviderId,
  ProviderRole,
  ProxyCapabilities,
  ProxyDiscoveryInfo,
  ProxySettingsView,
  RecordingDestination,
  RecordingLevels,
  RecordingPhase,
  RecordingRecoveryNotice,
  RecoveredRecordingView,
  RoleProbe,
  SetModelInput,
  SettingsStatus,
  SilenceAutoStopInput
}

export const IPC = {
  recordingStart: 'recording:start',
  recordingStop: 'recording:stop',
  recordingStatus: 'recording:status',
  recordingLevels: 'recording:levels',
  recordingListDevices: 'recording:listDevices',
  recordingStartProbe: 'recording:startProbe',
  recordingStopProbe: 'recording:stopProbe',
  libraryList: 'library:list',
  libraryDetail: 'library:detail',
  librarySpeakers: 'library:speakers',
  libraryTranscribe: 'library:transcribe',
  librarySummarize: 'library:summarize',
  libraryJobProgress: 'library:job-progress',
  libraryDelete: 'library:delete',
  libraryExportSummary: 'library:exportSummary',
  libraryShowInFolder: 'library:showInFolder',
  settingsGet: 'settings:get',
  settingsSetVoiceDefault: 'settings:setVoiceDefault',
  settingsSetAiDefault: 'settings:setAiDefault',
  settingsSetModel: 'settings:setModel',
  settingsTestProvider: 'settings:testProvider',
  settingsSetXaiKey: 'settings:setXaiKey',
  settingsClearXaiKey: 'settings:clearXaiKey',
  settingsSetOpenAiKey: 'settings:setOpenAiKey',
  settingsClearOpenAiKey: 'settings:clearOpenAiKey',
  settingsStartXaiOAuth: 'settings:startXaiOAuth',
  settingsPollXaiOAuth: 'settings:pollXaiOAuth',
  settingsSignOutXaiOAuth: 'settings:signOutXaiOAuth',
  settingsDiscoverProxy: 'settings:discoverProxy',
  settingsConnectProxy: 'settings:connectProxy',
  settingsCancelProxyConnect: 'settings:cancelProxyConnect',
  settingsSignOutProxy: 'settings:signOutProxy',
  settingsValidate: 'settings:validate',
  settingsSetDestination: 'settings:setDestination',
  settingsSetAutoRecord: 'settings:setAutoRecord',
  settingsSetSilenceAutoStop: 'settings:setSilenceAutoStop',
  settingsSetCaptureDevices: 'settings:setCaptureDevices',
  settingsCompleteOnboarding: 'settings:completeOnboarding',
  settingsSetShowConsentReminder: 'settings:setShowConsentReminder',
  recordingChanged: 'recording:changed',
  recordingRecovered: 'recording:recovered',
  recordingGetRecovered: 'recording:getRecovered',
  recordingDismissRecovered: 'recording:dismissRecovered',
  calendarStatus: 'calendar:status',
  calendarConnect: 'calendar:connect',
  calendarCancelConnect: 'calendar:cancelConnect',
  calendarDisconnect: 'calendar:disconnect',
  calendarDismiss: 'calendar:dismiss',
  calendarArm: 'calendar:arm',
  calendarCancelArm: 'calendar:cancelArm',
  calendarStart: 'calendar:start',
  calendarList: 'calendar:list',
  calendarSetRecord: 'calendar:setRecord',
  calendarSetCalendars: 'calendar:setCalendars',
  calendarExtendOvertime: 'calendar:extendOvertime',
  calendarChanged: 'calendar:changed',
  cloudSetUpload: 'cloud:setUpload',
  cloudUpload: 'cloud:upload',
  cloudChanged: 'cloud:changed',
  updaterGet: 'updater:get',
  updaterCheck: 'updater:check',
  updaterInstall: 'updater:install',
  updaterChanged: 'updater:changed'
} as const

export interface RecordingStatus {
  phase: RecordingPhase
  recordingId?: string | null
  outPath: string | null
  startedAt: string | null
  captureMode: CaptureMode | null
  audioChannels?: AudioChannels | null
  note: string | null
  /** User-facing error when a recording ends unexpectedly. */
  error: string | null
  /** False on macOS (and unknown OSes) until a real capture backend ships. */
  captureSupported: boolean
  /** User-facing reason when captureSupported is false. */
  unsupportedReason: string | null
}

export interface RecordingStartResult {
  recordingId?: string
  outPath: string
  captureMode: CaptureMode
  audioChannels?: AudioChannels
  note: string | null
}

export interface RecordingStopResult {
  outPath: string
  id: string
  durationMs: number
  bytes: number
  captureMode: CaptureMode
}

export interface SpeakerView {
  id: string
  label: string
  name: string
}

/** Calendar fields the recording header needs to map invitees onto speakers. */
export interface RecordingCalendarView {
  title: string
  attendees: { name: string; email: string | null }[]
}

export interface RecordingMetaView {
  id: string
  startedAt: string
  endedAt: string | null
  durationMs: number
  speakers: SpeakerView[]
  topic: string | null
  captureMode: CaptureMode | null
  note: string | null
  title: string | null
  calendar: RecordingCalendarView | null
  cloudStatus: CloudUploadStatus | null
  cloudError: string | null
  cloudProvider: CloudUploadProvider | null
}

export interface LibraryListItem {
  id: string
  title: string
  startedAt: string
  durationMs: number
  topic: string | null
  speakerCount: number
  hasTranscript: boolean
  hasSummary: boolean
  hasGoogleDrive: boolean
  hasOneDrive: boolean
  cloudStatus: CloudUploadStatus | null
  cloudError: string | null
  cloudProvider: CloudUploadProvider | null
}

export interface TranscriptSegmentView {
  speakerId: string
  speakerLabel: string
  /** Seconds from the start of the audio. Playback seek uses milliseconds. */
  start: number
  /** Seconds from the start of the audio. */
  end: number
  text: string
}

export interface TranscriptView {
  text: string
  language: string | null
  durationSec: number | null
  segments: TranscriptSegmentView[]
}

export interface LibraryDetail {
  meta: RecordingMetaView
  hasTranscript: boolean
  hasSummary: boolean
  transcript: TranscriptView | null
  summary: string | null
  audioUrl: string
}

export interface LibraryDeleteOptions {
  removeCloud?: boolean
}

export const TRANSCRIBE_STAGES = ['preparing', 'uploading', 'waiting', 'saving'] as const
export type TranscribeStage = (typeof TRANSCRIBE_STAGES)[number]

export const SUMMARIZE_STAGES = ['preparing', 'waiting', 'saving'] as const
export type SummarizeStage = (typeof SUMMARIZE_STAGES)[number]

export type LibraryJobKind = 'transcribe' | 'summarize'

export interface LibraryJobProgress {
  id: string
  job: LibraryJobKind
  /** null clears the row after the job settles. */
  stage: TranscribeStage | SummarizeStage | null
  /** Main sets this for multi-piece transcribe or multi-section summarize progress and leaves it unset otherwise. */
  message?: string
  /** Date.now() at job start. The same value on every event for that job, including the clear. */
  startedAt: number
}

export type UpdatePhase =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'up-to-date'
  | 'error'

export interface UpdateSnapshot {
  phase: UpdatePhase
  currentVersion: string
  availableVersion: string | null
  message: string
  transferred: number | null
  total: number | null
  deferred: boolean
}

export interface MeetrecApi {
  recording: {
    start: () => Promise<RecordingStartResult>
    stop: () => Promise<RecordingStopResult>
    status: () => Promise<RecordingStatus>
    listDevices: () => Promise<CaptureDeviceList>
    startProbe: (selection?: Partial<CaptureDeviceSelection>) => Promise<void>
    stopProbe: () => Promise<void>
    recovered: () => Promise<RecordingRecoveryNotice | null>
    dismissRecovered: () => Promise<void>
    onChanged: (listener: (status: RecordingStatus) => void) => () => void
    onLevels: (listener: (levels: RecordingLevels) => void) => () => void
    onRecovered: (listener: (notice: RecordingRecoveryNotice | null) => void) => () => void
  }
  calendar: {
    status: () => Promise<CalendarStatus>
    connect: (input: CalendarConnectInput) => Promise<CalendarStatus>
    cancelConnect: () => Promise<CalendarStatus>
    disconnect: (input: CalendarProviderInput) => Promise<CalendarStatus>
    dismiss: (input: OccurrenceInput) => Promise<CalendarStatus>
    arm: (input: OccurrenceInput) => Promise<CalendarStatus>
    cancelArm: () => Promise<CalendarStatus>
    start: (input: OccurrenceInput) => Promise<CalendarStatus>
    list: () => Promise<CalendarList>
    setRecord: (input: CalendarRecordInput) => Promise<CalendarStatus>
    setCalendars: (input: CalendarSelectionInput) => Promise<CalendarStatus>
    extendOvertime: () => Promise<CalendarStatus>
    onChanged: (listener: (status: CalendarStatus) => void) => () => void
  }
  cloud: {
    setUpload: (input: CloudSetUploadInput) => Promise<CalendarStatus>
    upload: (input: CloudUploadInput) => Promise<CloudUploadResult>
    onChanged: (listener: (event: CloudStatusChangeEvent) => void) => () => void
  }
  library: {
    list: () => Promise<LibraryListItem[]>
    detail: (id: string) => Promise<LibraryDetail>
    updateSpeakers: (id: string, names: Record<string, string>) => Promise<RecordingMetaView>
    transcribe: (id: string) => Promise<LibraryDetail>
    summarize: (id: string) => Promise<LibraryDetail>
    delete: (id: string, options?: LibraryDeleteOptions) => Promise<void>
    exportSummary: (id: string) => Promise<LibraryExportSummaryResult>
    showInFolder: (id: string) => Promise<void>
    onJobProgress: (listener: (event: LibraryJobProgress) => void) => () => void
  }
  settings: {
    get: () => Promise<SettingsStatus>
    setVoiceDefault: (provider: ProviderId) => Promise<SettingsStatus>
    setAiDefault: (provider: ProviderId) => Promise<SettingsStatus>
    setModel: (input: SetModelInput) => Promise<SettingsStatus>
    testProvider: (provider: ProviderId) => Promise<SettingsStatus>
    setXaiKey: (key: string) => Promise<SettingsStatus>
    clearXaiKey: () => Promise<SettingsStatus>
    setOpenAiKey: (key: string) => Promise<SettingsStatus>
    clearOpenAiKey: () => Promise<SettingsStatus>
    startXaiOAuth: () => Promise<SettingsStatus>
    pollXaiOAuth: () => Promise<SettingsStatus>
    signOutXaiOAuth: () => Promise<SettingsStatus>
    discoverProxy: (proxyUrl: string) => Promise<ProxyDiscoveryInfo>
    connectProxy: (proxyUrl?: string) => Promise<SettingsStatus>
    cancelProxyConnect: () => Promise<SettingsStatus>
    signOutProxy: () => Promise<SettingsStatus>
    validate: () => Promise<SettingsStatus>
    setDestination: (destination: RecordingDestination) => Promise<SettingsStatus>
    setAutoRecord: (enabled: boolean) => Promise<SettingsStatus>
    setSilenceAutoStop: (input: SilenceAutoStopInput) => Promise<SettingsStatus>
    setCaptureDevices: (input: CaptureDeviceSelection) => Promise<SettingsStatus>
    completeOnboarding: () => Promise<SettingsStatus>
    setShowConsentReminder: (enabled: boolean) => Promise<SettingsStatus>
  }
  diagnostics: {
    export: () => Promise<DiagnosticsExportResult>
    showInFolder: () => Promise<void>
  }
  updater: {
    get: () => Promise<UpdateSnapshot>
    check: () => Promise<UpdateSnapshot>
    install: () => Promise<UpdateSnapshot>
    onChanged: (listener: (snapshot: UpdateSnapshot) => void) => () => void
  }
  search: {
    get: () => Promise<SearchSnapshot>
    sync: () => Promise<SearchSnapshot>
    rebuild: () => Promise<SearchSnapshot>
    query: (text: string) => Promise<SearchHit[]>
    onChanged: (listener: (snapshot: SearchSnapshot) => void) => () => void
  }
}
