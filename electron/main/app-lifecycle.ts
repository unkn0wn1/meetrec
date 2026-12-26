import { app, BrowserWindow } from 'electron'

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

/**
 * Close (X) → hide to tray.
 * Minimize → leave as a normal WM minimize (stays in the bottom icon list).
 * Quit from the tray menu → exit via app.quit() so before-quit can stop active capture.
 * Calls `onHide` whenever the window hides (including close-to-tray) so idle audio probes stop.
 */
export function attachHideToTray(
  window: HideToTrayWindowLike,
  options?: { onHide?: () => void }
): void {
  window.on('hide', () => {
    options?.onHide?.()
  })
  window.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    options?.onHide?.()
    hideToTray(window as BrowserWindow)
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
