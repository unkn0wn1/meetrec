export type CaptureMode = 'mix' | 'mic-only'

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

export interface CaptureStartOptions {
  /** Output file path or segment pattern (e.g. `<dir>/segments/seg-%05d.mp3`). */
  outPath: string
  sampleRate?: number
  /** Segment duration in seconds for segmented MP3 capture (default 10). */
  segmentTimeSec?: number
  onSilenceEvent?: (event: CaptureSilenceEvent) => void
  onUnexpectedExit?: (event: CaptureExitEvent) => void
}

export interface CaptureStartResult {
  captureMode: CaptureMode
  note: string | null
  pid?: number | null
}

export interface CaptureStopResult {
  outPath: string
  durationMs: number
  captureMode: CaptureMode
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
