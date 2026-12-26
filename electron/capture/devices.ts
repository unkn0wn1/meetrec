import type { AudioProbeHandle, AudioProbeOptions, CaptureDeviceList } from './types'
import { listLinuxDevices, startLinuxAudioProbe } from './linux'
import { listWindowsDevices, startWindowsAudioProbe } from './windows'

let activeProbe: AudioProbeHandle | null = null

export async function listCaptureDevices(
  platform: NodeJS.Platform = process.platform
): Promise<CaptureDeviceList> {
  if (platform === 'win32') return listWindowsDevices()
  if (platform === 'linux') return listLinuxDevices()
  return { platform, capture: [], render: [] }
}

export async function startAudioProbe(
  options: AudioProbeOptions,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  await stopAudioProbe()
  if (platform === 'win32') {
    activeProbe = await startWindowsAudioProbe(options)
    return
  }
  if (platform === 'linux') {
    activeProbe = await startLinuxAudioProbe(options)
    return
  }
  throw new Error(`Audio probe is not supported on ${platform}.`)
}

export async function stopAudioProbe(): Promise<void> {
  const probe = activeProbe
  activeProbe = null
  if (probe) {
    await probe.stop().catch(() => undefined)
  }
}
