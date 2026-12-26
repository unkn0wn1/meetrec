import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { quit: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: { isSupported: () => true }
}))

import {
  attachHideToTray,
  createFirstTimeTrayNotice,
  FIRST_TRAY_NOTICE_BODY,
  type HideToTrayWindowLike
} from './app-lifecycle'

function createFakeWindow(): HideToTrayWindowLike & EventEmitter {
  const emitter = new EventEmitter()
  const win = Object.assign(emitter, {
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    setSkipTaskbar: vi.fn(),
    hide: vi.fn(() => {
      emitter.emit('hide')
    })
  })
  return win
}

describe('attachHideToTray', () => {
  it('invokes onHide to stop an active audio probe on close-to-tray and window hide', () => {
    const win = createFakeWindow()
    const onHide = vi.fn()
    attachHideToTray(win, { onHide })

    const preventDefault = vi.fn()
    win.emit('close', { preventDefault })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(onHide).toHaveBeenCalled()
  })

  it('invokes onCloseToTray only on close-to-tray, not on programmatic hide', () => {
    const win = createFakeWindow()
    const onCloseToTray = vi.fn()
    attachHideToTray(win, { onCloseToTray })

    win.emit('hide')
    expect(onCloseToTray).not.toHaveBeenCalled()

    win.emit('close', { preventDefault: vi.fn() })
    expect(onCloseToTray).toHaveBeenCalledTimes(1)
  })
})

describe('createFirstTimeTrayNotice', () => {
  it('shows the OS notification exactly once and persists trayNoticeShown', async () => {
    let shown = false
    const showNotification = vi.fn()
    const markShown = vi.fn(async () => {
      shown = true
    })

    const notify = createFirstTimeTrayNotice({
      isNotificationSupported: () => true,
      showNotification,
      wasShown: async () => shown,
      markShown
    })

    await notify()
    await notify()

    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledWith('MeetRec', FIRST_TRAY_NOTICE_BODY)
    expect(FIRST_TRAY_NOTICE_BODY).toBe(
      'MeetRec is still running. Find it in the system tray by the clock.'
    )
    expect(markShown).toHaveBeenCalledTimes(1)
  })

  it('never shows if already persisted or if OS notifications are unsupported', async () => {
    const showNotification = vi.fn()
    const markShown = vi.fn()

    const alreadyShown = createFirstTimeTrayNotice({
      isNotificationSupported: () => true,
      showNotification,
      wasShown: () => true,
      markShown
    })
    await alreadyShown()
    expect(showNotification).not.toHaveBeenCalled()
    expect(markShown).not.toHaveBeenCalled()

    const unsupported = createFirstTimeTrayNotice({
      isNotificationSupported: () => false,
      showNotification,
      wasShown: () => false,
      markShown
    })
    await unsupported()
    expect(showNotification).not.toHaveBeenCalled()
    expect(markShown).not.toHaveBeenCalled()
  })
})
