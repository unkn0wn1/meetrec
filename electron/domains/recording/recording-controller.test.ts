import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AudioCapture, CaptureExitEvent, CaptureStartOptions } from '../../capture'
import type { RecordingStatus } from '../../shared/ipc-contract'
import { recordingLayout } from './layout'
import { RecordingController, type UnexpectedStopEvent } from './recording-controller'
import { readMeta } from './store'

describe('RecordingController', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  function makeRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-ctrl-'))
    dirs.push(root)
    return root
  }

  it('rejects start() while stop() is finalizing and deduplicates concurrent stop() calls', async () => {
    const root = makeRoot()
    let releaseStop!: () => void
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    let stopCalls = 0
    let activeOutPath = ''

    const capture: AudioCapture = {
      async start(opts) {
        activeOutPath = opts.outPath
        writeFileSync(opts.outPath, Buffer.alloc(128, 1))
        return { captureMode: 'mix', note: null }
      },
      async stop() {
        stopCalls += 1
        await stopGate
        return { outPath: activeOutPath, durationMs: 4200, captureMode: 'mix', note: null }
      }
    }

    const statuses: RecordingStatus[] = []
    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      encodeMp3: async (wav, mp3) => {
        writeFileSync(mp3, 'mp3-data')
        rmSync(wav)
      }
    })
    controller.setOnChange((s) => statuses.push(s))

    await controller.start()
    const id = controller.recordingId()
    expect(id).not.toBeNull()

    const stop1 = controller.stop()
    const stop2 = controller.stop()
    expect(stop2).toBe(stop1)
    expect(controller.status().phase).toBe('stopping')
    expect(controller.recordingId()).toBe(id)

    await expect(controller.start()).rejects.toThrow('Still finalizing')

    releaseStop()
    const [r1, r2] = await Promise.all([stop1, stop2])
    expect(r1).toEqual(r2)
    expect(stopCalls).toBe(1)
    expect(controller.status().phase).toBe('idle')
    expect(controller.recordingId()).toBeNull()
    expect(statuses.map((s) => s.phase)).toEqual(['recording', 'stopping', 'idle'])
  })

  it('handles unexpected mid-meeting exit, salvages audio with failure-time duration, and emits error', async () => {
    const root = makeRoot()
    let exitHook: ((event: CaptureExitEvent) => void) | undefined
    const startMs = Date.parse('2026-09-24T10:00:00.000Z')
    const crashMs = startMs + 75_000
    let clock = startMs

    const capture: AudioCapture = {
      async start(opts: CaptureStartOptions) {
        exitHook = opts.onUnexpectedExit
        writeFileSync(opts.outPath, Buffer.alloc(256, 7))
        return { captureMode: 'mix', note: null }
      },
      async stop() {
        throw new Error('should not be called after unexpected exit')
      }
    }

    const statuses: RecordingStatus[] = []
    const unexpected: UnexpectedStopEvent[] = []
    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      now: () => clock,
      encodeMp3: async (wav, mp3) => {
        writeFileSync(mp3, 'salvaged-mp3')
        rmSync(wav)
      }
    })
    controller.setOnChange((s) => statuses.push(s))
    controller.setOnUnexpectedStop((e) => unexpected.push(e))

    await controller.start()
    const id = controller.recordingId()!

    // Advance wall clock far past crashMs to prove duration uses event.exitedAtMs, not later Date.now().
    clock = crashMs + 600_000
    exitHook?.({ reason: 'device unplugged', exitedAtMs: crashMs, code: 1, signal: null })
    await controller.waitUntilSettled()

    expect(controller.status().phase).toBe('idle')
    expect(controller.status().error).toBe('Recording stopped unexpectedly: device unplugged')
    expect(statuses.some((s) => s.error?.includes('device unplugged'))).toBe(true)
    expect(unexpected).toEqual([
      { id, message: 'Recording stopped unexpectedly: device unplugged', salvaged: true }
    ])

    const meta = await readMeta(root, id)
    expect(meta?.durationMs).toBe(75_000)
    expect(meta?.endedAt).toBe(new Date(crashMs).toISOString())
    expect(meta?.paths.audio).toBe('audio.mp3')
    expect(readFileSync(recordingLayout(root, id).audioPath, 'utf8')).toBe('salvaged-mp3')
  })
})
