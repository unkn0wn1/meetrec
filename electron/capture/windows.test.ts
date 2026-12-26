import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WindowsCapture, listWindowsDevices, windowsFfmpegArgs } from './windows'

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = Math.floor(Math.random() * 10000) + 1000
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true
    this.signalCode = signal ?? 'SIGTERM'
    this.emit('exit', null, this.signalCode)
    return true
  }

  finish(code = 0): void {
    this.exitCode = code
    this.stdout.end()
    this.emit('exit', code, null)
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('windowsFfmpegArgs', () => {
  it('encodes dual-track s16le stdin to 128k MP3 segments with -joint_stereo 0', () => {
    const args = windowsFfmpegArgs({
      outPath: 'C:\\rec\\segments\\seg-%05d.mp3',
      sampleRate: 48000,
      channels: 2,
      segmentTimeSec: 10
    })

    expect(args).toEqual([
      '-hide_banner',
      '-nostats',
      '-loglevel',
      'warning',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      'pipe:0',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      '-joint_stereo',
      '0',
      '-f',
      'segment',
      '-segment_time',
      '10',
      '-reset_timestamps',
      '1',
      '-segment_format',
      'mp3',
      'C:\\rec\\segments\\seg-%05d.mp3'
    ])
  })

  it('omits -joint_stereo 0 for mono mic-only capture', () => {
    const args = windowsFfmpegArgs({
      outPath: 'C:\\rec\\segments\\seg-%05d.mp3',
      sampleRate: 48000,
      channels: 1
    })

    expect(args).not.toContain('-joint_stereo')
    expect(args).toContain('-ac')
    expect(args[args.indexOf('-ac') + 1]).toBe('1')
  })
})

describe('WindowsCapture', () => {
  it('spawns sidecar piped to ffmpeg, forwards telemetry, and stops gracefully via stdin q', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-win-capture-'))
    tempDirs.push(dir)
    const segPattern = join(dir, 'segments', 'seg-%05d.mp3')

    const sidecar = new FakeChild()
    const ffmpeg = new FakeChild()
    const spawned: Array<{ cmd: string; args: string[] }> = []

    const spawnMock = ((cmd: string, args: string[]) => {
      spawned.push({ cmd, args })
      if (cmd.includes('meetrec-capture')) return sidecar as unknown as ChildProcess
      return ffmpeg as unknown as ChildProcess
    }) as unknown as typeof spawn

    const stdinChunks: string[] = []
    sidecar.stdin.on('data', (chunk: Buffer) => {
      stdinChunks.push(chunk.toString('utf8'))
      if (stdinChunks.join('').includes('q')) {
        sidecar.finish(0)
      }
    })
    ffmpeg.stdin.on('finish', () => {
      void writeFile(join(dir, 'segments', 'seg-00000.mp3'), Buffer.from('mp3-data')).then(() => {
        ffmpeg.finish(0)
      })
    })

    const levels: Array<{ micRms: number; sysRms: number }> = []
    const capture = new WindowsCapture({
      spawnProcess: spawnMock,
      resolveSidecar: async () => 'C:\\app\\resources\\capture\\meetrec-capture.exe',
      resolveFfmpeg: async () => 'C:\\app\\resources\\ffmpeg\\ffmpeg.exe',
      startGraceMs: 500
    })

    const startPromise = capture.start({
      outPath: segPattern,
      micId: '{mic-id}',
      renderId: '{render-id}',
      onLevels: (event) => levels.push({ micRms: event.micRms, sysRms: event.sysRms })
    })

    // Emit started + levels from sidecar stderr
    await new Promise((resolve) => setTimeout(resolve, 10))
    sidecar.stderr.write(
      `${JSON.stringify({
        type: 'started',
        mode: 'dual-track',
        sampleRate: 48000,
        channels: 2,
        micName: 'Headset Mic',
        renderName: 'Headset Speakers'
      })}\n`
    )
    sidecar.stderr.write(
      `${JSON.stringify({
        type: 'levels',
        micRms: 0.2,
        sysRms: 0.35,
        micPeak: 0.4,
        sysPeak: 0.5,
        writtenSec: 0.5
      })}\n`
    )

    const started = await startPromise
    expect(started.captureMode).toBe('mix')
    expect(started.audioChannels).toBe('dual-track')
    expect(started.silenceSource).toBe('levels')
    expect(levels).toEqual([{ micRms: 0.2, sysRms: 0.35 }])
    expect(spawned[0]?.args).toContain('--pcm-stdout')
    expect(spawned[0]?.args).toContain('--dual-track')
    expect(spawned[0]?.args).toContain('--mic-id')
    expect(spawned[1]?.args).toContain('-joint_stereo')

    const stopped = await capture.stop()
    expect(stdinChunks.join('')).toContain('q')
    expect(stopped.audioChannels).toBe('dual-track')
    expect(stopped.captureMode).toBe('mix')
  })

  it('triggers onUnexpectedExit once and terminates survivor if ffmpeg crashes mid-recording', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-win-crash-'))
    tempDirs.push(dir)
    const segPattern = join(dir, 'segments', 'seg-%05d.mp3')

    const sidecar = new FakeChild()
    const ffmpeg = new FakeChild()
    const spawnMock = ((cmd: string) =>
      cmd.includes('meetrec-capture') ? sidecar : ffmpeg) as unknown as typeof spawn

    const onUnexpectedExit = vi.fn()
    const capture = new WindowsCapture({
      spawnProcess: spawnMock,
      resolveSidecar: async () => 'meetrec-capture.exe',
      resolveFfmpeg: async () => 'ffmpeg.exe',
      startGraceMs: 500
    })

    const startPromise = capture.start({ outPath: segPattern, onUnexpectedExit })
    await new Promise((resolve) => setTimeout(resolve, 10))
    sidecar.stderr.write(
      '{"type":"started","mode":"dual-track","sampleRate":48000,"channels":2,"micName":"Mic","renderName":"Spk"}\n'
    )
    await startPromise

    ffmpeg.stderr.write('encoder error\n')
    ffmpeg.finish(1)

    expect(onUnexpectedExit).toHaveBeenCalledTimes(1)
    expect(onUnexpectedExit.mock.calls[0]?.[0]?.reason).toContain('encoder error')
  })

  it('rejects startup on timeout without a started event, kills both children, and leaves capture idle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meetrec-win-timeout-'))
    tempDirs.push(dir)
    const segPattern = join(dir, 'segments', 'seg-%05d.mp3')

    const sidecar = new FakeChild()
    const ffmpeg = new FakeChild()
    // Simulate a hung sidecar/ffmpeg that never exits on stdin close so fallback kill() fires.
    sidecar.stdin.destroy()
    ffmpeg.stdin.destroy()
    const spawnMock = ((cmd: string) =>
      cmd.includes('meetrec-capture') ? sidecar : ffmpeg) as unknown as typeof spawn

    const capture = new WindowsCapture({
      spawnProcess: spawnMock,
      resolveSidecar: async () => 'meetrec-capture.exe',
      resolveFfmpeg: async () => 'ffmpeg.exe',
      startGraceMs: 40
    })

    const startPromise = capture.start({ outPath: segPattern })
    await new Promise((resolve) => setTimeout(resolve, 5))
    sidecar.stderr.write('WASAPI COM init hung\n')

    await expect(startPromise).rejects.toThrow(/timed out waiting to start: WASAPI COM init hung/)
    expect(sidecar.killed).toBe(true)
    expect(ffmpeg.killed).toBe(true)
    await expect(capture.stop()).rejects.toThrow(/No recording is in progress/)
  })
})

describe('listWindowsDevices', () => {
  it('parses JSON device list from sidecar stdout', async () => {
    const child = new FakeChild()
    const spawnMock = (() => child) as unknown as typeof spawn

    const promise = listWindowsDevices({
      resolveSidecar: async () => 'meetrec-capture.exe',
      spawnProcess: spawnMock
    })

    await new Promise((resolve) => setTimeout(resolve, 5))
    child.stdout.write(
      JSON.stringify({
        capture: [{ id: 'm1', name: 'USB Mic', isDefault: true }],
        render: [{ id: 'r1', name: 'Speakers', isDefault: true }]
      })
    )
    child.finish(0)

    const result = await promise
    expect(result).toEqual({
      platform: 'win32',
      capture: [{ id: 'm1', name: 'USB Mic', isDefault: true }],
      render: [{ id: 'r1', name: 'Speakers', isDefault: true }]
    })
  })
})
