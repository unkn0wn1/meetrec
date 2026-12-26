import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../shared/ipc-contract'

const handlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp') },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true })) },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    })
  },
  shell: { showItemInFolder: vi.fn() }
}))

import type { LibraryService } from '../domains/recording/library'
import type { SettingsService } from '../domains/settings/settings-service'
import { registerAppIpc } from './ipc'
import type { RecordingController } from './recording-controller'

function fakeEvent() {
  return {
    sender: {
      isDestroyed: () => false,
      send: vi.fn()
    }
  }
}

describe('diagnostics logging on library IPC failures', () => {
  beforeEach(() => {
    handlers.clear()
  })

  it('logs redacted entries on transcribe, summarize, exportSummary, and showInFolder failures', async () => {
    const logger = { warn: vi.fn() }
    const library = {
      transcribe: vi.fn(async () => {
        throw new Error('Upstream 401 Authorization: Bearer mr_rt_secret_stt_token')
      }),
      summarize: vi.fn(async () => {
        throw new Error('Proxy failed with code=auth_code_123 state=csrf_456')
      }),
      detail: vi.fn(async () => {
        throw new Error('Disk read error for 1//0gRefreshLeakToken')
      }),
      resolveRecordingDir: vi.fn(async () => {
        throw new Error('Recording folder missing: sk-proj-1234567890abcdef')
      })
    } as unknown as LibraryService

    const controller = {
      isActive: () => false,
      recordingId: () => null,
      status: () => ({ phase: 'idle' }),
      start: vi.fn(),
      stop: vi.fn()
    } as unknown as RecordingController

    const settings = {} as unknown as SettingsService

    registerAppIpc(controller, library, settings, { logger }, undefined, undefined, logger)

    await expect(handlers.get(IPC.libraryTranscribe)!(fakeEvent(), 'rec-10')).rejects.toThrow()
    await expect(handlers.get(IPC.librarySummarize)!(fakeEvent(), 'rec-11')).rejects.toThrow()
    await expect(handlers.get(IPC.libraryExportSummary)!(fakeEvent(), 'rec-12')).rejects.toThrow()
    await expect(handlers.get(IPC.libraryShowInFolder)!(fakeEvent(), 'rec-13')).rejects.toThrow()

    expect(logger.warn).toHaveBeenCalledTimes(4)

    const calls = logger.warn.mock.calls.map(([scope, msg, meta]) => ({
      scope: String(scope),
      msg: String(msg),
      meta
    }))

    expect(calls[0]).toMatchObject({ scope: 'library', meta: { recordingId: 'rec-10' } })
    expect(calls[0]!.msg).toContain('library:transcribe failed:')
    expect(calls[0]!.msg).not.toContain('mr_rt_secret_stt_token')

    expect(calls[1]).toMatchObject({ scope: 'library', meta: { recordingId: 'rec-11' } })
    expect(calls[1]!.msg).toContain('library:summarize failed:')
    expect(calls[1]!.msg).not.toContain('auth_code_123')
    expect(calls[1]!.msg).not.toContain('csrf_456')

    expect(calls[2]).toMatchObject({ scope: 'library', meta: { recordingId: 'rec-12' } })
    expect(calls[2]!.msg).toContain('library:exportSummary failed:')
    expect(calls[2]!.msg).not.toContain('1//0gRefreshLeakToken')

    expect(calls[3]).toMatchObject({ scope: 'library', meta: { recordingId: 'rec-13' } })
    expect(calls[3]!.msg).toContain('library:showInFolder failed:')
    expect(calls[3]!.msg).not.toContain('sk-proj-1234567890abcdef')
  })
})
