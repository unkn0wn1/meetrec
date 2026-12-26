import { mkdir } from 'node:fs/promises'
import type {
  AudioCapture,
  CaptureExitEvent,
  CaptureLevelsEvent,
  CaptureSilenceEvent,
  CaptureSupport
} from '../../capture'
import { buildRecordingFolder } from '../../capture/paths'
import type {
  CaptureDeviceSelection,
  RecordingLevels,
  RecordingPhase,
  RecordingStartResult,
  RecordingStatus,
  RecordingStopResult
} from '../../shared/ipc-contract'
import {
  cleanupSessionArtifacts,
  finalizeStoppedRecording,
  persistStartedSession,
  salvageStoppedRecording,
  type FinalizeSegmentsFn
} from './finalize-recording'
import { recordingLayout } from './layout'
import type { RecordingCalendarLink, RecordingMeta } from './meta'
import {
  createLevelsThrottle,
  statusFromSession,
  withCaptureSupport,
  type ActiveSession
} from './session'
import {
  SESSION_HEARTBEAT_INTERVAL_MS,
  startSessionHeartbeat,
  type SessionHeartbeat,
  type SessionJournal
} from './session-journal'
import { createEventSilenceWatch, type SilenceEventWatch } from './silence-watch'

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
  readCaptureDevices?: () => CaptureDeviceSelection
  beforeStart?: () => Promise<void>
  levelsThrottleMs?: number
  encodeMp3?: (wavPath: string, mp3Path: string) => Promise<void>
  finalizeSegments?: FinalizeSegmentsFn
  probeDurationMs?: (mp3Path: string) => Promise<number | null>
  writeMeta?: (recordingsDir: string, meta: RecordingMeta) => Promise<void>
  heartbeatIntervalMs?: number
  now?: () => number
}

interface RunningRecording {
  session: ActiveSession
  capture: AudioCapture
  journal: SessionJournal
  heartbeat: SessionHeartbeat
  silence: SilenceEventWatch | null
}

type StartFolder = ReturnType<typeof buildRecordingFolder>

export class RecordingController {
  private active: RunningRecording | null = null
  private startingId: string | null = null
  private startPromise: Promise<RecordingStartResult> | null = null
  private pendingUnexpectedExit: { sessionId: string; event: CaptureExitEvent } | null = null
  private stopPromise: Promise<RecordingStopResult> | null = null
  private stopPhase: Extract<RecordingPhase, 'stopping' | 'finalizing'> | null = null
  private salvagePromise: Promise<void> | null = null
  private finalizingId: string | null = null
  private lastError: string | null = null
  private onChange: ((status: RecordingStatus) => void) | null = null
  private onLevels: ((levels: RecordingLevels) => void) | null = null
  private onUnexpectedStop: ((event: UnexpectedStopEvent) => void) | null = null
  private silenceStop: (() => void) | null = null
  private readonly levels: { emit(levels: RecordingLevels): void; reset(): void }

  constructor(private readonly deps: RecordingControllerDeps) {
    this.levels = createLevelsThrottle(
      () => this.onLevels,
      () => this.now(),
      deps.levelsThrottleMs ?? 100
    )
  }

  setOnChange(listener: (status: RecordingStatus) => void): void {
    this.onChange = listener
  }

  setOnLevels(listener: (levels: RecordingLevels) => void): void {
    this.onLevels = listener
  }

  setOnUnexpectedStop(listener: (event: UnexpectedStopEvent) => void): void {
    this.onUnexpectedStop = listener
  }

  /** Silence auto-stop uses the manual stop path, including the upload hook. */
  setSilenceStop(request: () => void): void {
    this.silenceStop = request
  }

  status(): RecordingStatus {
    const phase: RecordingPhase =
      this.stopPhase ?? (this.salvagePromise ? 'finalizing' : this.active ? 'recording' : 'idle')
    return withCaptureSupport(
      statusFromSession(this.active?.session ?? null, { phase, error: this.lastError }),
      this.deps.captureSupport()
    )
  }

  /** Returns the active, starting, or finalizing recording id so migration never touches it. */
  recordingId(): string | null {
    return this.active?.session.id ?? this.finalizingId ?? this.startingId
  }

  isActive(): boolean {
    return Boolean(this.active || this.stopPromise || this.salvagePromise || this.startingId)
  }

  start(input?: {
    title?: string | null
    calendar?: RecordingCalendarLink | null
  }): Promise<RecordingStartResult> {
    if (this.stopPromise || this.salvagePromise) {
      return Promise.reject(new Error('Still finalizing the previous recording.'))
    }
    if (this.active || this.startingId) {
      return Promise.reject(new Error('Already recording.'))
    }
    this.lastError = null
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
    if (this.stopPromise) return this.stopPromise
    const running = this.active
    if (!running) return Promise.reject(new Error('Not recording.'))
    this.active = null
    running.silence?.clear()
    this.levels.reset()
    this.finalizingId = running.session.id
    this.stopPhase = 'stopping'
    this.lastError = null
    const job = this.finalizeStop(running).finally(() => {
      this.stopPromise = null
      this.stopPhase = null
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
    if (this.startPromise) await this.startPromise.catch(() => undefined)
  }

  private async performStart(
    root: string,
    folder: StartFolder,
    startedAt: string,
    capture: AudioCapture,
    input?: { title?: string | null; calendar?: RecordingCalendarLink | null }
  ): Promise<RecordingStartResult> {
    await this.deps.beforeStart?.()
    await mkdir(folder.segmentsDir, { recursive: true })
    const startedAtMs = Date.parse(startedAt)
    const silence = this.createSilenceWatch(folder.id, startedAtMs)
    const devices = this.deps.readCaptureDevices?.() ?? { micId: null, renderId: null }
    let useLevelSilence = false

    let started
    try {
      started = await capture.start({
        outPath: folder.segmentPatternPath,
        micId: devices.micId,
        renderId: devices.renderId,
        onSilenceEvent: (event: CaptureSilenceEvent) => {
          if (!useLevelSilence) silence?.onEvent(event)
        },
        onLevels: (levels: CaptureLevelsEvent) => {
          if (useLevelSilence) silence?.onLevels(levels)
          this.levels.emit(levels)
        },
        onUnexpectedExit: (event) => this.handleUnexpectedExit(folder.id, event)
      })
    } catch (error) {
      silence?.clear()
      throw error
    }
    useLevelSilence = started.silenceSource === 'levels'

    const audioChannels =
      started.audioChannels ?? (started.captureMode === 'mic-only' ? 'mic-only' : 'mix')
    const layout = recordingLayout(root, folder.id)
    const session: ActiveSession = {
      id: folder.id,
      outPath: layout.audioPath,
      startedAtMs,
      captureMode: started.captureMode,
      audioChannels,
      note: started.note
    }

    let journal: SessionJournal
    try {
      journal = await persistStartedSession({
        recordingsDir: root,
        id: folder.id,
        startedAt,
        segmentsDir: folder.segmentsDir,
        captureMode: started.captureMode,
        audioChannels,
        note: started.note,
        pid: started.pid ?? null,
        title: input?.title ?? null,
        calendar: input?.calendar ?? null,
        writeMeta: this.deps.writeMeta
      })
    } catch (error) {
      silence?.clear()
      const exited = this.consumePendingExit(folder.id)
      if (exited) this.beginSalvage(session, exited, null)
      else {
        await capture.stop().catch(() => undefined)
        await cleanupSessionArtifacts(layout.dir, layout.segmentsDir)
      }
      throw error
    }

    const exited = this.consumePendingExit(folder.id)
    if (exited) {
      silence?.clear()
      this.beginSalvage(session, exited, null)
      throw new Error(`Recording stopped unexpectedly: ${exited.reason}`)
    }

    const heartbeat = startSessionHeartbeat({
      recordingDir: layout.dir,
      journal,
      intervalMs: this.deps.heartbeatIntervalMs ?? SESSION_HEARTBEAT_INTERVAL_MS,
      now: () => this.now()
    })
    this.active = { session, capture, journal, heartbeat, silence }
    this.startingId = null
    this.emit()
    return {
      recordingId: folder.id,
      outPath: layout.audioPath,
      captureMode: started.captureMode,
      audioChannels,
      note: started.note
    }
  }

  private consumePendingExit(sessionId: string): CaptureExitEvent | null {
    if (this.pendingUnexpectedExit?.sessionId !== sessionId) return null
    const event = this.pendingUnexpectedExit.event
    this.pendingUnexpectedExit = null
    return event
  }

  private async finalizeStop(running: RunningRecording): Promise<RecordingStopResult> {
    const root = this.deps.recordingsDir()
    await running.heartbeat.stop()
    const stopped = await running.capture.stop()
    this.stopPhase = 'finalizing'
    this.emit()
    return finalizeStoppedRecording({
      session: running.session,
      stopped,
      endedAt: new Date(this.now()).toISOString(),
      journal: running.journal,
      deps: this.finalizeDeps(root)
    })
  }

  private handleUnexpectedExit(sessionId: string, event: CaptureExitEvent): void {
    if (this.startingId === sessionId) {
      this.pendingUnexpectedExit = { sessionId, event }
      return
    }
    if (!this.active || this.active.session.id !== sessionId || this.stopPromise) return
    const running = this.active
    this.active = null
    running.silence?.clear()
    this.levels.reset()
    this.beginSalvage(running.session, event, running.heartbeat)
  }

  private beginSalvage(
    session: ActiveSession,
    event: CaptureExitEvent,
    heartbeat: SessionHeartbeat | null
  ): void {
    this.finalizingId = session.id
    const message = `Recording stopped unexpectedly: ${event.reason}`
    this.lastError = message
    const job = this.salvageUnexpectedExit(session, event, message, heartbeat).finally(() => {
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
    message: string,
    heartbeat: SessionHeartbeat | null
  ): Promise<void> {
    await heartbeat?.stop()
    const root = this.deps.recordingsDir()
    const exitedAtMs = Number.isFinite(event.exitedAtMs) ? event.exitedAtMs : this.now()
    const { salvaged } = await salvageStoppedRecording({
      session,
      endedAt: new Date(exitedAtMs).toISOString(),
      message,
      deps: this.finalizeDeps(root)
    })
    this.onUnexpectedStop?.({ id: session.id, message, salvaged })
  }

  private finalizeDeps(recordingsDir: string) {
    const { encodeMp3, finalizeSegments, probeDurationMs, writeMeta } = this.deps
    return { recordingsDir, encodeMp3, finalizeSegments, probeDurationMs, writeMeta }
  }

  private createSilenceWatch(sessionId: string, startedAtMs: number): SilenceEventWatch | null {
    const policy = this.deps.readSilencePolicy()
    if (!policy.enabled) return null
    return createEventSilenceWatch({
      startedAtMs,
      thresholdSeconds: policy.seconds,
      now: () => this.now(),
      onTrip: () => {
        if (this.active?.session.id !== sessionId) return
        const request = this.silenceStop
        if (request) request()
        else void this.stop().catch(() => undefined)
      }
    })
  }

  private emit(): void {
    this.onChange?.(this.status())
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}
