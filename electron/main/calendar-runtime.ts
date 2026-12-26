import { BrowserWindow } from 'electron'
import type { TrayActionId } from '../domains/calendar/tray-model'
import { CalendarService } from '../domains/calendar/service'
import type { DiagnosticsLogger } from '../domains/diagnostics/logger'
import type { SecretStore } from '../domains/settings/secret-store'
import type { CalendarStatus } from '../shared/calendar-contract'
import { IPC, type RecordingStatus } from '../shared/ipc-contract'
import { quitMeetrec, showMeetrecWindow } from './app-lifecycle'
import { registerCalendarIpc } from './calendar-ipc'
import { registerCloudIpc } from './cloud-ipc'
import { createCalendarPrompt, showCalendarNotice } from './calendar-prompt'
import type { RecordingController } from './recording-controller'
import { createTray } from './tray'
import { openExternalOrThrow } from './window-security'

export function attachCalendar(input: {
  mainWindow: BrowserWindow
  secrets: SecretStore
  controller: RecordingController
  stopRecording: () => Promise<unknown>
  userDataDir: () => string
  onRecordingChange?: () => void
  onPromptWindowCreated?: (window: BrowserWindow) => void
  logger?: DiagnosticsLogger
}): { stop: () => void; service: CalendarService } {
  const prompt = createCalendarPrompt(input.onPromptWindowCreated)
  let promptKey: string | null = null
  let service: CalendarService | null = null

  const tray = createTray(input.mainWindow, (action) => {
    onTrayAction(
      action,
      input.mainWindow,
      input.stopRecording,
      () => service,
      () => promptKey,
      prompt,
      input.logger
    )
  })

  service = new CalendarService({
    userDataDir: input.userDataDir,
    secrets: input.secrets,
    openExternal: (url) => openExternalOrThrow(url),
    recording: {
      status: () => input.controller.status(),
      recordingId: () => input.controller.recordingId(),
      start: (opts) => input.controller.start(opts),
      stop: () => input.stopRecording()
    },
    fetchImpl: fetch,
    now: () => Date.now(),
    onStatus: (status) => {
      promptKey = status.prompt?.occurrenceKey ?? null
      broadcast(IPC.calendarChanged, status)
    },
    onTray: (model) => {
      tray.render(model)
    },
    onPrompt: (visible) => {
      if (visible) prompt.show()
      else prompt.hide()
    },
    onNotify: (notice) => {
      showCalendarNotice(notice.title, notice.body, () => {
        if (promptKey) prompt.show()
        else showMeetrecWindow(input.mainWindow)
      })
    }
  })

  input.controller.setOnChange((status) => {
    broadcast(IPC.recordingChanged, status)
    input.onRecordingChange?.()
    if (status.phase === 'idle') void service?.noteStopped()
    service?.renderTray()
  })

  registerCalendarIpc(service)
  registerCloudIpc(service, () => input.controller.recordingId(), input.logger)
  service.start()
  return {
    service,
    stop: () => {
      service.stop()
    }
  }
}

function onTrayAction(
  action: TrayActionId,
  window: BrowserWindow,
  stopRecording: () => Promise<unknown>,
  service: () => CalendarService | null,
  promptKey: () => string | null,
  prompt: { show: () => void },
  logger?: DiagnosticsLogger
): void {
  const calendar = service()
  const key = promptKey()
  if (action === 'show') showMeetrecWindow(window)
  if (action === 'quit') quitMeetrec()
  if (action === 'stop') {
    void stopRecording().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Stop failed.'
      if (message === 'Not recording.') return
      if (logger) logger.warn('calendar', `Tray stop failed: ${message}`)
      else console.warn(message)
    })
  }
  if (action === 'extend-overtime') void calendar?.extendOvertime()
  if (action === 'cancel-arm') void calendar?.cancelArm()
  if (!calendar || !key) return
  if (action === 'start') {
    void calendar.startFromOccurrence({ occurrenceKey: key }).catch(() => {
      prompt.show()
    })
  }
  if (action === 'arm') void calendar.arm({ occurrenceKey: key })
  if (action === 'dismiss') void calendar.dismiss({ occurrenceKey: key })
}

function broadcast(channel: string, payload: CalendarStatus | RecordingStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    window.webContents.send(channel, payload)
  }
}
