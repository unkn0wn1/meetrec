import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  AudioCapture,
  AudioChannels,
  CaptureExitEvent,
  CaptureMode,
  CaptureStartOptions,
  CaptureStartResult,
  CaptureStopResult
} from './types'
import { durationMs } from './duration'
import { resolveFfmpegBinary } from './ffmpeg-binary'
import { attachExitMonitor } from './process-watch'
import { resolveSidecarBinary } from './sidecar-binary'
import {
  buildSidecarArgs,
  createSidecarStderrParser,
  type SidecarCaptureMode
} from './sidecar-protocol'
import {
  createStderrMonitor,
  DEFAULT_SEGMENT_TIME_SEC,
  hasNonEmptyCaptureOutput,
  LIVE_MP3_BITRATE
} from './silence-detect'
import {
  listWindowsDevices,
  startWindowsAudioProbe,
  stopProcessGracefully,
  stopSidecarGracefully,
  waitOrKill
} from './windows-probe'

export { listWindowsDevices, startWindowsAudioProbe }

const SAMPLE_RATE = 48_000
const DUAL_TRACK_MP3_BITRATE = '128k'
const DEFAULT_START_TIMEOUT_MS = 4000
const SIDECAR_STOP_TIMEOUT_MS = 3000
const FFMPEG_STOP_TIMEOUT_MS = 4000

interface RunningCapture {
  sidecar: ChildProcess
  ffmpeg: ChildProcess
  outPath: string
  startedAtMs: number
  captureMode: CaptureMode
  audioChannels: AudioChannels
  note: string | null
  detachExitMonitors: () => void
}

export interface WindowsCaptureDeps {
  spawnProcess?: typeof spawn
  resolveFfmpeg?: () => Promise<string>
  resolveSidecar?: () => Promise<string>
  startGraceMs?: number
}

export class WindowsCapture implements AudioCapture {
  private running: RunningCapture | null = null
  private readonly spawnProcess: typeof spawn
  private readonly resolveFfmpeg: () => Promise<string>
  private readonly resolveSidecar: () => Promise<string>
  private readonly startGraceMs: number

  constructor(deps?: WindowsCaptureDeps) {
    this.spawnProcess = deps?.spawnProcess ?? spawn
    this.resolveFfmpeg = deps?.resolveFfmpeg ?? resolveFfmpegBinary
    this.resolveSidecar = deps?.resolveSidecar ?? resolveSidecarBinary
    this.startGraceMs = deps?.startGraceMs ?? DEFAULT_START_TIMEOUT_MS
  }

  async start(opts: CaptureStartOptions): Promise<CaptureStartResult> {
    if (this.running) {
      throw new Error('A recording is already in progress.')
    }
    const [sidecarBin, ffmpegBin] = await Promise.all([this.resolveSidecar(), this.resolveFfmpeg()])

    const sampleRate = opts.sampleRate ?? SAMPLE_RATE
    const segmentTimeSec = opts.segmentTimeSec ?? DEFAULT_SEGMENT_TIME_SEC
    const sidecarMode: SidecarCaptureMode = opts.micOnly ? 'mic-only' : 'dual-track'
    const channels: 1 | 2 = sidecarMode === 'dual-track' ? 2 : 1

    if (opts.outPath.includes('%')) {
      await mkdir(dirname(opts.outPath), { recursive: true })
    }

    const sidecarArgs = buildSidecarArgs({
      runMode: 'pcm-stdout',
      captureMode: sidecarMode,
      micId: opts.micId,
      renderId: opts.renderId,
      sampleRate
    })
    const ffmpegArgs = windowsFfmpegArgs({
      outPath: opts.outPath,
      sampleRate,
      channels,
      segmentTimeSec
    })

    const sidecar = this.spawnProcess(sidecarBin, sidecarArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const ffmpeg = this.spawnProcess(ffmpegBin, ffmpegArgs, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true
    })

    if (sidecar.stdout && ffmpeg.stdin) {
      sidecar.stdout.on('error', () => undefined)
      ffmpeg.stdin.on('error', () => undefined)
      sidecar.stdout.pipe(ffmpeg.stdin)
    }

    const ffmpegStderr = createStderrMonitor()
    ffmpeg.stderr?.on('data', (chunk: Buffer) => {
      ffmpegStderr.push(chunk)
    })

    let startupWarning: string | null = null
    let startedReceived = false
    let actualMode: SidecarCaptureMode = sidecarMode
    let resolveStartedSignal: (() => void) | null = null

    const sidecarStderr = createSidecarStderrParser((event) => {
      if (event.type === 'started') {
        startedReceived = true
        actualMode = event.mode
        resolveStartedSignal?.()
      } else if (event.type === 'levels') {
        opts.onLevels?.({
          micRms: event.micRms,
          sysRms: event.sysRms,
          micPeak: event.micPeak,
          sysPeak: event.sysPeak,
          writtenSec: event.writtenSec
        })
      } else if (event.type === 'warning') {
        if (!startedReceived && !startupWarning) startupWarning = event.message
        opts.onWarning?.(event.message)
      } else if (event.type === 'device_changed') {
        opts.onDeviceChanged?.({ role: event.role, name: event.name })
      }
    })
    sidecar.stderr?.on('data', (chunk: Buffer) => {
      sidecarStderr.push(chunk)
    })

    const startFailure = await waitForPipelineStart(
      sidecar,
      ffmpeg,
      this.startGraceMs,
      (notifyStarted) => {
        resolveStartedSignal = notifyStarted
        if (startedReceived) notifyStarted()
      }
    )
    resolveStartedSignal = null

    if (startFailure) {
      sidecarStderr.flush()
      await Promise.allSettled([
        stopSidecarGracefully(sidecar, 1000),
        stopProcessGracefully(ffmpeg, 1000)
      ])
      const sidecarDetail = sidecarStderr.readErrorTail().trim()
      const ffmpegDetail = ffmpegStderr.readTail().trim()
      const detail =
        startFailure.who === 'ffmpeg'
          ? ffmpegDetail || startFailure.errorMessage || sidecarDetail
          : sidecarDetail || startFailure.errorMessage || ffmpegDetail
      const prefix =
        startFailure.who === 'timeout'
          ? 'Windows audio capture timed out waiting to start'
          : startFailure.who === 'sidecar'
            ? 'Windows audio capture failed to start'
            : 'ffmpeg failed to start'
      throw new Error(detail ? `${prefix}: ${detail}` : `${prefix}.`)
    }

    const captureMode: CaptureMode = actualMode === 'mic-only' ? 'mic-only' : 'mix'
    const audioChannels: AudioChannels = actualMode === 'mic-only' ? 'mic-only' : 'dual-track'
    const note = startupWarning

    const running: RunningCapture = {
      sidecar,
      ffmpeg,
      outPath: opts.outPath,
      startedAtMs: Date.now(),
      captureMode,
      audioChannels,
      note,
      detachExitMonitors: () => undefined
    }

    let unexpectedHandled = false
    const onChildExit = (who: 'sidecar' | 'ffmpeg', event: CaptureExitEvent): void => {
      if (unexpectedHandled) return
      unexpectedHandled = true
      running.detachExitMonitors()
      if (this.running === running) this.running = null
      const survivor = who === 'sidecar' ? ffmpeg : sidecar
      void stopProcessGracefully(survivor, who === 'sidecar' ? FFMPEG_STOP_TIMEOUT_MS : 1000)
      opts.onUnexpectedExit?.(event)
    }

    const detachSidecar = attachExitMonitor(
      sidecar,
      () => {
        sidecarStderr.flush()
        return sidecarStderr.readErrorTail()
      },
      (event) => onChildExit('sidecar', event)
    )
    const detachFfmpeg = attachExitMonitor(
      ffmpeg,
      () => ffmpegStderr.readTail(),
      (event) => onChildExit('ffmpeg', event)
    )
    running.detachExitMonitors = () => {
      detachSidecar()
      detachFfmpeg()
    }

    this.running = running
    return {
      captureMode,
      audioChannels,
      silenceSource: 'levels',
      note,
      pid: sidecar.pid ?? ffmpeg.pid ?? null
    }
  }

  async stop(): Promise<CaptureStopResult> {
    const running = this.running
    if (!running) {
      throw new Error('No recording is in progress.')
    }
    this.running = null
    running.detachExitMonitors()

    await stopSidecarGracefully(running.sidecar, SIDECAR_STOP_TIMEOUT_MS)
    if (running.ffmpeg.stdin && !running.ffmpeg.stdin.destroyed && running.ffmpeg.stdin.writable) {
      running.ffmpeg.stdin.end()
    }
    await waitOrKill(running.ffmpeg, FFMPEG_STOP_TIMEOUT_MS)

    const stoppedAtMs = Date.now()
    if (!(await hasNonEmptyCaptureOutput(running.outPath))) {
      throw new Error(`Recording output is empty: ${running.outPath}`)
    }

    return {
      outPath: running.outPath,
      durationMs: durationMs(running.startedAtMs, stoppedAtMs),
      captureMode: running.captureMode,
      audioChannels: running.audioChannels,
      note: running.note
    }
  }
}

export function windowsFfmpegArgs(options: {
  outPath: string
  sampleRate: number
  channels: 1 | 2
  segmentTimeSec?: number
}): string[] {
  const segmentTimeSec = options.segmentTimeSec ?? DEFAULT_SEGMENT_TIME_SEC
  const isDualTrack = options.channels === 2
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'warning',
    '-f',
    's16le',
    '-ar',
    String(options.sampleRate),
    '-ac',
    String(options.channels),
    '-i',
    'pipe:0',
    '-c:a',
    'libmp3lame',
    '-b:a',
    isDualTrack ? DUAL_TRACK_MP3_BITRATE : LIVE_MP3_BITRATE,
    ...(isDualTrack ? ['-joint_stereo', '0'] : []),
    '-f',
    'segment',
    '-segment_time',
    String(segmentTimeSec),
    '-reset_timestamps',
    '1',
    '-segment_format',
    'mp3',
    options.outPath
  ]
}

interface PipelineStartFailure {
  who: 'sidecar' | 'ffmpeg' | 'timeout'
  errorMessage?: string
}

function waitForPipelineStart(
  sidecar: ChildProcess,
  ffmpeg: ChildProcess,
  timeoutMs: number,
  onStartedHook: (resolveStarted: () => void) => void
): Promise<PipelineStartFailure | null> {
  return new Promise((resolve) => {
    let settled = false
    let postStartTimer: ReturnType<typeof setTimeout> | null = null
    const done = (result: PipelineStartFailure | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (postStartTimer) clearTimeout(postStartTimer)
      sidecar.removeListener('exit', onSidecarExit)
      sidecar.removeListener('error', onSidecarError)
      ffmpeg.removeListener('exit', onFfmpegExit)
      ffmpeg.removeListener('error', onFfmpegError)
      resolve(result)
    }

    const onSidecarExit = (): void => done({ who: 'sidecar' })
    const onSidecarError = (err: Error): void => done({ who: 'sidecar', errorMessage: err.message })
    const onFfmpegExit = (): void => done({ who: 'ffmpeg' })
    const onFfmpegError = (err: Error): void => done({ who: 'ffmpeg', errorMessage: err.message })

    sidecar.once('exit', onSidecarExit)
    sidecar.once('error', onSidecarError)
    ffmpeg.once('exit', onFfmpegExit)
    ffmpeg.once('error', onFfmpegError)

    const timer = setTimeout(() => {
      done({ who: 'timeout' })
    }, timeoutMs)

    onStartedHook(() => {
      clearTimeout(timer)
      if (postStartTimer) return
      postStartTimer = setTimeout(() => done(null), 30)
    })
  })
}
