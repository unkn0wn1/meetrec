import { pathToFileURL } from 'node:url'
import { type BrowserWindow, shell } from 'electron'
import { is } from '@electron-toolkit/utils'
import { rendererHtmlPath } from './renderer-window'
import {
  isAllowedRendererNavigation,
  openSafeExternalUrl,
  type AllowedNavigationTarget
} from './safe-external'

export function openExternalSafely(rawUrl: string): Promise<boolean> {
  return openSafeExternalUrl(rawUrl, (url) => shell.openExternal(url))
}

export async function openExternalOrThrow(rawUrl: string): Promise<void> {
  const opened = await openExternalSafely(rawUrl)
  if (!opened) {
    throw new Error('Blocked unsafe external URL.')
  }
}

export function allowedNavigationTarget(): AllowedNavigationTarget {
  const devUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
  let devOrigin: string | null = null
  if (devUrl) {
    try {
      devOrigin = new URL(devUrl).origin
    } catch {
      devOrigin = null
    }
  }
  return {
    devOrigin,
    rendererHtmlUrl: pathToFileURL(rendererHtmlPath()).toString()
  }
}

export function attachWindowSecurity(window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler((details) => {
    void openExternalSafely(details.url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url, allowedNavigationTarget())) {
      event.preventDefault()
    }
  })
}
