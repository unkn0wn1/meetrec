import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AudioCapture,
  CaptureExitEvent,
  CaptureSilenceEvent,
  CaptureStartOptions
} from '../../capture'
import type { RecordingStatus } from '../../shared/ipc-contract'
import { recordingLayout } from './layout'
import { RecordingController, type UnexpectedStopEvent } from './recording-controller'
import { hasSessionJournal, readSessionJournal } from './session-journal'
import { readMeta, writeMeta } from './store'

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

  it('rejects start() while stop() is finalizing, deduplicates stop(), emits finalizing phase, and cleans session.json only after audio.mp3 + meta.json commit', async () => {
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
        writeFileSync(join(dirname(opts.outPath), 'seg-00000.mp3'), 'seg0')
        writeFileSync(join(dirname(opts.outPath), 'seg-00001.mp3'), 'seg1')
        return { captureMode: 'mix', note: null, pid: 7777 }
      },
      async stop() {
        stopCalls += 1
        await stopGate
        return { outPath: activeOutPath, durationMs: 4200, captureMode: 'mix', note: null }
      }
    }

    const statuses: RecordingStatus[] = []
    let journalExistedDuringFinalize = false
    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      finalizeSegments: async ({ outputPath, segmentsDir }) => {
        journalExistedDuringFinalize = await hasSessionJournal(dirname(segmentsDir))
        writeFileSync(outputPath, 'concat-mp3-data')
        return { outputPath, bytes: 'concat-mp3-data'.length, segmentCount: 2, durationMs: 18_500 }
      }
    })
    controller.setOnChange((s) => statuses.push(s))

    await controller.start()
    const id = controller.recordingId()!
    const layout = recordingLayout(root, id)
    expect(await hasSessionJournal(layout.dir)).toBe(true)
    const journal = await readSessionJournal(layout.dir)
    expect(journal?.format).toBe('mp3-segments')
    expect(journal?.pid).toBe(7777)
    expect(journal?.status).toBe('recording')

    const stop1 = controller.stop()
    const stop2 = controller.stop()
    expect(stop2).toBe(stop1)
    expect(controller.status().phase).toBe('stopping')
    expect(controller.recordingId()).toBe(id)

    await expect(controller.start()).rejects.toThrow('Still finalizing')

    releaseStop()
    const [r1, r2] = await Promise.all([stop1, stop2])
    expect(r1).toEqual(r2)
    expect(r1.durationMs).toBe(18_500)
    expect(stopCalls).toBe(1)
    expect(journalExistedDuringFinalize).toBe(true)
    expect(controller.status().phase).toBe('idle')
    expect(controller.recordingId()).toBeNull()
    expect(statuses.map((s) => s.phase)).toEqual(['recording', 'stopping', 'finalizing', 'idle'])
    expect(await hasSessionJournal(layout.dir)).toBe(false)
    expect(existsSync(layout.segmentsDir)).toBe(false)
    const meta = await readMeta(root, id)
    expect(meta?.durationMs).toBe(18_500)
    expect(meta?.paths.audio).toBe('audio.mp3')
  })

  it('salvages unexpected mid-meeting exit from surviving MP3 segments with real probed duration', async () => {
    const root = makeRoot()
    let exitHook: ((event: CaptureExitEvent) => void) | undefined
    const startMs = Date.parse('2026-09-24T10:00:00.000Z')
    const crashMs = startMs + 75_000
    let clock = startMs

    const capture: AudioCapture = {
      async start(opts: CaptureStartOptions) {
        exitHook = opts.onUnexpectedExit
        writeFileSync(join(dirname(opts.outPath), 'seg-00000.mp3'), 'salvaged-segment-0')
        return { captureMode: 'mix', note: null, pid: 1234 }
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
      probeDurationMs: async () => 10_000
    })
    controller.setOnChange((s) => statuses.push(s))
    controller.setOnUnexpectedStop((e) => unexpected.push(e))

    await controller.start()
    const id = controller.recordingId()!
    const layout = recordingLayout(root, id)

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
    expect(meta?.durationMs).toBe(10_000)
    expect(meta?.endedAt).toBe(new Date(crashMs).toISOString())
    expect(meta?.paths.audio).toBe('audio.mp3')
    expect(readFileSync(layout.audioPath, 'utf8')).toBe('salvaged-segment-0')
    expect(await hasSessionJournal(layout.dir)).toBe(false)
    expect(existsSync(layout.segmentsDir)).toBe(false)
  })

  it('triggers silence auto-stop via live silencedetect events without disk polling', async () => {
    vi.useFakeTimers()
    try {
      const root = makeRoot()
      let silenceHook: ((event: CaptureSilenceEvent) => void) | undefined
      const startMs = Date.parse('2026-09-24T10:00:00.000Z')
      vi.setSystemTime(startMs)

      const capture: AudioCapture = {
        async start(opts: CaptureStartOptions) {
          silenceHook = opts.onSilenceEvent
          writeFileSync(join(dirname(opts.outPath), 'seg-00000.mp3'), 'quiet-audio')
          return { captureMode: 'mix', note: null, pid: 2222 }
        },
        async stop() {
          return { outPath: '', durationMs: 35_000, captureMode: 'mix', note: null }
        }
      }

      const stopRequested = vi.fn()
      const controller = new RecordingController({
        recordingsDir: () => root,
        createCapture: () => capture,
        captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
        assertCaptureSupported: () => undefined,
        readSilencePolicy: () => ({ enabled: true, seconds: 30 }),
        now: () => Date.now(),
        probeDurationMs: async () => 35_000
      })
      controller.setSilenceStop(stopRequested)

      await controller.start()

      // Sound resumes before threshold -> cancels silence trip.
      vi.advanceTimersByTime(20_000)
      silenceHook?.({ type: 'silence-start', atSec: 18, durationSec: null })
      vi.advanceTimersByTime(10_000)
      silenceHook?.({ type: 'silence-end', atSec: 28, durationSec: 10 })
      vi.advanceTimersByTime(30_000)
      expect(stopRequested).not.toHaveBeenCalled()

      // Sustained silence started at t=58s (detected at t=60s) -> 28s remaining until 30s threshold.
      silenceHook?.({ type: 'silence-start', atSec: 58, durationSec: null })
      vi.advanceTimersByTime(27_000)
      expect(stopRequested).not.toHaveBeenCalled()
      vi.advanceTimersByTime(2_000)
      expect(stopRequested).toHaveBeenCalledOnce()

      await controller.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes isActive() and recordingId() while capture.start() is still in flight', async () => {
    const root = makeRoot()
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })

    const capture: AudioCapture = {
      async start(opts) {
        writeFileSync(join(dirname(opts.outPath), 'seg-00000.mp3'), 'seg0')
        await startGate
        return { captureMode: 'mix', note: null }
      },
      async stop() {
        return { outPath: '', durationMs: 0, captureMode: 'mix', note: null }
      }
    }

    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      probeDurationMs: async () => 1000
    })

    const starting = controller.start()
    expect(controller.isActive()).toBe(true)
    const idDuringStart = controller.recordingId()
    expect(idDuringStart).not.toBeNull()
    await expect(controller.start()).rejects.toThrow('Already recording.')

    releaseStart()
    await starting
    expect(controller.recordingId()).toBe(idDuringStart)
    expect(controller.status().phase).toBe('recording')
    await controller.stop()
  })

  it('stops started capture cleanly when writeMeta throws during start()', async () => {
    const root = makeRoot()
    const stopSpy = vi.fn(async () => ({
      outPath: '',
      durationMs: 0,
      captureMode: 'mix' as const,
      note: null
    }))
    const capture: AudioCapture = {
      async start(opts) {
        writeFileSync(join(dirname(opts.outPath), 'seg-00000.mp3'), 'seg0')
        return { captureMode: 'mix', note: null }
      },
      stop: stopSpy
    }

    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      writeMeta: async () => {
        throw new Error('disk full')
      }
    })

    await expect(controller.start()).rejects.toThrow('disk full')
    expect(stopSpy).toHaveBeenCalledOnce()
    expect(controller.isActive()).toBe(false)
    expect(controller.recordingId()).toBeNull()
    expect(controller.status().phase).toBe('idle')
  })

  it('routes unexpected exit during writeMeta to salvage and never publishes a dead session', async () => {
    const root = makeRoot()
    let exitHook: ((event: CaptureExitEvent) => void) | undefined
    const startMs = Date.parse('2026-09-24T10:00:00.000Z')
    const crashMs = startMs + 5_000
    const unexpected: UnexpectedStopEvent[] = []

    const capture: AudioCapture = {
      async start(opts) {
        exitHook = opts.onUnexpectedExit
        writeFileSync(join(dirname(opts.outPath), 'seg-00000.mp3'), 'salvaged-during-start')
        return { captureMode: 'mix', note: null }
      },
      async stop() {
        throw new Error('should not stop an already-dead capture')
      }
    }

    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      now: () => startMs,
      probeDurationMs: async () => 1000,
      writeMeta: async (dir, meta) => {
        await writeMeta(dir, meta)
        // Simulate ffmpeg dying before start() finishes publishing this.session.
        exitHook?.({ reason: 'pipe closed', exitedAtMs: crashMs, code: 1, signal: null })
      }
    })
    controller.setOnUnexpectedStop((e) => unexpected.push(e))

    await expect(controller.start()).rejects.toThrow('Recording stopped unexpectedly: pipe closed')
    await controller.waitUntilSettled()

    expect(controller.status().phase).toBe('idle')
    expect(controller.status().error).toBe('Recording stopped unexpectedly: pipe closed')
    expect(controller.recordingId()).toBeNull()
    expect(unexpected).toHaveLength(1)
    expect(unexpected[0]?.salvaged).toBe(true)
    const meta = await readMeta(root, unexpected[0]!.id)
    expect(meta?.durationMs).toBe(1000)
    expect(meta?.paths.audio).toBe('audio.mp3')
  })
})
