import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AudioCapture, CaptureExitEvent, CaptureStartOptions } from '../../capture'
import type { RecordingStatus } from '../../shared/ipc-contract'
import { recordingLayout } from './layout'
import { RecordingController, type UnexpectedStopEvent } from './recording-controller'
import { readMeta, writeMeta } from './store'

function pcmWavBuffer(
  sampleRate: number,
  channels: number,
  bits: number,
  pcmBytes: number,
  headerDataSize = pcmBytes
): Buffer {
  const buffer = Buffer.alloc(44 + pcmBytes)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(Math.min(0xffffffff, 36 + headerDataSize), 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * (bits / 8), 28)
  buffer.writeUInt16LE(channels * (bits / 8), 32)
  buffer.writeUInt16LE(bits, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(headerDataSize >>> 0, 40)
  return buffer
}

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

  it('salvages unexpected mid-meeting exit using real WAV PCM duration rather than wall clock', async () => {
    const root = makeRoot()
    let exitHook: ((event: CaptureExitEvent) => void) | undefined
    const startMs = Date.parse('2026-09-24T10:00:00.000Z')
    const crashMs = startMs + 75_000
    let clock = startMs

    // 1 second of 48 kHz stereo 16-bit PCM = 192,000 bytes + 44-byte WAV header.
    const oneSecondWav = pcmWavBuffer(48000, 2, 16, 192_000)

    const capture: AudioCapture = {
      async start(opts: CaptureStartOptions) {
        exitHook = opts.onUnexpectedExit
        writeFileSync(opts.outPath, oneSecondWav)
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
    expect(meta?.durationMs).toBe(1000)
    expect(meta?.endedAt).toBe(new Date(crashMs).toISOString())
    expect(meta?.paths.audio).toBe('audio.mp3')
    expect(readFileSync(recordingLayout(root, id).audioPath, 'utf8')).toBe('salvaged-mp3')
  })

  it('computes salvaged PCM duration even when ffmpeg crashed with an unclosed 0-byte WAV header', async () => {
    const root = makeRoot()
    let exitHook: ((event: CaptureExitEvent) => void) | undefined
    const startMs = Date.parse('2026-09-24T10:00:00.000Z')
    const crashMs = startMs + 50_000

    // Header has placeholder 0xffffffff data size, with 1s of PCM bytes written on disk.
    const unclosedWav = pcmWavBuffer(48000, 2, 16, 192_000, 0xffffffff)

    const capture: AudioCapture = {
      async start(opts: CaptureStartOptions) {
        exitHook = opts.onUnexpectedExit
        writeFileSync(opts.outPath, unclosedWav)
        return { captureMode: 'mix', note: null }
      },
      async stop() {
        throw new Error('unused')
      }
    }

    const controller = new RecordingController({
      recordingsDir: () => root,
      createCapture: () => capture,
      captureSupport: () => ({ platform: 'linux', supported: true, message: null }),
      assertCaptureSupported: () => undefined,
      readSilencePolicy: () => ({ enabled: false, seconds: 120 }),
      now: () => startMs,
      encodeMp3: async (wav, mp3) => {
        writeFileSync(mp3, 'mp3')
        rmSync(wav)
      }
    })

    await controller.start()
    const id = controller.recordingId()!
    exitHook?.({ reason: 'SIGKILL', exitedAtMs: crashMs, code: null, signal: 'SIGKILL' })
    await controller.waitUntilSettled()

    const meta = await readMeta(root, id)
    expect(meta?.durationMs).toBe(1000)
    expect(meta?.endedAt).toBe(new Date(crashMs).toISOString())
  })

  it('exposes isActive() and recordingId() while capture.start() is still in flight', async () => {
    const root = makeRoot()
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })

    const capture: AudioCapture = {
      async start(opts) {
        writeFileSync(opts.outPath, pcmWavBuffer(48000, 2, 16, 192_000))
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
      readSilencePolicy: () => ({ enabled: false, seconds: 120 })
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
        writeFileSync(opts.outPath, pcmWavBuffer(48000, 2, 16, 192_000))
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
        writeFileSync(opts.outPath, pcmWavBuffer(48000, 2, 16, 192_000))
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
      writeMeta: async (dir, meta) => {
        await writeMeta(dir, meta)
        // Simulate ffmpeg dying before start() finishes publishing this.session.
        exitHook?.({ reason: 'pipe closed', exitedAtMs: crashMs, code: 1, signal: null })
      },
      encodeMp3: async (wav, mp3) => {
        writeFileSync(mp3, 'salvaged-during-start')
        rmSync(wav)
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
