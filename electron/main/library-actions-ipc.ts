import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type { DiagnosticsLogger } from '../domains/diagnostics/logger'
import { redactLogText } from '../domains/diagnostics/redact'
import type { LibraryService } from '../domains/recording/library'
import { IPC, type LibraryExportSummaryResult } from '../shared/ipc-contract'
import { requireRecordingId } from './ipc-validation'

const UNSAFE_FILENAME_RE = /[<>:"/\\|?*]+/g

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    out += code < 32 || code === 127 ? '-' : value[i]
  }
  return out
}

export function safeSummaryFileName(
  title: string | null | undefined,
  topic: string | null | undefined,
  fallbackId: string
): string {
  const raw = title?.trim() || topic?.trim() || fallbackId
  const cleaned = stripControlChars(raw)
    .replace(UNSAFE_FILENAME_RE, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 100)
  const base = cleaned || 'meeting-summary'
  return base.toLowerCase().endsWith('.md') ? base : `${base}.md`
}

export function registerLibraryActionIpc(
  library: LibraryService,
  logger?: Pick<DiagnosticsLogger, 'warn'>
): void {
  ipcMain.handle(
    IPC.libraryExportSummary,
    async (event, id: unknown): Promise<LibraryExportSummaryResult> => {
      let cleanId: string | null = null
      try {
        cleanId = requireRecordingId(id)
        const detail = await library.detail(cleanId)
        if (!detail.summary) {
          throw new Error('Generate a summary before saving it to a file.')
        }
        const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
        const fileName = safeSummaryFileName(detail.meta.title, detail.meta.topic, detail.meta.id)
        const defaultPath = join(safeDocumentsDir(), fileName)
        const dialogOptions: Electron.SaveDialogOptions = {
          title: 'Save summary',
          defaultPath,
          filters: [
            { name: 'Markdown', extensions: ['md'] },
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
        await writeFile(result.filePath, detail.summary, 'utf8')
        return { savedPath: result.filePath, canceled: false }
      } catch (error) {
        const message = redactLogText(error instanceof Error ? error.message : String(error))
        logger?.warn(
          'library',
          `library:exportSummary failed: ${message}`,
          cleanId ? { recordingId: cleanId } : undefined
        )
        throw error
      }
    }
  )

  ipcMain.handle(IPC.libraryShowInFolder, async (_event, id: unknown): Promise<void> => {
    let cleanId: string | null = null
    try {
      cleanId = requireRecordingId(id)
      const folderPath = await library.resolveRecordingDir(cleanId)
      shell.showItemInFolder(folderPath)
    } catch (error) {
      const message = redactLogText(error instanceof Error ? error.message : String(error))
      logger?.warn(
        'library',
        `library:showInFolder failed: ${message}`,
        cleanId ? { recordingId: cleanId } : undefined
      )
      throw error
    }
  })
}

function safeDocumentsDir(): string {
  try {
    return app.getPath('documents')
  } catch {
    return app.getPath('userData')
  }
}
