import { existsSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { captureSupport } from '../capture'
import { buildDiagnosticsBundle, defaultDiagnosticsFileName } from '../domains/diagnostics/bundle'
import type { DiagnosticsLogger } from '../domains/diagnostics/logger'
import type { SettingsService } from '../domains/settings/settings-service'
import { DIAGNOSTICS_IPC, type DiagnosticsExportResult } from '../shared/diagnostics-contract'

export interface DiagnosticsIpcDeps {
  logger: DiagnosticsLogger
  settings: SettingsService
}

export function registerDiagnosticsIpc(deps: DiagnosticsIpcDeps): void {
  let lastExportedPath: string | null = null

  ipcMain.handle(DIAGNOSTICS_IPC.export, async (event): Promise<DiagnosticsExportResult> => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const defaultDir = safeDefaultSaveDir()
    const defaultPath = join(defaultDir, defaultDiagnosticsFileName())
    const dialogOptions: Electron.SaveDialogOptions = {
      title: 'Save diagnostics file',
      defaultPath,
      filters: [
        { name: 'Text files', extensions: ['txt'] },
        { name: 'All files', extensions: ['*'] }
      ]
    }
    const result = win
      ? await dialog.showSaveDialog(win, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) {
      return { savedPath: null, canceled: true }
    }

    const [rawSettings, logTail] = await Promise.all([
      deps.settings.readRawSettings(),
      deps.logger.readTail()
    ])
    const body = buildDiagnosticsBundle({
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? 'unknown',
      nodeVersion: process.versions.node ?? 'unknown',
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      osRelease: release(),
      captureSupport: captureSupport(),
      settings: rawSettings,
      logTail
    })
    await writeFile(result.filePath, body, { encoding: 'utf8', mode: 0o600 })
    lastExportedPath = result.filePath
    deps.logger.info('diagnostics', 'Exported diagnostics file.')
    return { savedPath: result.filePath, canceled: false }
  })

  ipcMain.handle(DIAGNOSTICS_IPC.showInFolder, () => {
    if (lastExportedPath && existsSync(lastExportedPath)) {
      shell.showItemInFolder(lastExportedPath)
      return
    }
    const logFile = deps.logger.logPath()
    if (existsSync(logFile)) {
      shell.showItemInFolder(logFile)
      return
    }
    const dir = deps.logger.logsDir()
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    shell.showItemInFolder(dir)
  })
}

function safeDefaultSaveDir(): string {
  try {
    return app.getPath('documents')
  } catch {
    return app.getPath('userData')
  }
}
