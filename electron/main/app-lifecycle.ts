import { app, BrowserWindow, Notification } from 'electron'

let quitting = false

export function isAppQuitting(): boolean {
  return quitting
}

export function markAppQuitting(): void {
  quitting = true
}

/** Bring a hidden or minimized window back. */
export function showMeetrecWindow(window: BrowserWindow): void {
  window.setSkipTaskbar(false)
  if (window.isMinimized()) {
    window.restore()
  }
  window.show()
  window.moveTop()
  window.focus()
}

function hideToTray(window: BrowserWindow): void {
  if (window.isMinimized()) {
    window.restore()
  }
  window.setSkipTaskbar(true)
  window.hide()
}

export interface HideToTrayWindowLike {
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown
  on(event: 'hide', listener: () => void): unknown
  isMinimized(): boolean
  restore(): void
  setSkipTaskbar(skip: boolean): void
  hide(): void
}

export interface HideToTrayOptions {
  onHide?: () => void
  onCloseToTray?: () => void
}

export const FIRST_TRAY_NOTICE_TITLE = 'MeetRec'
export const FIRST_TRAY_NOTICE_BODY =
  'MeetRec is still running. Find it in the system tray by the clock.'

export interface FirstTrayNoticeDeps {
  isNotificationSupported: () => boolean
  showNotification: (title: string, body: string) => void
  wasShown: () => boolean | Promise<boolean>
  markShown: () => void | Promise<void>
  onError?: (error: unknown) => void
}

export function createFirstTimeTrayNotice(deps: FirstTrayNoticeDeps): () => Promise<void> {
  let handled = false
  let inFlight: Promise<void> | null = null

  return async () => {
    if (handled) return
    if (inFlight) return inFlight
    const run = async (): Promise<void> => {
      if (!deps.isNotificationSupported()) return
      try {
        if (await deps.wasShown()) {
          handled = true
          return
        }
        handled = true
        deps.showNotification(FIRST_TRAY_NOTICE_TITLE, FIRST_TRAY_NOTICE_BODY)
        await deps.markShown()
      } catch (error) {
        deps.onError?.(error)
      }
    }
    inFlight = run().finally(() => {
      inFlight = null
    })
    return inFlight
  }
}

export function createElectronTrayNotice(options: {
  getWindow: () => BrowserWindow | null
  wasShown: () => boolean | Promise<boolean>
  markShown: () => void | Promise<void>
  onError?: (error: unknown) => void
}): () => void {
  const trigger = createFirstTimeTrayNotice({
    isNotificationSupported: () => Notification.isSupported(),
    showNotification: (title, body) => {
      const notice = new Notification({ title, body })
      notice.on('click', () => {
        const win = options.getWindow()
        if (win && !win.isDestroyed()) showMeetrecWindow(win)
      })
      notice.show()
    },
    wasShown: options.wasShown,
    markShown: options.markShown,
    onError: options.onError
  })
  return () => {
    void trigger()
  }
}

/**
 * Close (X) → hide to tray.
 * Minimize → leave as a normal WM minimize (stays in the bottom icon list).
 * Quit from the tray menu → exit via app.quit() so before-quit can stop active capture.
 * Calls `onHide` whenever the window hides (including close-to-tray) so idle audio probes stop.
 */
export function attachHideToTray(window: HideToTrayWindowLike, options?: HideToTrayOptions): void {
  window.on('hide', () => {
    options?.onHide?.()
  })
  window.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    options?.onHide?.()
    hideToTray(window as BrowserWindow)
    options?.onCloseToTray?.()
  })
}

export function destroyAllWindows(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.destroy()
  }
}

/**
 * Request app exit through Electron's before-quit lifecycle.
 * Never destroys windows before an active recording has flushed and saved.
 */
export function quitMeetrec(): void {
  app.quit()
}
