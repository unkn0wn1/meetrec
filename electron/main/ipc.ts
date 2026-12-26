import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  listCaptureDevices,
  reserveAudioProbeStart,
  startReservedAudioProbe,
  stopAudioProbe,
  type AudioProbeController,
  type AudioProbeOptions
} from '../capture'
import { parseLibraryDeleteOptions } from '../domains/recording/delete-options'
import { calendarSummary, cloudStateView, type RecordingMeta } from '../domains/recording/meta'
import type { LibraryService } from '../domains/recording/library'
import {
  runAfterSavedHook,
  stopRecording,
  type RecordingHooks
} from '../domains/recording/stop-coordinator'
import { sanitizeCaptureDeviceSelection } from '../domains/settings/capture-prefs'
import type { DiagnosticsLogger } from '../domains/diagnostics/logger'
import { redactLogText } from '../domains/diagnostics/redact'
import type { SettingsService } from '../domains/settings/settings-service'
import {
  IPC,
  type CaptureDeviceSelection,
  type LibraryDetail,
  type LibraryJobKind,
  type LibraryJobProgress,
  type ProviderRole,
  type RecordingLevels,
  type RecordingMetaView,
  type RecordingDestination,
  type RecordingRecoveryNotice,
  type SettingsStatus
} from '../shared/ipc-contract'
import { parseSpeakerNames, requireProviderId, requireRecordingId } from './ipc-validation'
import { registerLibraryActionIpc } from './library-actions-ipc'
import type { RecordingController } from './recording-controller'

export { stopRecording, type RecordingHooks }

export interface RecoveryNoticePort {
  get: () => RecordingRecoveryNotice | null
  dismiss: () => void
}

export interface CaptureProbePort {
  onLevels?: (levels: RecordingLevels) => void
  readSavedDevices?: () => Promise<CaptureDeviceSelection>
  probeController?: Pick<AudioProbeController, 'reserveStart' | 'startReserved'>
}

export async function startAudioProbeWithSavedDevices(input: {
  rawSelection: unknown
  isRecordingActive: () => boolean
  readSavedDevices?: () => Promise<CaptureDeviceSelection>
  onLevels?: (levels: RecordingLevels) => void
  probeController?: Pick<AudioProbeController, 'reserveStart' | 'startReserved'>
}): Promise<boolean> {
  if (input.isRecordingActive()) return false
  const reserve = input.probeController
    ? () => input.probeController!.reserveStart()
    : reserveAudioProbeStart
  const startReserved = input.probeController
    ? (seq: number, opts: AudioProbeOptions) => input.probeController!.startReserved(seq, opts)
    : startReservedAudioProbe
  const mySeq = reserve()
  const saved = (await input.readSavedDevices?.()) ?? { micId: null, renderId: null }
  if (input.isRecordingActive()) return false
  const selection = sanitizeCaptureDeviceSelection(input.rawSelection) ?? saved
  let lastEmit = 0
  return startReserved(mySeq, {
    micId: selection.micId,
    renderId: selection.renderId,
    isRecordingActive: input.isRecordingActive,
    onLevels: (levels) => {
      if (input.isRecordingActive()) return
      const now = Date.now()
      if (now - lastEmit < 100) return
      lastEmit = now
      input.onLevels?.(levels)
    }
  })
}

export function registerAppIpc(
  controller: RecordingController,
  library: LibraryService,
  settings: SettingsService,
  hooks: RecordingHooks = {},
  recovery: RecoveryNoticePort = { get: () => null, dismiss: () => undefined },
  probePort: CaptureProbePort = {},
  logger?: Pick<DiagnosticsLogger, 'warn'>
): void {
  const logFailure = <T>(
    scope: string,
    action: string,
    work: () => Promise<T>,
    meta?: Record<string, unknown>
  ): Promise<T> =>
    work().catch((error: unknown) => {
      const message = redactLogText(error instanceof Error ? error.message : String(error))
      logger?.warn(scope, `${action} failed: ${message}`, meta)
      throw error
    })

  ipcMain.handle(IPC.recordingStart, () =>
    logFailure('capture', 'recording:start', () => controller.start())
  )
  ipcMain.handle(IPC.recordingStop, () =>
    logFailure('capture', 'recording:stop', () => stopRecording(controller, hooks))
  )
  ipcMain.handle(IPC.recordingStatus, () => controller.status())
  ipcMain.handle(IPC.recordingListDevices, () => listCaptureDevices())
  ipcMain.handle(IPC.recordingStartProbe, async (_event, input: unknown) => {
    await startAudioProbeWithSavedDevices({
      rawSelection: input,
      isRecordingActive: () => controller.isActive(),
      readSavedDevices: probePort.readSavedDevices,
      onLevels: probePort.onLevels,
      probeController: probePort.probeController
    })
  })
  ipcMain.handle(IPC.recordingStopProbe, async () => {
    await stopAudioProbe()
    if (!controller.isActive()) {
      probePort.onLevels?.({ micRms: 0, sysRms: 0, micPeak: 0, sysPeak: 0, writtenSec: 0 })
    }
  })
  ipcMain.handle(IPC.recordingGetRecovered, () => recovery.get())
  ipcMain.handle(IPC.recordingDismissRecovered, () => {
    recovery.dismiss()
  })
  ipcMain.handle(IPC.libraryList, async () => {
    const activeId = controller.recordingId()
    const items = await library.list()
    return activeId ? items.filter((item) => item.id !== activeId) : items
  })
  ipcMain.handle(IPC.libraryDetail, async (_event, id: unknown) => {
    const cleanId = requireRecordingId(id)
    return toDetailView(await library.detail(cleanId))
  })
  ipcMain.handle(IPC.librarySpeakers, async (_event, id: unknown, names: unknown) => {
    const cleanId = requireRecordingId(id)
    const cleanNames = parseSpeakerNames(names)
    const meta = await library.updateSpeakers(cleanId, cleanNames)
    void hooks.afterSpeakers?.(cleanId)
    return toMetaView(meta)
  })
  ipcMain.handle(IPC.libraryTranscribe, async (event, id: unknown) => {
    const cleanId = requireRecordingId(id)
    const detail = await logFailure(
      'library',
      'library:transcribe',
      () =>
        withJobProgress(event, cleanId, 'transcribe', (report) =>
          library.transcribe(cleanId, report)
        ),
      { recordingId: cleanId }
    )
    void hooks.afterTranscript?.(cleanId)
    await runAfterSavedHook(hooks, cleanId)
    return toDetailView(detail)
  })
  ipcMain.handle(IPC.librarySummarize, async (event, id: unknown) => {
    const cleanId = requireRecordingId(id)
    const detail = await logFailure(
      'library',
      'library:summarize',
      () =>
        withJobProgress(event, cleanId, 'summarize', (report) =>
          library.summarize(cleanId, report)
        ),
      { recordingId: cleanId }
    )
    void hooks.afterSummary?.(cleanId)
    await runAfterSavedHook(hooks, cleanId)
    return toDetailView(detail)
  })
  ipcMain.handle(IPC.libraryDelete, async (_event, id: unknown, options: unknown) => {
    const cleanId = requireRecordingId(id)
    const { removeCloud } = parseLibraryDeleteOptions(options)
    if (controller.recordingId() === cleanId) {
      throw new Error('Stop the recording before deleting it.')
    }
    await library.delete(cleanId, { removeCloud })
    void hooks.afterDelete?.(cleanId)
  })
  registerLibraryActionIpc(library, logger)
  ipcMain.handle(IPC.settingsGet, (): Promise<SettingsStatus> => settings.status())
  ipcMain.handle(IPC.settingsSetVoiceDefault, (_event, provider: unknown) =>
    settings.setVoiceDefault(requireProviderId(provider))
  )
  ipcMain.handle(IPC.settingsSetAiDefault, (_event, provider: unknown) =>
    settings.setAiDefault(requireProviderId(provider))
  )
  ipcMain.handle(IPC.settingsSetModel, (_event, input: unknown) => {
    if (!input || typeof input !== 'object') {
      return Promise.reject(new Error('Choose a model.'))
    }
    const record = input as Record<string, unknown>
    if ((record.role !== 'voice' && record.role !== 'ai') || typeof record.modelId !== 'string') {
      return Promise.reject(new Error('Choose a model.'))
    }
    const providerId = requireProviderId(record.providerId)
    const role: ProviderRole = record.role
    return settings.setModel(providerId, role, record.modelId)
  })
  ipcMain.handle(IPC.settingsTestProvider, (_event, provider: unknown) =>
    settings.testProvider(requireProviderId(provider))
  )
  ipcMain.handle(IPC.settingsSetXaiKey, (_event, key: unknown): Promise<SettingsStatus> => {
    if (typeof key !== 'string') {
      return Promise.reject(new Error('Enter an xAI API key before saving.'))
    }
    return settings.setXaiKey(key)
  })
  ipcMain.handle(IPC.settingsClearXaiKey, (): Promise<SettingsStatus> => settings.clearXaiKey())
  ipcMain.handle(IPC.settingsSetOpenAiKey, (_event, key: unknown): Promise<SettingsStatus> => {
    if (typeof key !== 'string') {
      return Promise.reject(new Error('Enter an OpenAI API key before saving.'))
    }
    return settings.setOpenAiKey(key)
  })
  ipcMain.handle(IPC.settingsClearOpenAiKey, (): Promise<SettingsStatus> =>
    settings.clearOpenAiKey()
  )
  ipcMain.handle(IPC.settingsStartXaiOAuth, (): Promise<SettingsStatus> => settings.startXaiOAuth())
  ipcMain.handle(IPC.settingsPollXaiOAuth, (): Promise<SettingsStatus> => settings.pollXaiOAuth())
  ipcMain.handle(IPC.settingsSignOutXaiOAuth, (): Promise<SettingsStatus> =>
    settings.signOutXaiOAuth()
  )
  ipcMain.handle(IPC.settingsDiscoverProxy, (_event, proxyUrl: unknown) => {
    if (typeof proxyUrl !== 'string') {
      return Promise.reject(new Error('Enter an organization proxy URL.'))
    }
    return logFailure('proxy', 'settings:discoverProxy', () => settings.discoverProxy(proxyUrl))
  })
  ipcMain.handle(IPC.settingsConnectProxy, (_event, proxyUrl: unknown) => {
    if (proxyUrl !== undefined && proxyUrl !== null && typeof proxyUrl !== 'string') {
      return Promise.reject(new Error('Enter an organization proxy URL.'))
    }
    return logFailure('proxy', 'settings:connectProxy', () =>
      settings.connectProxy(typeof proxyUrl === 'string' ? proxyUrl : undefined)
    )
  })
  ipcMain.handle(IPC.settingsCancelProxyConnect, (): Promise<SettingsStatus> =>
    settings.cancelProxyConnect()
  )
  ipcMain.handle(IPC.settingsSignOutProxy, (): Promise<SettingsStatus> => settings.signOutProxy())
  ipcMain.handle(IPC.settingsValidate, (): Promise<SettingsStatus> => settings.validate())
  ipcMain.handle(IPC.settingsSetDestination, (_event, destination: unknown) => {
    if (destination !== 'local' && destination !== 'google' && destination !== 'microsoft') {
      return Promise.reject(new Error('Choose a destination.'))
    }
    const next: RecordingDestination = destination
    return settings.setDestination(next)
  })
  ipcMain.handle(IPC.settingsSetAutoRecord, (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      return Promise.reject(new Error('Choose whether auto-record is on.'))
    }
    return settings.setAutoRecord(enabled)
  })
  ipcMain.handle(IPC.settingsSetSilenceAutoStop, (_event, input: unknown) => {
    const parsed = parseSilenceAutoStop(input)
    if (!parsed) return Promise.reject(new Error('Choose a silence auto-stop setting.'))
    return settings.setSilenceAutoStop(parsed.enabled, parsed.seconds)
  })
  ipcMain.handle(IPC.settingsSetCaptureDevices, (_event, input: unknown) => {
    const parsed = sanitizeCaptureDeviceSelection(input)
    if (!parsed) return Promise.reject(new Error('Choose audio devices.'))
    return settings.setCaptureDevices(parsed)
  })
  ipcMain.handle(IPC.settingsCompleteOnboarding, (): Promise<SettingsStatus> =>
    settings.completeOnboarding()
  )
  ipcMain.handle(IPC.settingsSetShowConsentReminder, (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      return Promise.reject(new Error('Choose whether the recording consent reminder is on.'))
    }
    return settings.setShowConsentReminder(enabled)
  })
}

function parseSilenceAutoStop(input: unknown): { enabled: boolean; seconds: number } | null {
  if (!input || typeof input !== 'object') return null
  const record = input as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') return null
  if (typeof record.seconds !== 'number' || !Number.isFinite(record.seconds)) return null
  return { enabled: record.enabled, seconds: record.seconds }
}

type JobStage = NonNullable<LibraryJobProgress['stage']>

async function withJobProgress<T>(
  event: IpcMainInvokeEvent,
  id: string,
  job: LibraryJobKind,
  run: (report: (stage: JobStage, message?: string) => void) => Promise<T>
): Promise<T> {
  const startedAt = Date.now()
  const send = (stage: LibraryJobProgress['stage'], message?: string): void => {
    if (event.sender.isDestroyed()) return
    const payload: LibraryJobProgress = { id, job, stage, startedAt }
    if (stage !== null && typeof message === 'string' && message.trim() !== '') {
      payload.message = message
    }
    event.sender.send(IPC.libraryJobProgress, payload)
  }
  try {
    return await run((stage, message) => {
      send(stage, message)
    })
  } finally {
    send(null)
  }
}

function toMetaView(
  meta: Pick<
    RecordingMeta,
    | 'id'
    | 'startedAt'
    | 'endedAt'
    | 'durationMs'
    | 'speakers'
    | 'topic'
    | 'captureMode'
    | 'note'
    | 'title'
    | 'calendar'
    | 'uploads'
    | 'cloudStatus'
    | 'cloudError'
    | 'cloudProvider'
  >
): RecordingMetaView {
  return {
    id: meta.id,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    durationMs: meta.durationMs,
    speakers: meta.speakers.map((speaker) => ({
      id: speaker.id,
      label: speaker.label,
      name: speaker.name
    })),
    topic: meta.topic,
    captureMode: meta.captureMode,
    note: meta.note,
    title: meta.title,
    calendar: calendarSummary(meta.calendar),
    ...cloudStateView(meta)
  }
}

function toDetailView(detail: {
  meta: Parameters<typeof toMetaView>[0]
  flags: { hasTranscript: boolean; hasSummary: boolean }
  transcript: LibraryDetail['transcript']
  summary: string | null
  audioUrl: string
}): LibraryDetail {
  return {
    meta: toMetaView(detail.meta),
    hasTranscript: detail.flags.hasTranscript,
    hasSummary: detail.flags.hasSummary,
    transcript: detail.transcript
      ? {
          text: detail.transcript.text,
          language: detail.transcript.language,
          durationSec: detail.transcript.durationSec,
          segments: detail.transcript.segments.map((segment) => ({
            speakerId: segment.speakerId,
            speakerLabel: segment.speakerLabel,
            start: segment.start,
            end: segment.end,
            text: segment.text
          }))
        }
      : null,
    summary: detail.summary,
    audioUrl: detail.audioUrl
  }
}
