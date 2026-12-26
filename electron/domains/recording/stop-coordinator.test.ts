import { describe, expect, it, vi } from 'vitest'
import { stopRecording } from './stop-coordinator'

describe('stopRecording coordinator', () => {
  it('runs afterSaved hook once after stop completes and deduplicates concurrent stop paths', async () => {
    let releaseStop!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const controller = {
      stop: vi.fn(async () => {
        await gate
        return {
          outPath: '/tmp/rec-1/audio.mp3',
          id: 'rec-1',
          durationMs: 12_000,
          bytes: 1234,
          captureMode: 'mix' as const
        }
      })
    }
    const afterSaved = vi.fn(async () => undefined)
    const hooks = { afterSaved }

    // Simulate concurrent IPC stop + tray stop / calendar stop / quit stop.
    const ipcStop = stopRecording(controller, hooks)
    const trayStop = stopRecording(controller, hooks)
    expect(trayStop).toBe(ipcStop)

    releaseStop()
    const [r1, r2] = await Promise.all([ipcStop, trayStop])
    expect(r1).toEqual(r2)
    expect(controller.stop).toHaveBeenCalledOnce()
    expect(afterSaved).toHaveBeenCalledOnce()
    expect(afterSaved).toHaveBeenCalledWith('rec-1')
  })

  it('still resolves stop result if afterSaved throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = {
      stop: vi.fn(async () => ({
        outPath: '/tmp/rec-2/audio.mp3',
        id: 'rec-2',
        durationMs: 5_000,
        bytes: 512,
        captureMode: 'mic-only' as const
      }))
    }
    const result = await stopRecording(controller, {
      afterSaved: async () => {
        throw new Error('Drive offline')
      }
    })
    expect(result.id).toBe('rec-2')
    expect(warn).toHaveBeenCalledWith('Drive offline')
    warn.mockRestore()
  })

  it('logs redacted afterSaved failures to the diagnostics logger when provided', async () => {
    const logger = { warn: vi.fn() }
    const controller = {
      stop: vi.fn(async () => ({
        outPath: '/tmp/rec-3/audio.mp3',
        id: 'rec-3',
        durationMs: 4_000,
        bytes: 256,
        captureMode: 'mix' as const
      }))
    }
    const result = await stopRecording(controller, {
      logger,
      afterSaved: async () => {
        throw new Error('Upload failed with Bearer secret_drive_tok and 1//0gGoogleRefreshToken123')
      }
    })
    expect(result.id).toBe('rec-3')
    expect(logger.warn).toHaveBeenCalledTimes(1)
    const [scope, msg, meta] = logger.warn.mock.calls[0]!
    expect(scope).toBe('recording')
    expect(msg).toContain('afterSaved hook failed:')
    expect(msg).not.toContain('secret_drive_tok')
    expect(msg).not.toContain('1//0gGoogleRefreshToken123')
    expect(meta).toEqual({ recordingId: 'rec-3' })
  })
})
