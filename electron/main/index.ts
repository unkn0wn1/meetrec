import { join } from 'node:path'
import { app, BrowserWindow, powerMonitor, protocol, safeStorage, session, shell } from 'electron'
import { optimizer } from '@electron-toolkit/utils'
import { stopAudioProbe } from '../capture'
import type { CalendarService } from '../domains/calendar/service'
import { removeUploadedCopies } from '../domains/cloud/remove'
import { createDiagnosticsLogger } from '../domains/diagnostics/logger'
import { validateProxyUrl } from '../domains/providers/proxy-url'
import { LibraryService } from '../domains/recording/library'
import { createLibraryMigrationJob } from '../domains/recording/migration-job'
import { recoverInterruptedRecordings } from '../domains/recording/recovery'
import { runAfterSavedHook } from '../domains/recording/stop-coordinator'
import { SecretStore } from '../domains/settings/secret-store'
import { SettingsService } from '../domains/settings/settings-service'
import { createElectronFeed, isWindowsPortable } from '../domains/updater/electron-feed'
import { UpdateService } from '../domains/updater/service'
import {
  attachHideToTray,
  createElectronTrayNotice,
  destroyAllWindows,
  markAppQuitting,
  showMeetrecWindow
} from './app-lifecycle'
import { attachCalendar } from './calendar-runtime'
import { showCalendarNotice } from './calendar-prompt'
import { broadcastCloudStatus, uploadIfEnabled } from './cloud-ipc'
import { registerDiagnosticsIpc } from './diagnostics-ipc'
import { IPC, type RecordingLevels, type RecordingRecoveryNotice } from '../shared/ipc-contract'
import { registerAppIpc, stopRecording, type RecordingHooks } from './ipc'
import { registerLibraryProtocol } from './library-protocol'
import { createOsLifecycleCoordinator, type OsLifecycleCoordinator } from './os-lifecycle'
import { createQuitGuard, type QuitGuard } from './quit-guard'
import { RecordingController, recordingsDir } from './recording-controller'
import { loadWindowIcon } from './app-icon'
import { loadRenderer, preloadPath } from './renderer-window'
import { attachSearch } from './search-ipc'
import { registerUpdaterIpc, scheduleLaunchUpdateCheck } from './updater-ipc'
import { attachWindowSecurity, openExternalOrThrow } from './window-security'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'meetrec',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true
    }
  }
])

let mainWindow: BrowserWindow | null = null
let stopCalendar: (() => void) | null = null
let cancelUpdateCheck: (() => void) | null = null
let stopSearch: (() => void) | null = null
let stopMigration: (() => void) | null = null
let quitGuard: QuitGuard | null = null
let osLifecycle: OsLifecycleCoordinator | null = null

function attachSessionEndHandlers(window: BrowserWindow): void {
  window.on('query-session-end', (event) => {
    void osLifecycle?.onQuerySessionEnd(() => event.preventDefault())
  })
  window.on('session-end', () => {
    void osLifecycle?.onSessionEnd()
  })
}

function createWindow(onCloseToTray?: () => void): BrowserWindow {
  const window = new BrowserWindow({
    width: 960,
    height: 720,
    backgroundColor: '#111527',
    show: false,
    autoHideMenuBar: true,
    title: 'meetrec',
    icon: loadWindowIcon(),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  window.on('ready-to-show', () => {
    window.show()
  })

  attachHideToTray(window, {
    onHide: () => {
      void stopAudioProbe()
    },
    onCloseToTray
  })
  attachWindowSecurity(window)
  attachSessionEndHandlers(window)
  loadRenderer(window)

  return window
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  registerLibraryProtocol(recordingsDir)
  const userDataDir = (): string => app.getPath('userData')
  const logger = createDiagnosticsLogger({
    logsDir: () => join(userDataDir(), 'logs'),
    mirrorConsole: !app.isPackaged
  })
  logger.info('app', 'MeetRec started', {
    version: app.getVersion(),
    platform: process.platform,
    packaged: app.isPackaged
  })
  const secrets = new SecretStore({
    userDataDir,
    safeStorage,
    warn: (message) => logger.warn('secrets', message)
  })
  const settings = new SettingsService({
    secrets,
    userDataDir,
    isPackaged: app.isPackaged,
    warn: (message) => logger.warn('settings', message),
    openExternal: (url) => openExternalOrThrow(url),
    openProxyExternal: async (url) => {
      const safe = validateProxyUrl(url, {
        isPackaged: app.isPackaged,
        allowPath: true,
        allowQuery: true
      })
      await shell.openExternal(safe)
    }
  })
  const controller = new RecordingController()
  const hooks: RecordingHooks = { logger }
  const stopActiveRecording = (): Promise<unknown> => stopRecording(controller, hooks)
  const flushActiveRecording = async (): Promise<void> => {
    await controller.waitForStart()
    if (controller.status().phase === 'recording') {
      await stopActiveRecording()
    } else {
      await controller.waitUntilSettled()
    }
  }

  const migration = createLibraryMigrationJob({
    recordingsDir,
    getActiveRecordingId: () => controller.recordingId(),
    onError: (error) => {
      logger.warn('migration', error instanceof Error ? error.message : 'Library migration failed.')
    }
  })
  stopMigration = () => migration.stop()

  let recoveryNotice: RecordingRecoveryNotice | null = null
  const broadcastRecovery = (notice: RecordingRecoveryNotice | null): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.recordingRecovered, notice)
      }
    }
  }
  const broadcastLevels = (levels: RecordingLevels): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.recordingLevels, levels)
      }
    }
  }
  controller.setOnLevels(broadcastLevels)

  let calendarService: CalendarService | null = null
  const library = new LibraryService(
    recordingsDir,
    (role) => settings.readAuth(role),
    (uploads) => {
      const calendar = calendarService
      if (!calendar) throw new Error('Connect again.')
      return removeUploadedCopies({
        uploads,
        getAccess: (provider, force = false) => calendar.accessToken(provider, force)
      })
    },
    () => controller.recordingId()
  )
  registerAppIpc(
    controller,
    library,
    settings,
    hooks,
    {
      get: () => recoveryNotice,
      dismiss: () => {
        recoveryNotice = null
        broadcastRecovery(null)
      }
    },
    {
      onLevels: broadcastLevels,
      readSavedDevices: async () => (await settings.status()).capture
    },
    logger
  )
  registerDiagnosticsIpc({ logger, settings })
  const updater = new UpdateService({
    packaged: app.isPackaged,
    portable: isWindowsPortable(),
    currentVersion: app.getVersion(),
    isRecording: () => controller.isActive(),
    createClient: createElectronFeed
  })
  registerUpdaterIpc(updater, logger)

  quitGuard = createQuitGuard({
    isRecordingActive: () => controller.isActive(),
    stopRecording: flushActiveRecording,
    onTimeout: (message) => {
      logger.warn('lifecycle', message)
      showCalendarNotice('Still saving recording', message, () => {
        if (mainWindow && !mainWindow.isDestroyed()) showMeetrecWindow(mainWindow)
      })
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send(IPC.recordingChanged, { ...controller.status(), error: message })
        }
      }
    },
    onCleanup: () => {
      void stopAudioProbe()
      cancelUpdateCheck?.()
      stopCalendar?.()
      stopSearch?.()
      stopMigration?.()
    },
    requestQuit: () => {
      app.quit()
    }
  })

  osLifecycle = createOsLifecycleCoordinator({
    isRecordingActive: () => controller.isActive(),
    flushActiveRecording,
    onReadyToQuit: () => {
      quitGuard?.allowImmediateQuit()
      app.quit()
    }
  })

  const onCloseToTray = createElectronTrayNotice({
    getWindow: () => mainWindow,
    wasShown: () => settings.isTrayNoticeShown(),
    markShown: () => settings.markTrayNoticeShown(),
    onError: (error) => {
      logger.warn('lifecycle', error instanceof Error ? error.message : 'Tray notice failed.')
    }
  })

  mainWindow = createWindow(onCloseToTray)
  void recoverInterruptedRecordings(recordingsDir(), {
    getActiveRecordingId: () => controller.recordingId()
  })
    .then((summary) => {
      for (const failure of summary.failed) {
        logger.warn('recovery', `Failed to recover recording ${failure.id}: ${failure.error}`)
      }
      for (const reset of summary.uploadsReset) {
        broadcastCloudStatus(reset)
      }
      if (summary.recovered.length > 0) {
        logger.info('recovery', `Recovered ${summary.recovered.length} interrupted recording(s).`)
        recoveryNotice = {
          count: summary.recovered.length,
          recordings: summary.recovered.map(({ id, title, durationMs }) => ({
            id,
            title,
            durationMs
          }))
        }
        broadcastRecovery(recoveryNotice)
      }
    })
    .catch((error) => {
      logger.warn(
        'recovery',
        error instanceof Error ? error.message : 'Startup crash recovery failed.'
      )
    })
    .finally(() => {
      migration.schedule()
    })
  cancelUpdateCheck = scheduleLaunchUpdateCheck(
    mainWindow,
    () => updater.check(),
    () => updater.startPeriodicChecks()
  )
  const calendar = attachCalendar({
    mainWindow,
    secrets,
    controller,
    stopRecording: stopActiveRecording,
    userDataDir,
    onRecordingChange: () => {
      updater.syncRecording()
    },
    onPromptWindowCreated: (promptWindow) => {
      attachSessionEndHandlers(promptWindow)
    },
    logger
  })
  calendarService = calendar.service
  const search = attachSearch({
    userDataDir: userDataDir(),
    recordingsDir: recordingsDir(),
    onWarn: (message) => logger.warn('search', message)
  })
  hooks.afterSaved = async (id) => {
    search.notifyRecording(id)
    await uploadIfEnabled(calendar.service, id, () => controller.recordingId(), logger)
    void migration.trigger()
  }
  hooks.afterTranscript = (id) => search.notifyTranscript(id)
  hooks.afterSummary = (id) => search.notifySummary(id)
  hooks.afterSpeakers = (id) => search.notifySpeakers(id)
  hooks.afterDelete = (id) => search.notifyDelete(id)
  stopSearch = () => search.stop()

  controller.setSilenceStop(() => {
    if (!controller.isActive()) return
    void flushActiveRecording().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Stop failed.'
      if (message === 'Not recording.') return
      logger.warn('capture', `Silence auto-stop failed: ${message}`)
    })
  })
  controller.setOnUnexpectedStop((event) => {
    logger.warn('capture', `Recording stopped unexpectedly: ${event.message}`, {
      salvaged: event.salvaged
    })
    showCalendarNotice('Recording stopped unexpectedly', event.message, () => {
      if (mainWindow && !mainWindow.isDestroyed()) showMeetrecWindow(mainWindow)
    })
    if (event.salvaged) {
      void runAfterSavedHook(hooks, event.id)
    }
  })

  powerMonitor.on('suspend', () => {
    void osLifecycle?.onSuspend()
  })
  powerMonitor.on('shutdown', ((event?: { preventDefault?: () => void }) => {
    void osLifecycle?.onShutdown(() => event?.preventDefault?.())
  }) as () => void)

  settings.watchAutoRecord(() => {
    void calendar.service.refreshSchedule()
  })
  stopCalendar = calendar.stop

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow(onCloseToTray)
    }
  })
})

app.on('before-quit', (event) => {
  if (quitGuard) {
    const proceed = quitGuard.onBeforeQuit(() => event.preventDefault())
    if (!proceed) return
  } else {
    cancelUpdateCheck?.()
    stopCalendar?.()
    stopSearch?.()
    stopMigration?.()
  }
  markAppQuitting()
  destroyAllWindows()
})

app.on('will-quit', () => {
  cancelUpdateCheck?.()
  stopCalendar?.()
  stopSearch?.()
  stopMigration?.()
})

app.on('window-all-closed', () => {
  // Hide-to-tray keeps the BrowserWindow alive; quit only via tray Quit.
})
