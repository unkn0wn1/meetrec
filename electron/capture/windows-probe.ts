import { spawn, type ChildProcess } from 'node:child_process'
import type { AudioProbeHandle, AudioProbeOptions, CaptureDeviceList } from './types'
import { resolveSidecarBinary } from './sidecar-binary'
import {
  buildSidecarArgs,
  createSidecarStderrParser,
  parseSidecarDeviceList
} from './sidecar-protocol'

const SAMPLE_RATE = 48_000

export async function listWindowsDevices(deps?: {
  resolveSidecar?: () => Promise<string>
  spawnProcess?: typeof spawn
}): Promise<CaptureDeviceList> {
  const resolveSidecar = deps?.resolveSidecar ?? resolveSidecarBinary
  const spawnProcess = deps?.spawnProcess ?? spawn
  const sidecarBin = await resolveSidecar()

  const raw = await new Promise<string>((resolve, reject) => {
    const child = spawnProcess(sidecarBin, buildSidecarArgs({ runMode: 'list-devices' }), {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.once('error', (error) => reject(error))
    child.once('exit', (code) => {
      const outText = Buffer.concat(stdout).toString('utf8')
      if (code === 0) {
        resolve(outText)
        return
      }
      const parser = createSidecarStderrParser(() => undefined)
      parser.push(Buffer.concat(stderr))
      parser.flush()
      const detail = parser.readErrorTail().trim()
      reject(new Error(detail || `meetrec-capture --list-devices exited ${code ?? 'unknown'}`))
    })
  })

  const parsed = parseSidecarDeviceList(raw)
  return {
    platform: 'win32',
    capture: parsed.capture,
    render: parsed.render
  }
}

export async function startWindowsAudioProbe(
  options: AudioProbeOptions,
  deps?: {
    resolveSidecar?: () => Promise<string>
    spawnProcess?: typeof spawn
  }
): Promise<AudioProbeHandle> {
  const resolveSidecar = deps?.resolveSidecar ?? resolveSidecarBinary
  const spawnProcess = deps?.spawnProcess ?? spawn
  const sidecarBin = await resolveSidecar()
  const args = buildSidecarArgs({
    runMode: 'probe-only',
    captureMode: options.micOnly ? 'mic-only' : 'dual-track',
    micId: options.micId,
    renderId: options.renderId,
    sampleRate: options.sampleRate ?? SAMPLE_RATE
  })

  const child = spawnProcess(sidecarBin, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true
  })

  let stopped = false
  const parser = createSidecarStderrParser((event) => {
    if (stopped) return
    if (event.type === 'levels') {
      options.onLevels({
        micRms: event.micRms,
        sysRms: event.sysRms,
        micPeak: event.micPeak,
        sysPeak: event.sysPeak,
        writtenSec: event.writtenSec
      })
    } else if (event.type === 'error') {
      options.onError?.(event.message)
    }
  })

  child.stderr?.on('data', (chunk: Buffer) => {
    parser.push(chunk)
  })
  child.once('error', (error) => {
    if (!stopped) options.onError?.(error.message)
  })

  return {
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      await stopSidecarGracefully(child, 2000)
    }
  }
}

export function stopSidecarGracefully(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }
  const stdin = child.stdin
  if (stdin && !stdin.destroyed && stdin.writable) {
    stdin.once('error', () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    })
    stdin.write('q\n')
    stdin.end()
  } else {
    child.kill()
  }
  return waitOrKill(child, timeoutMs)
}

export function stopProcessGracefully(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }
  if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
    child.stdin.once('error', () => undefined)
    child.stdin.end()
  } else {
    child.kill()
  }
  return waitOrKill(child, timeoutMs)
}

export function waitOrKill(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill()
        } catch {
          // ignore
        }
      }
      resolve()
    }, timeoutMs)
    const finish = (): void => {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', finish)
    child.once('error', finish)
  })
}
