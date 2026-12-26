import type { AudioProbeHandle, AudioProbeOptions, CaptureDeviceList } from './types'
import { listLinuxDevices, startLinuxAudioProbe } from './linux'
import { listWindowsDevices, startWindowsAudioProbe } from './windows'

export interface AudioProbeController {
  reserveStart(): number
  startReserved(
    seq: number,
    options: AudioProbeOptions,
    platform?: NodeJS.Platform
  ): Promise<boolean>
  start(options: AudioProbeOptions, platform?: NodeJS.Platform): Promise<boolean>
  stop(): Promise<void>
  isRunning(): boolean
}

export type StartPlatformProbeFn = (
  options: AudioProbeOptions,
  platform: NodeJS.Platform
) => Promise<AudioProbeHandle>

async function defaultStartPlatformProbe(
  options: AudioProbeOptions,
  platform: NodeJS.Platform
): Promise<AudioProbeHandle> {
  if (platform === 'win32') return startWindowsAudioProbe(options)
  if (platform === 'linux') return startLinuxAudioProbe(options)
  throw new Error(`Audio probe is not supported on ${platform}.`)
}

/**
 * Coordinates a single idle audio probe with a monotonic generation counter and
 * post-spawn recording check so a slow spawn racing with `stop()` or `recording:start`
 * can never leak an orphaned live probe process.
 */
export function createAudioProbeController(deps?: {
  startPlatformProbe?: StartPlatformProbeFn
  isRecordingActive?: () => boolean
}): AudioProbeController {
  const startPlatformProbe = deps?.startPlatformProbe ?? defaultStartPlatformProbe
  let activeProbe: AudioProbeHandle | null = null
  let opSeq = 0

  async function stopActive(): Promise<void> {
    const probe = activeProbe
    activeProbe = null
    if (probe) {
      await probe.stop().catch(() => undefined)
    }
  }

  function reserveStart(): number {
    opSeq += 1
    return opSeq
  }

  async function startReserved(
    mySeq: number,
    options: AudioProbeOptions,
    platform: NodeJS.Platform = process.platform
  ): Promise<boolean> {
    const isRecordingActive = options.isRecordingActive ?? deps?.isRecordingActive
    if (opSeq !== mySeq || isRecordingActive?.()) {
      return false
    }

    await stopActive()

    if (opSeq !== mySeq || isRecordingActive?.()) {
      return false
    }

    const handle = await startPlatformProbe(options, platform)

    // Re-check after async spawn: if stop(), another reserveStart(), or recording:start ran
    // while spawning, tear down the late handle immediately without disturbing a newer probe.
    if (opSeq !== mySeq || isRecordingActive?.()) {
      await handle.stop().catch(() => undefined)
      return false
    }

    activeProbe = handle
    return true
  }

  return {
    reserveStart,
    startReserved,

    start(
      options: AudioProbeOptions,
      platform: NodeJS.Platform = process.platform
    ): Promise<boolean> {
      return startReserved(reserveStart(), options, platform)
    },

    async stop(): Promise<void> {
      opSeq += 1
      await stopActive()
    },

    isRunning(): boolean {
      return activeProbe !== null
    }
  }
}

const defaultProbeController = createAudioProbeController()

export async function listCaptureDevices(
  platform: NodeJS.Platform = process.platform
): Promise<CaptureDeviceList> {
  if (platform === 'win32') return listWindowsDevices()
  if (platform === 'linux') return listLinuxDevices()
  return { platform, capture: [], render: [] }
}

export function reserveAudioProbeStart(): number {
  return defaultProbeController.reserveStart()
}

export async function startReservedAudioProbe(
  seq: number,
  options: AudioProbeOptions,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  return defaultProbeController.startReserved(seq, options, platform)
}

export async function startAudioProbe(
  options: AudioProbeOptions,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  await defaultProbeController.start(options, platform)
}

export async function stopAudioProbe(): Promise<void> {
  await defaultProbeController.stop()
}
