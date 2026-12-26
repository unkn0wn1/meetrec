import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  AudioCapture,
  CaptureMode,
  CaptureStartOptions,
  CaptureStartResult,
  CaptureStopResult
} from './types'
import { durationMs } from './duration'
import { resolveFfmpegBinary } from './ffmpeg-binary'
import { attachExitMonitor, waitForStart } from './process-watch'
import {
  monitorNameForSink,
  parseDefaultSink,
  parseFfmpegPulseSources,
  type PulseDevices
} from './pulse-devices'
import {
  captureBannerArgs,
  createStderrMonitor,
  DEFAULT_SEGMENT_TIME_SEC,
  hasNonEmptyCaptureOutput,
  segmentOutputArgs,
  SILENCE_DETECT_FILTER
} from './silence-detect'

const SAMPLE_RATE = 48000

interface RunningCapture {
  child: ChildProcess
  outPath: string
  startedAtMs: number
  captureMode: CaptureMode
  note: string | null
  detachExitMonitor: () => void
}

export class LinuxCapture implements AudioCapture {
  private running: RunningCapture | null = null
  private readonly which: (bin: string) => Promise<boolean>
  private readonly runText: (cmd: string, args: string[]) => Promise<string>
  private readonly spawnProcess: typeof spawn
  private readonly resolveFfmpeg: () => Promise<string>
  private readonly startGraceMs: number

  constructor(deps?: {
    which?: (bin: string) => Promise<boolean>
    runText?: (cmd: string, args: string[]) => Promise<string>
    spawnProcess?: typeof spawn
    resolveFfmpeg?: () => Promise<string>
    startGraceMs?: number
  }) {
    this.which = deps?.which ?? defaultWhich
    this.runText = deps?.runText ?? defaultRunText
    this.spawnProcess = deps?.spawnProcess ?? spawn
    this.resolveFfmpeg = deps?.resolveFfmpeg ?? resolveFfmpegBinary
    this.startGraceMs = deps?.startGraceMs ?? 400
  }

  async start(opts: CaptureStartOptions): Promise<CaptureStartResult> {
    if (this.running) {
      throw new Error('A recording is already in progress.')
    }
    const ffmpeg = await this.resolveFfmpeg()
    if (!(await this.which('pactl'))) {
      throw new Error('pactl is not installed. PipeWire or PulseAudio is required.')
    }

    const devices = await this.detectDevices(ffmpeg)
    const plan = planCapture(devices)
    const sampleRate = opts.sampleRate ?? SAMPLE_RATE
    const segmentTimeSec = opts.segmentTimeSec ?? DEFAULT_SEGMENT_TIME_SEC
    if (opts.outPath.includes('%')) {
      await mkdir(dirname(opts.outPath), { recursive: true })
    }
    const args = ffmpegArgs(plan, opts.outPath, sampleRate, segmentTimeSec)
    const child = this.spawnProcess(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] })

    const stderr = createStderrMonitor(opts.onSilenceEvent)
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk)
    })
    const readStderr = (): string => stderr.readTail()

    const failedEarly = await waitForStart(child, this.startGraceMs)
    if (failedEarly) {
      const detail = readStderr().trim()
      throw new Error(detail ? `ffmpeg failed to start: ${detail}` : 'ffmpeg failed to start.')
    }

    const running: RunningCapture = {
      child,
      outPath: opts.outPath,
      startedAtMs: Date.now(),
      captureMode: plan.mode,
      note: plan.note,
      detachExitMonitor: () => undefined
    }
    running.detachExitMonitor = attachExitMonitor(child, readStderr, (event) => {
      if (this.running === running) this.running = null
      opts.onUnexpectedExit?.(event)
    })
    this.running = running
    return { captureMode: plan.mode, note: plan.note, pid: child.pid ?? null }
  }

  async stop(): Promise<CaptureStopResult> {
    const running = this.running
    if (!running) {
      throw new Error('No recording is in progress.')
    }
    this.running = null
    running.detachExitMonitor()

    await quitFfmpeg(running.child)
    const stoppedAtMs = Date.now()
    if (!(await hasNonEmptyCaptureOutput(running.outPath))) {
      throw new Error(`Recording output is empty: ${running.outPath}`)
    }

    return {
      outPath: running.outPath,
      durationMs: durationMs(running.startedAtMs, stoppedAtMs),
      captureMode: running.captureMode,
      note: running.note
    }
  }

  private async detectDevices(ffmpeg: string): Promise<PulseDevices> {
    const [sourcesText, sinkText] = await Promise.all([
      this.runText(ffmpeg, ['-hide_banner', '-sources', 'pulse']),
      this.runText('pactl', ['get-default-sink'])
    ])
    const parsed = parseFfmpegPulseSources(sourcesText)
    return {
      defaultSource: parsed.defaultSource,
      defaultSink: parseDefaultSink(sinkText),
      sources: parsed.sources
    }
  }
}

export function planCapture(devices: PulseDevices): {
  mode: CaptureMode
  mic: string
  monitor: string | null
  note: string | null
} {
  if (!devices.defaultSource) {
    throw new Error('No default microphone found. Check PulseAudio / PipeWire sources.')
  }
  const sink = devices.defaultSink
  if (!sink) {
    return {
      mode: 'mic-only',
      mic: devices.defaultSource,
      monitor: null,
      note: 'System monitor was not found. Recording microphone only. TODO: mix default sink monitor when pactl reports a sink.'
    }
  }
  const monitor = monitorNameForSink(sink)
  const listed = devices.sources.some((source) => source.name === monitor)
  if (!listed) {
    return {
      mode: 'mix',
      mic: devices.defaultSource,
      monitor,
      note: `Monitor ${monitor} was not listed by ffmpeg; still requesting it from Pulse.`
    }
  }
  return {
    mode: 'mix',
    mic: devices.defaultSource,
    monitor,
    note: null
  }
}

export function ffmpegArgs(
  plan: { mode: CaptureMode; mic: string; monitor: string | null },
  outPath: string,
  sampleRate: number,
  segmentTimeSec = DEFAULT_SEGMENT_TIME_SEC
): string[] {
  const rate = String(sampleRate)
  if (plan.mode === 'mix' && plan.monitor) {
    return [
      ...captureBannerArgs(),
      '-f',
      'pulse',
      '-ac',
      '1',
      '-ar',
      rate,
      '-i',
      plan.mic,
      '-f',
      'pulse',
      '-ac',
      '2',
      '-ar',
      rate,
      '-i',
      plan.monitor,
      '-filter_complex',
      `[0:a]aformat=sample_fmts=s16:sample_rates=${rate}:channel_layouts=mono[mic];` +
        `[1:a]aformat=sample_fmts=s16:sample_rates=${rate}:channel_layouts=stereo[sys];` +
        '[mic][sys]amix=inputs=2:duration=longest:dropout_transition=0,' +
        `aformat=sample_fmts=s16:channel_layouts=stereo,${SILENCE_DETECT_FILTER}`,
      ...segmentOutputArgs(outPath, 2, sampleRate, segmentTimeSec)
    ]
  }

  return [
    ...captureBannerArgs(),
    '-f',
    'pulse',
    '-ac',
    '1',
    '-ar',
    rate,
    '-i',
    plan.mic,
    '-af',
    SILENCE_DETECT_FILTER,
    ...segmentOutputArgs(outPath, 1, sampleRate, segmentTimeSec)
  ]
}

function quitFfmpeg(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, 4000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    const stdin = child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      child.kill('SIGINT')
      return
    }
    stdin.once('error', () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT')
    })
    stdin.write('q\n')
    stdin.end()
  })
}

async function defaultWhich(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('which', [bin], { stdio: 'ignore' })
    child.once('exit', (code) => resolve(code === 0))
    child.once('error', () => resolve(false))
  })
}

function defaultRunText(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', reject)
    child.once('exit', (code) => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (code !== 0 && !text.trim()) {
        reject(new Error(`${cmd} exited ${code ?? 'unknown'}`))
        return
      }
      resolve(text)
    })
  })
}
