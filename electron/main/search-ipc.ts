import { BrowserWindow, ipcMain } from 'electron'
import { createSearchService, type SearchDeps, type SearchService } from '../domains/search/service'
import { SEARCH_IPC } from '../shared/search-contract'

export interface SearchHooks {
  notifyRecording: (id: string) => void
  notifyTranscript: (id: string) => void
  notifySummary: (id: string) => void
  notifySpeakers: (id: string) => void
  notifyTitle: (id: string) => void
  notifyDelete: (id: string) => void
  stop: () => void
}

export function attachSearch(deps: SearchDeps): SearchHooks {
  const service = createSearchService(deps)
  registerSearchIpc(service)
  void service.start()
  return {
    notifyRecording: (id) => service.notifyRecording(id),
    notifyTranscript: (id) => service.notifyTranscript(id),
    notifySummary: (id) => service.notifySummary(id),
    notifySpeakers: (id) => service.notifySpeakers(id),
    notifyTitle: (id) => service.notifyTitle(id),
    notifyDelete: (id) => service.notifyDelete(id),
    stop: () => service.stop()
  }
}

export function registerSearchIpc(service: SearchService): void {
  ipcMain.handle(SEARCH_IPC.get, () => service.snapshot())
  ipcMain.handle(SEARCH_IPC.sync, () => service.sync())
  ipcMain.handle(SEARCH_IPC.rebuild, () => service.rebuild())
  ipcMain.handle(SEARCH_IPC.query, (_event, text: unknown) => {
    if (typeof text !== 'string') return []
    return service.query(text)
  })
  service.onChange((snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send(SEARCH_IPC.changed, snapshot)
    }
  })
}
