export type CaptureMode = 'mix' | 'mic-only'

export type AudioChannels = 'dual-track' | 'mix' | 'mic-only'

export type RecordingPhase = 'idle' | 'recording' | 'stopping' | 'finalizing'

export interface RecordingLevels {
  micRms: number
  sysRms: number
  micPeak: number
  sysPeak: number
  writtenSec: number
}

export interface CaptureDeviceInfo {
  id: string
  name: string
  isDefault: boolean
}

export interface CaptureDeviceList {
  platform: string
  capture: CaptureDeviceInfo[]
  render: CaptureDeviceInfo[]
}

export interface CaptureDeviceSelection {
  micId: string | null
  renderId: string | null
}

export interface RecoveredRecordingView {
  id: string
  title: string
  durationMs: number
}

export interface RecordingRecoveryNotice {
  count: number
  recordings: RecoveredRecordingView[]
}
