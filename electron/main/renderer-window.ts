import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import { is } from '@electron-toolkit/utils'

export function preloadPath(): string {
  const cjs = join(__dirname, '../preload/index.cjs')
  if (existsSync(cjs)) return cjs
  const js = join(__dirname, '../preload/index.js')
  if (existsSync(js)) return js
  return join(__dirname, '../preload/index.mjs')
}

export function rendererHtmlPath(): string {
  return join(__dirname, '../renderer/index.html')
}

export function loadRenderer(window: BrowserWindow, hashPath = '/'): void {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void window.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#${hashPath}`)
  } else {
    void window.loadFile(rendererHtmlPath(), { hash: hashPath })
  }
}
