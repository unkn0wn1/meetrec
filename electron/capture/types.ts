export type CaptureMode = 'mix' | 'mic-only'

export interface CaptureExitEvent {
  reason: string
  exitedAtMs: number
  code: number | null
  signal: NodeJS.Signals | null
}

export interface CaptureStartOptions {
  outPath: string
  sampleRate?: number
  onUnexpectedExit?: (event: CaptureExitEvent) => void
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
  start(opts: CaptureStartOptions): Promise<{ captureMode: CaptureMode; note: string | null }>
  stop(): Promise<CaptureStopResult>
}
