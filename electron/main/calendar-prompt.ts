import { BrowserWindow, Notification } from 'electron'
import { isAppQuitting } from './app-lifecycle'
import { loadWindowIcon } from './app-icon'
import { loadRenderer, preloadPath } from './renderer-window'
import { attachWindowSecurity } from './window-security'

export interface CalendarPrompt {
  show: () => void
  hide: () => void
}

export function createCalendarPrompt(
  onWindowCreated?: (window: BrowserWindow) => void
): CalendarPrompt {
  let window: BrowserWindow | null = null

  const ensure = (): BrowserWindow => {
    if (window && !window.isDestroyed()) return window
    const created = new BrowserWindow({
      width: 420,
      height: 400,
      backgroundColor: '#111527',
      show: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      resizable: false,
      title: 'meetrec',
      icon: loadWindowIcon(),
      webPreferences: {
        preload: preloadPath(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    attachWindowSecurity(created)
    onWindowCreated?.(created)
    created.on('close', (event) => {
      if (isAppQuitting()) return
      event.preventDefault()
      created.hide()
    })
    loadRenderer(created, '/calendar-prompt')
    window = created
    return created
  }

  return {
    show: () => {
      const prompt = ensure()
      prompt.show()
      prompt.focus()
    },
    hide: () => {
      if (window && !window.isDestroyed()) window.hide()
    }
  }
}

export function showCalendarNotice(title: string, body: string, onClick: () => void): void {
  if (!Notification.isSupported()) return
  const notice = new Notification({ title, body })
  notice.on('click', onClick)
  notice.show()
}
