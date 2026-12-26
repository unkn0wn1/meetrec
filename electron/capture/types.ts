export type CaptureMode = 'mix' | 'mic-only'

export type AudioChannels = 'dual-track' | 'mix' | 'mic-only'

export type SilenceSource = 'silencedetect' | 'levels'

export interface CaptureExitEvent {
  reason: string
  exitedAtMs: number
  code: number | null
  signal: NodeJS.Signals | null
}

export interface CaptureSilenceEvent {
  type: 'silence-start' | 'silence-end'
  /** Stream timestamp in seconds reported by ffmpeg silencedetect. */
  atSec: number
  /** Duration in seconds for silence-end events, if reported. */
  durationSec: number | null
}

export interface CaptureLevelsEvent {
  micRms: number
  sysRms: number
  micPeak: number
  sysPeak: number
  writtenSec: number
}

export interface CaptureDeviceChangeEvent {
  role: 'mic' | 'render'
  name: string
}

export interface CaptureDeviceInfo {
  id: string
  name: string
  isDefault: boolean
}

export interface CaptureDeviceList {
  platform: NodeJS.Platform
  capture: CaptureDeviceInfo[]
  render: CaptureDeviceInfo[]
}

export interface AudioProbeOptions {
  micOnly?: boolean
  micId?: string | null
  renderId?: string | null
  sampleRate?: number
  /** Guard checked before and after async spawn so recording:start always wins. */
  isRecordingActive?: () => boolean
  onLevels: (event: CaptureLevelsEvent) => void
  onError?: (message: string) => void
}

export interface AudioProbeHandle {
  stop(): Promise<void>
}

export interface CaptureStartOptions {
  /** Output file path or segment pattern (e.g. `<dir>/segments/seg-%05d.mp3`). */
  outPath: string
  sampleRate?: number
  /** Segment duration in seconds for segmented MP3 capture (default 10). */
  segmentTimeSec?: number
  /** Explicitly record microphone only instead of mic + system audio. */
  micOnly?: boolean
  /** Optional platform-specific microphone endpoint ID (null/omitted = OS default). */
  micId?: string | null
  /** Optional platform-specific render/monitor endpoint ID (null/omitted = OS default). */
  renderId?: string | null
  onSilenceEvent?: (event: CaptureSilenceEvent) => void
  onLevels?: (event: CaptureLevelsEvent) => void
  onWarning?: (message: string) => void
  onDeviceChanged?: (event: CaptureDeviceChangeEvent) => void
  onUnexpectedExit?: (event: CaptureExitEvent) => void
}

export interface CaptureStartResult {
  captureMode: CaptureMode
  audioChannels?: AudioChannels
  silenceSource?: SilenceSource
  note: string | null
  pid?: number | null
}

export interface CaptureStopResult {
  outPath: string
  durationMs: number
  captureMode: CaptureMode
  audioChannels?: AudioChannels
  note: string | null
}

/**
 * OS audio backend. Policy (when to stop) lives in the recording domain.
 * This interface only starts, stops, and reports what was written.
 */
export interface AudioCapture {
  start(opts: CaptureStartOptions): Promise<CaptureStartResult>
  stop(): Promise<CaptureStopResult>
}
