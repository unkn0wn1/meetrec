import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { quit: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { attachHideToTray, type HideToTrayWindowLike } from './app-lifecycle'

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
})
