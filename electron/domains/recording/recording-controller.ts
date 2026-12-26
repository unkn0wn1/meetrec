import { stat } from 'node:fs/promises'
import type { AudioCapture, CaptureExitEvent, CaptureSupport } from '../../capture'
import { buildRecordingFolder } from '../../capture/paths'
import type {
  RecordingStartResult,
  RecordingStatus,
  RecordingStopResult
} from '../../shared/ipc-contract'
import { encodeWavToLibraryMp3 } from './encode-mp3'
import { CAPTURE_AUDIO_FILE, LIBRARY_AUDIO_FILE, recordingLayout } from './layout'
import { emptyMeta, type RecordingCalendarLink, type RecordingMeta } from './meta'
import { statusFromSession, withCaptureSupport, type ActiveSession } from './session'
import { createSilenceWatch, type SilenceWatch } from './silence-watch'
import { readMeta, wavFileDurationMs, writeMeta } from './store'

export interface UnexpectedStopEvent {
  id: string
  message: string
  salvaged: boolean
}

export interface RecordingControllerDeps {
  recordingsDir: () => string
  createCapture: () => AudioCapture
  captureSupport: () => CaptureSupport
  assertCaptureSupported: () => void
  readSilencePolicy: () => { enabled: boolean; seconds: number }
  encodeMp3?: (wavPath: string, mp3Path: string) => Promise<void>
  writeMeta?: (recordingsDir: string, meta: RecordingMeta) => Promise<void>
  now?: () => number
}

export class RecordingController {
  private session: ActiveSession | null = null
  private capture: AudioCapture | null = null
  private startingId: string | null = null
  private startPromise: Promise<RecordingStartResult> | null = null
  private pendingUnexpectedExit: { sessionId: string; event: CaptureExitEvent } | null = null
  private stopPromise: Promise<RecordingStopResult> | null = null
  private salvagePromise: Promise<void> | null = null
  private finalizingId: string | null = null
  private lastError: string | null = null
  private onChange: ((status: RecordingStatus) => void) | null = null
  private onUnexpectedStop: ((event: UnexpectedStopEvent) => void) | null = null
  private silence: SilenceWatch | null = null
  private silenceStop: (() => void) | null = null

  constructor(private readonly deps: RecordingControllerDeps) {}

  setOnChange(listener: (status: RecordingStatus) => void): void {
    this.onChange = listener
  }

  setOnUnexpectedStop(listener: (event: UnexpectedStopEvent) => void): void {
    this.onUnexpectedStop = listener
  }

  /** Silence auto-stop uses the manual stop path, including the upload hook. */
  setSilenceStop(request: () => void): void {
    this.silenceStop = request
  }

  status(): RecordingStatus {
    const phase =
      this.stopPromise || this.salvagePromise ? 'stopping' : this.session ? 'recording' : 'idle'
    return withCaptureSupport(
      statusFromSession(this.session, { phase, error: this.lastError }),
      this.deps.captureSupport()
    )
  }

  /** Returns the active, starting, or finalizing recording id so migration never touches it. */
  recordingId(): string | null {
    return this.session?.id ?? this.finalizingId ?? this.startingId
  }

  isActive(): boolean {
    return Boolean(this.session || this.stopPromise || this.salvagePromise || this.startingId)
  }

  start(input?: {
    title?: string | null
    calendar?: RecordingCalendarLink | null
  }): Promise<RecordingStartResult> {
    if (this.stopPromise || this.salvagePromise) {
      return Promise.reject(new Error('Still finalizing the previous recording.'))
    }
    if (this.session || this.startingId) {
      return Promise.reject(new Error('Already recording.'))
    }
    this.lastError = null
    this.clearSilence()
    try {
      this.deps.assertCaptureSupported()
    } catch (error) {
      return Promise.reject(error)
    }

    const root = this.deps.recordingsDir()
    const nowMs = this.now()
    const folder = buildRecordingFolder(root, new Date(nowMs))
    const startedAt = new Date(nowMs).toISOString()
    const capture = this.deps.createCapture()

    this.startingId = folder.id
    this.pendingUnexpectedExit = null

    const run = this.performStart(root, folder, startedAt, capture, input).finally(() => {
      if (this.startingId === folder.id) this.startingId = null
      if (this.pendingUnexpectedExit?.sessionId === folder.id) this.pendingUnexpectedExit = null
      if (this.startPromise === run) this.startPromise = null
    })
    this.startPromise = run
    return run
  }

  stop(): Promise<RecordingStopResult> {
    this.clearSilence()
    if (this.stopPromise) {
      return this.stopPromise
    }
    if (!this.session || !this.capture) {
      return Promise.reject(new Error('Not recording.'))
    }
    const session = this.session
    const capture = this.capture
    this.session = null
    this.capture = null
    this.finalizingId = session.id
    this.lastError = null
    const job = this.finalizeStop(session, capture).finally(() => {
      this.stopPromise = null
      this.finalizingId = null
      this.emit()
    })
    this.stopPromise = job
    this.emit()
    return job
  }

  /** Wait for any in-flight start, stop, or salvage work to settle. */
  async waitUntilSettled(): Promise<void> {
    const pending = [this.startPromise, this.stopPromise, this.salvagePromise].filter(Boolean)
    await Promise.allSettled(pending)
  }

  /** Wait for an in-flight start() to settle before deciding whether to stop(). */
  async waitForStart(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined)
    }
  }

  private async performStart(
    root: string,
    folder: { id: string; audioPath: string },
    startedAt: string,
    capture: AudioCapture,
    input?: { title?: string | null; calendar?: RecordingCalendarLink | null }
  ): Promise<RecordingStartResult> {
    const started = await capture.start({
      outPath: folder.audioPath,
      onUnexpectedExit: (event) => {
        this.handleUnexpectedExit(folder.id, event)
      }
    })
    const candidate: ActiveSession = {
      id: folder.id,
      outPath: folder.audioPath,
      startedAtMs: Date.parse(startedAt),
      captureMode: started.captureMode,
      note: started.note
    }
    const metaWriter = this.deps.writeMeta ?? writeMeta
    try {
      await metaWriter(
        root,
        emptyMeta({
          id: folder.id,
          startedAt,
          captureMode: started.captureMode,
          note: started.note,
          title: input?.title ?? null,
          calendar: input?.calendar ?? null
        })
      )
    } catch (error) {
      const exited = this.consumePendingExit(folder.id)
      if (exited) {
        this.beginSalvage(candidate, exited)
      } else {
        await capture.stop().catch(() => undefined)
      }
      throw error
    }

    const exited = this.consumePendingExit(folder.id)
    if (exited) {
      this.beginSalvage(candidate, exited)
      throw new Error(`Recording stopped unexpectedly: ${exited.reason}`)
    }

    this.capture = capture
    this.session = candidate
    this.startingId = null
    this.armSilence()
    this.emit()
    return {
      outPath: folder.audioPath,
      captureMode: started.captureMode,
      note: started.note
    }
  }

  private consumePendingExit(sessionId: string): CaptureExitEvent | null {
    if (this.pendingUnexpectedExit?.sessionId !== sessionId) return null
    const event = this.pendingUnexpectedExit.event
    this.pendingUnexpectedExit = null
    return event
  }

  private async finalizeStop(
    session: ActiveSession,
    capture: AudioCapture
  ): Promise<RecordingStopResult> {
    const root = this.deps.recordingsDir()
    const stopped = await capture.stop()
    const endedAt = new Date(this.now()).toISOString()
    const prior = await readMeta(root, session.id)
    const base =
      prior ??
      emptyMeta({
        id: session.id,
        startedAt: new Date(session.startedAtMs).toISOString(),
        captureMode: session.captureMode,
        note: session.note
      })
    const layout = recordingLayout(root, session.id)
    const finished = {
      ...base,
      endedAt,
      durationMs: stopped.durationMs,
      captureMode: session.captureMode,
      note: session.note
    }
    const encode = this.deps.encodeMp3 ?? encodeWavToLibraryMp3
    try {
      await encode(stopped.outPath, layout.audioPath)
    } catch (error) {
      await writeMeta(root, {
        ...finished,
        paths: { ...base.paths, audio: CAPTURE_AUDIO_FILE }
      })
      throw error
    }
    const mp3 = await stat(layout.audioPath)
    await writeMeta(root, {
      ...finished,
      paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
    })
    return {
      outPath: layout.audioPath,
      id: session.id,
      durationMs: stopped.durationMs,
      bytes: mp3.size,
      captureMode: session.captureMode
    }
  }

  private handleUnexpectedExit(sessionId: string, event: CaptureExitEvent): void {
    if (this.startingId === sessionId) {
      this.pendingUnexpectedExit = { sessionId, event }
      return
    }
    if (!this.session || this.session.id !== sessionId || this.stopPromise) return
    this.clearSilence()
    const session = this.session
    this.session = null
    this.capture = null
    this.beginSalvage(session, event)
  }

  private beginSalvage(session: ActiveSession, event: CaptureExitEvent): void {
    this.finalizingId = session.id
    const message = `Recording stopped unexpectedly: ${event.reason}`
    this.lastError = message
    const job = this.salvageUnexpectedExit(session, event, message).finally(() => {
      this.salvagePromise = null
      this.finalizingId = null
      this.emit()
    })
    this.salvagePromise = job
    this.emit()
  }

  private async salvageUnexpectedExit(
    session: ActiveSession,
    event: CaptureExitEvent,
    message: string
  ): Promise<void> {
    const root = this.deps.recordingsDir()
    const layout = recordingLayout(root, session.id)
    const exitedAtMs = Number.isFinite(event.exitedAtMs) ? event.exitedAtMs : this.now()
    const endedAt = new Date(exitedAtMs).toISOString()
    const wavInfo = await stat(session.outPath).catch(() => null)
    const salvaged = Boolean(wavInfo?.isFile() && wavInfo.size >= 44)
    const actualDurationMs = salvaged ? await wavFileDurationMs(session.outPath) : 0
    const prior = await readMeta(root, session.id)
    const base =
      prior ??
      emptyMeta({
        id: session.id,
        startedAt: new Date(session.startedAtMs).toISOString(),
        captureMode: session.captureMode,
        note: session.note
      })
    const note = session.note ? `${session.note} ${message}` : message
    const finished = {
      ...base,
      endedAt,
      durationMs: actualDurationMs,
      captureMode: session.captureMode,
      note
    }
    if (salvaged) {
      const encode = this.deps.encodeMp3 ?? encodeWavToLibraryMp3
      try {
        await encode(session.outPath, layout.audioPath)
        await writeMeta(root, {
          ...finished,
          paths: { ...base.paths, audio: LIBRARY_AUDIO_FILE }
        })
      } catch {
        await writeMeta(root, {
          ...finished,
          paths: { ...base.paths, audio: CAPTURE_AUDIO_FILE }
        })
      }
    } else {
      await writeMeta(root, {
        ...finished,
        paths: { ...base.paths, audio: CAPTURE_AUDIO_FILE }
      })
    }
    this.onUnexpectedStop?.({ id: session.id, message, salvaged })
  }

  private emit(): void {
    this.onChange?.(this.status())
  }

  private armSilence(): void {
    this.clearSilence()
    const session = this.session
    if (!session) return
    const policy = this.deps.readSilencePolicy()
    if (!policy.enabled) return
    this.silence = createSilenceWatch({
      outPath: session.outPath,
      startedAtMs: session.startedAtMs,
      thresholdSeconds: policy.seconds,
      onTrip: () => {
        this.tripSilence()
      }
    })
  }

  private tripSilence(): void {
    const request = this.silenceStop
    if (request) {
      request()
      return
    }
    void this.stop().catch(() => undefined)
  }

  private clearSilence(): void {
    this.silence?.clear()
    this.silence = null
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}
