import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { LinuxCapture } from './linux'
import { WindowsCapture } from './windows'
import type { CaptureExitEvent } from './types'

function fakeChildProcess(): ChildProcess & { stderr: PassThrough } {
  const proc = new EventEmitter() as ChildProcess & { stderr: PassThrough }
  proc.stderr = new PassThrough()
  const stdin = new PassThrough()
  proc.stdin = stdin
  ;(proc as { exitCode: number | null }).exitCode = null
  ;(proc as { signalCode: NodeJS.Signals | null }).signalCode = null
  const exitCleanly = (): void => {
    if (proc.exitCode !== null) return
    ;(proc as { exitCode: number | null }).exitCode = 0
    proc.emit('exit', 0, null)
  }
  stdin.on('data', (chunk: Buffer) => {
    if (chunk.toString('utf8').includes('q')) exitCleanly()
  })
  proc.kill = vi.fn(() => {
    exitCleanly()
    return true
  })
  return proc
}

describe('mid-meeting capture exit monitoring', () => {
  it('notifies on unexpected mid-meeting ffmpeg exit on Linux', async () => {
    const child = fakeChildProcess()
    const capture = new LinuxCapture({
      which: async () => true,
      resolveFfmpeg: async () => '/usr/bin/ffmpeg',
      runText: async (cmd) => {
        if (cmd === 'pactl') return 'alsa_output.sink\n'
        return 'Auto-detected sources for pulse:\n* alsa_input.mic [Mic] (none)\n  alsa_output.sink.monitor [Monitor] (none)\n'
      },
      spawnProcess: (() => child) as unknown as typeof import('node:child_process').spawn,
      startGraceMs: 10
    })

    const events: CaptureExitEvent[] = []
    await capture.start({
      outPath: '/tmp/meetrec-test.wav',
      onUnexpectedExit: (event) => events.push(event)
    })

    child.stderr.write('PulseAudio connection lost\n')
    child.emit('exit', 1, null)

    expect(events).toHaveLength(1)
    expect(events[0]?.code).toBe(1)
    expect(events[0]?.reason).toContain('PulseAudio connection lost')
  })

  it('does not fire unexpected exit on intentional stop on Linux', async () => {
    const child = fakeChildProcess()
    const capture = new LinuxCapture({
      which: async () => true,
      resolveFfmpeg: async () => '/usr/bin/ffmpeg',
      runText: async (cmd) => {
        if (cmd === 'pactl') return ''
        return 'Auto-detected sources for pulse:\n* alsa_input.mic [Mic] (none)\n'
      },
      spawnProcess: (() => child) as unknown as typeof import('node:child_process').spawn,
      startGraceMs: 10
    })

    const events: CaptureExitEvent[] = []
    await capture.start({
      outPath: '/tmp/nonexistent-audio.wav',
      onUnexpectedExit: (event) => events.push(event)
    })

    await expect(capture.stop()).rejects.toThrow()
    expect(events).toHaveLength(0)
  })

  it('notifies on unexpected mid-meeting ffmpeg exit on Windows', async () => {
    const sidecar = fakeChildProcess()
    sidecar.stdout = new PassThrough()
    const ffmpeg = fakeChildProcess()
    const capture = new WindowsCapture({
      resolveSidecar: async () => 'C:\\meetrec-capture.exe',
      resolveFfmpeg: async () => 'C:\\ffmpeg.exe',
      spawnProcess: ((cmd: string) =>
        cmd.includes('meetrec-capture')
          ? sidecar
          : ffmpeg) as unknown as typeof import('node:child_process').spawn,
      startGraceMs: 200
    })

    const events: CaptureExitEvent[] = []
    const startPromise = capture.start({
      outPath: 'C:\\temp\\meetrec-test.mp3',
      onUnexpectedExit: (event) => events.push(event)
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    sidecar.stderr.write(
      '{"type":"started","mode":"dual-track","sampleRate":48000,"channels":2,"micName":"Mic","renderName":"Spk"}\n'
    )
    await startPromise

    ffmpeg.stderr.write('Audio device disconnected\n')
    ffmpeg.emit('exit', 1, null)

    expect(events).toHaveLength(1)
    expect(events[0]?.reason).toContain('Audio device disconnected')
  })
})
