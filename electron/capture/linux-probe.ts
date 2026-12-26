import { spawn, type ChildProcess } from 'node:child_process'
import type { AudioProbeHandle, AudioProbeOptions, CaptureDeviceList, CaptureMode } from './types'
import { resolveFfmpegBinary } from './ffmpeg-binary'
import {
  mergePulseSources,
  parseDefaultSink,
  parseDefaultSource,
  parseFfmpegPulseSources,
  parsePactlShortSources,
  toLinuxDeviceList,
  type PulseDevices
} from './pulse-devices'
import { captureBannerArgs, createStderrMonitor } from './silence-detect'

const SAMPLE_RATE = 48_000
const METER_WINDOW_SAMPLES = 4800

export interface LinuxProcessDeps {
  which?: (bin: string) => Promise<boolean>
  runText?: (cmd: string, args: string[]) => Promise<string>
  spawnProcess?: typeof spawn
  resolveFfmpeg?: () => Promise<string>
}

export async function detectPulseDevices(
  ffmpeg: string,
  runText: (cmd: string, args: string[]) => Promise<string>
): Promise<PulseDevices> {
  const [sourcesText, sinkText, shortSourcesText, defaultSourceText] = await Promise.all([
    runText(ffmpeg, ['-hide_banner', '-sources', 'pulse']).catch(() => ''),
    runText('pactl', ['get-default-sink']).catch(() => ''),
    runText('pactl', ['list', 'short', 'sources']).catch(() => ''),
    runText('pactl', ['get-default-source']).catch(() => '')
  ])
  const parsed = parseFfmpegPulseSources(sourcesText)
  const pactlNames = parsePactlShortSources(shortSourcesText)
  const sources = mergePulseSources(parsed.sources, pactlNames)
  const defaultSource = parsed.defaultSource ?? parseDefaultSource(defaultSourceText)
  return {
    defaultSource,
    defaultSink: parseDefaultSink(sinkText),
    sources
  }
}

export async function listLinuxDevices(deps?: LinuxProcessDeps): Promise<CaptureDeviceList> {
  const resolveFfmpeg = deps?.resolveFfmpeg ?? resolveFfmpegBinary
  const which = deps?.which ?? defaultWhich
  const runText = deps?.runText ?? defaultRunText
  const ffmpeg = await resolveFfmpeg()
  if (!(await which('pactl'))) {
    return { platform: 'linux', capture: [], render: [] }
  }
  const devices = await detectPulseDevices(ffmpeg, runText)
  return toLinuxDeviceList(devices)
}

export function linuxProbeArgs(
  plan: { mode: CaptureMode; mic: string; monitor: string | null },
  sampleRate = SAMPLE_RATE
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
        '[mic][sys]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0',
      '-f',
      'null',
      '-'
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
    `asetnsamples=n=${windowSamples}:p=0,astats=metadata=1:reset=1,ametadata@mic=mode=print:key=lavfi.astats.Overall.RMS_level:direct=1`,
    '-f',
    'null',
    '-'
  ]
}

export async function runLinuxAudioProbe(
  plan: { mode: CaptureMode; mic: string; monitor: string | null },
  ffmpeg: string,
  options: AudioProbeOptions,
  spawnProcess: typeof spawn = spawn
): Promise<AudioProbeHandle> {
  const sampleRate = options.sampleRate ?? SAMPLE_RATE
  const args = linuxProbeArgs(plan, sampleRate)
  const child = spawnProcess(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] })

  let stopped = false
  const stderr = createStderrMonitor(undefined, (event) => {
    if (!stopped) options.onLevels(event)
  })
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
  child.once('error', (error) => {
    if (!stopped) options.onError?.(error.message)
  })

  return {
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      await quitFfmpeg(child)
    }
  }
}

export function quitFfmpeg(child: ChildProcess): Promise<void> {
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

export async function defaultWhich(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('which', [bin], { stdio: 'ignore' })
    child.once('exit', (code) => resolve(code === 0))
    child.once('error', () => resolve(false))
  })
}

export function defaultRunText(cmd: string, args: string[]): Promise<string> {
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
