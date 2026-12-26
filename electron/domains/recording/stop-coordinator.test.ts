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
})
