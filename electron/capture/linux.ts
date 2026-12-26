import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  AudioCapture,
  AudioChannels,
  AudioProbeHandle,
  AudioProbeOptions,
  CaptureMode,
  CaptureStartOptions,
  CaptureStartResult,
  CaptureStopResult
} from './types'
import { durationMs } from './duration'
import { resolveFfmpegBinary } from './ffmpeg-binary'
import {
  defaultRunText,
  defaultWhich,
  detectPulseDevices,
  linuxProbeArgs,
  listLinuxDevices,
  quitFfmpeg,
  runLinuxAudioProbe,
  type LinuxProcessDeps
} from './linux-probe'
import { attachExitMonitor, waitForStart } from './process-watch'
import { monitorNameForSink, type PulseDevices } from './pulse-devices'
import {
  captureBannerArgs,
  createStderrMonitor,
  DEFAULT_SEGMENT_TIME_SEC,
  hasNonEmptyCaptureOutput,
  segmentOutputArgs,
  SILENCE_DETECT_FILTER
} from './silence-detect'

export { linuxProbeArgs, listLinuxDevices }

const SAMPLE_RATE = 48_000
const METER_WINDOW_SAMPLES = 4800

const MONITOR_UNAVAILABLE_NOTE =
  'System audio monitor is unavailable, so only the microphone is being recorded.'
const PINNED_RENDER_UNAVAILABLE_NOTE =
  'Selected meeting audio device is unavailable; recording microphone only.'
const PINNED_MIC_UNAVAILABLE_NOTE =
  'Selected microphone is unavailable; using the system default microphone.'

interface RunningCapture {
  child: ChildProcess
  outPath: string
  startedAtMs: number
  captureMode: CaptureMode
  audioChannels: AudioChannels
  note: string | null
  detachExitMonitor: () => void
}

export interface LinuxCaptureDeps extends LinuxProcessDeps {
  startGraceMs?: number
}

export class LinuxCapture implements AudioCapture {
  private running: RunningCapture | null = null
  private readonly which: (bin: string) => Promise<boolean>
  private readonly runText: (cmd: string, args: string[]) => Promise<string>
  private readonly spawnProcess: typeof spawn
  private readonly resolveFfmpeg: () => Promise<string>
  private readonly startGraceMs: number

  constructor(deps?: LinuxCaptureDeps) {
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

    const devices = await detectPulseDevices(ffmpeg, this.runText)
    const plan = planCapture(devices, {
      micOnly: opts.micOnly,
      micId: opts.micId,
      renderId: opts.renderId
    })
    const sampleRate = opts.sampleRate ?? SAMPLE_RATE
    const segmentTimeSec = opts.segmentTimeSec ?? DEFAULT_SEGMENT_TIME_SEC
    if (opts.outPath.includes('%')) {
      await mkdir(dirname(opts.outPath), { recursive: true })
    }
    const args = ffmpegArgs(plan, opts.outPath, sampleRate, segmentTimeSec)
    const child = this.spawnProcess(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] })

    const stderr = createStderrMonitor(opts.onSilenceEvent, opts.onLevels)
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk)
    })
    const readStderr = (): string => stderr.readTail()

    const failedEarly = await waitForStart(child, this.startGraceMs)
    if (failedEarly) {
      const detail = readStderr().trim()
      throw new Error(detail ? `ffmpeg failed to start: ${detail}` : 'ffmpeg failed to start.')
    }

    const audioChannels: AudioChannels = plan.mode === 'mix' ? 'mix' : 'mic-only'
    const running: RunningCapture = {
      child,
      outPath: opts.outPath,
      startedAtMs: Date.now(),
      captureMode: plan.mode,
      audioChannels,
      note: plan.note,
      detachExitMonitor: () => undefined
    }
    running.detachExitMonitor = attachExitMonitor(child, readStderr, (event) => {
      if (this.running === running) this.running = null
      opts.onUnexpectedExit?.(event)
    })
    this.running = running
    return {
      captureMode: plan.mode,
      audioChannels,
      silenceSource: 'silencedetect',
      note: plan.note,
      pid: child.pid ?? null
    }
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
      audioChannels: running.audioChannels,
      note: running.note
    }
  }
}

export async function startLinuxAudioProbe(
  options: AudioProbeOptions,
  deps?: LinuxCaptureDeps
): Promise<AudioProbeHandle> {
  const resolveFfmpeg = deps?.resolveFfmpeg ?? resolveFfmpegBinary
  const which = deps?.which ?? defaultWhich
  const runText = deps?.runText ?? defaultRunText
  const spawnProcess = deps?.spawnProcess ?? spawn

  const ffmpeg = await resolveFfmpeg()
  if (!(await which('pactl'))) {
    throw new Error('pactl is not installed. PipeWire or PulseAudio is required.')
  }
  const devices = await detectPulseDevices(ffmpeg, runText)
  const plan = planCapture(devices, {
    micOnly: options.micOnly,
    micId: options.micId,
    renderId: options.renderId
  })
  return runLinuxAudioProbe(plan, ffmpeg, options, spawnProcess)
}

export interface LinuxCapturePlan {
  mode: CaptureMode
  mic: string
  monitor: string | null
  note: string | null
}

export function planCapture(
  devices: PulseDevices,
  selection?: { micOnly?: boolean; micId?: string | null; renderId?: string | null }
): LinuxCapturePlan {
  const notes: string[] = []
  const requestedMic = selection?.micId?.trim() || null
  const pinnedMicFound = Boolean(
    requestedMic && devices.sources.some((source) => source.name === requestedMic)
  )
  const mic = pinnedMicFound ? requestedMic : devices.defaultSource
  if (!mic) {
    throw new Error('No default microphone found. Check PulseAudio / PipeWire sources.')
  }
  if (requestedMic && !pinnedMicFound) {
    notes.push(PINNED_MIC_UNAVAILABLE_NOTE)
  }
  if (selection?.micOnly) {
    return { mode: 'mic-only', mic, monitor: null, note: joinNotes(notes) }
  }

  const requestedRender = selection?.renderId?.trim() || null
  if (requestedRender) {
    const pinnedMonitor = monitorNameForSink(requestedRender)
    const verified = devices.sources.some((source) => source.name === pinnedMonitor)
    if (!verified) {
      notes.push(PINNED_RENDER_UNAVAILABLE_NOTE)
      return {
        mode: 'mic-only',
        mic,
        monitor: null,
        note: joinNotes(notes)
      }
    }
    return {
      mode: 'mix',
      mic,
      monitor: pinnedMonitor,
      note: joinNotes(notes)
    }
  }

  const defaultMonitor = devices.defaultSink ? monitorNameForSink(devices.defaultSink) : null
  if (!defaultMonitor || !devices.sources.some((source) => source.name === defaultMonitor)) {
    notes.push(MONITOR_UNAVAILABLE_NOTE)
    return {
      mode: 'mic-only',
      mic,
      monitor: null,
      note: joinNotes(notes)
    }
  }

  return {
    mode: 'mix',
    mic,
    monitor: defaultMonitor,
    note: joinNotes(notes)
  }
}

function joinNotes(notes: string[]): string | null {
  return notes.length > 0 ? notes.join(' ') : null
}

export function ffmpegArgs(
  plan: { mode: CaptureMode; mic: string; monitor: string | null },
  outPath: string,
  sampleRate: number,
  segmentTimeSec = DEFAULT_SEGMENT_TIME_SEC
): string[] {
  const rate = String(sampleRate)
  const windowSamples = Math.max(480, Math.round(sampleRate / 10) || METER_WINDOW_SAMPLES)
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
      `[0:a]aformat=sample_fmts=s16:sample_rates=${rate}:channel_layouts=mono,asetnsamples=n=${windowSamples}:p=0,astats=metadata=1:reset=1,ametadata@mic=mode=print:key=lavfi.astats.Overall.RMS_level:direct=1[mic];` +
        `[1:a]aformat=sample_fmts=s16:sample_rates=${rate}:channel_layouts=stereo,asetnsamples=n=${windowSamples}:p=0,astats=metadata=1:reset=1,ametadata@sys=mode=print:key=lavfi.astats.Overall.RMS_level:direct=1[sys];` +
        '[mic][sys]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,' +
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
    `asetnsamples=n=${windowSamples}:p=0,astats=metadata=1:reset=1,ametadata@mic=mode=print:key=lavfi.astats.Overall.RMS_level:direct=1,${SILENCE_DETECT_FILTER}`,
    ...segmentOutputArgs(outPath, 1, sampleRate, segmentTimeSec)
  ]
}
