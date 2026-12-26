import type { CaptureDeviceInfo } from './types'

export type SidecarCaptureMode = 'dual-track' | 'mic-only'
export type SidecarDeviceRole = 'mic' | 'render'

export interface SidecarDeviceList {
  capture: CaptureDeviceInfo[]
  render: CaptureDeviceInfo[]
}

export type SidecarTelemetryEvent =
  | {
      type: 'started'
      mode: SidecarCaptureMode
      sampleRate: number
      channels: number
      micName: string
      renderName: string | null
    }
  | {
      type: 'levels'
      micRms: number
      sysRms: number
      micPeak: number
      sysPeak: number
      writtenSec: number
    }
  | {
      type: 'device_changed'
      role: SidecarDeviceRole
      name: string
    }
  | {
      type: 'warning'
      message: string
    }
  | {
      type: 'error'
      message: string
    }
  | {
      type: 'stopped'
      writtenSec: number
    }

const MAX_DIAGNOSTIC_LINES = 40

export function buildSidecarArgs(options: {
  runMode: 'list-devices' | 'pcm-stdout' | 'probe-only'
  captureMode?: SidecarCaptureMode
  micId?: string | null
  renderId?: string | null
  sampleRate?: number
}): string[] {
  if (options.runMode === 'list-devices') {
    return ['--list-devices']
  }
  const args: string[] = [
    options.runMode === 'probe-only' ? '--probe-only' : '--pcm-stdout',
    options.captureMode === 'mic-only' ? '--mic-only' : '--dual-track'
  ]
  const micId = options.micId?.trim()
  if (micId) {
    args.push('--mic-id', micId)
  }
  const renderId = options.renderId?.trim()
  if (renderId && options.captureMode !== 'mic-only') {
    args.push('--render-id', renderId)
  }
  if (
    typeof options.sampleRate === 'number' &&
    Number.isFinite(options.sampleRate) &&
    options.sampleRate > 0
  ) {
    args.push('--sample-rate', String(Math.round(options.sampleRate)))
  }
  return args
}

export function parseSidecarTelemetryLine(line: string): SidecarTelemetryEvent | null {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>

  switch (record.type) {
    case 'started': {
      const mode = record.mode
      if (mode !== 'dual-track' && mode !== 'mic-only') return null
      if (!isFiniteNumber(record.sampleRate) || !isFiniteNumber(record.channels)) return null
      if (typeof record.micName !== 'string') return null
      const renderName = typeof record.renderName === 'string' ? record.renderName : null
      return {
        type: 'started',
        mode,
        sampleRate: record.sampleRate,
        channels: record.channels,
        micName: record.micName,
        renderName
      }
    }
    case 'levels': {
      if (
        !isFiniteNumber(record.micRms) ||
        !isFiniteNumber(record.sysRms) ||
        !isFiniteNumber(record.micPeak) ||
        !isFiniteNumber(record.sysPeak) ||
        !isFiniteNumber(record.writtenSec)
      ) {
        return null
      }
      return {
        type: 'levels',
        micRms: clamp01(record.micRms),
        sysRms: clamp01(record.sysRms),
        micPeak: clamp01(record.micPeak),
        sysPeak: clamp01(record.sysPeak),
        writtenSec: Math.max(0, record.writtenSec)
      }
    }
    case 'device_changed': {
      if (record.role !== 'mic' && record.role !== 'render') return null
      if (typeof record.name !== 'string') return null
      return {
        type: 'device_changed',
        role: record.role,
        name: record.name
      }
    }
    case 'warning': {
      if (typeof record.message !== 'string') return null
      return { type: 'warning', message: record.message }
    }
    case 'error': {
      if (typeof record.message !== 'string') return null
      return { type: 'error', message: record.message }
    }
    case 'stopped': {
      if (!isFiniteNumber(record.writtenSec)) return null
      return { type: 'stopped', writtenSec: Math.max(0, record.writtenSec) }
    }
    default:
      return null
  }
}

export function parseSidecarDeviceList(raw: string): SidecarDeviceList {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    throw new Error('Could not parse Windows audio device list.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Windows audio device list had an unexpected format.')
  }
  const record = parsed as Record<string, unknown>
  if (!Array.isArray(record.capture) || !Array.isArray(record.render)) {
    throw new Error('Windows audio device list is missing capture or render arrays.')
  }
  return {
    capture: record.capture.flatMap(parseDeviceInfo),
    render: record.render.flatMap(parseDeviceInfo)
  }
}

export interface SidecarStderrParser {
  push(chunk: Buffer | string): void
  flush(): void
  readErrorTail(): string
}

export function createSidecarStderrParser(
  onEvent: (event: SidecarTelemetryEvent) => void
): SidecarStderrParser {
  const diagnosticLines: string[] = []
  let lastError: string | null = null
  let remainder = ''

  const pushDiagnostic = (line: string): void => {
    diagnosticLines.push(line)
    if (diagnosticLines.length > MAX_DIAGNOSTIC_LINES) {
      diagnosticLines.shift()
    }
  }

  const processLine = (raw: string): void => {
    const trimmed = raw.trim()
    if (!trimmed) return
    const event = parseSidecarTelemetryLine(trimmed)
    if (event) {
      if (event.type === 'error') {
        lastError = event.message
        pushDiagnostic(event.message)
      }
      onEvent(event)
      return
    }
    pushDiagnostic(trimmed)
  }

  return {
    push(chunk: Buffer | string): void {
      const text = remainder + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
      const parts = text.split(/\r?\n/)
      remainder = parts.pop() ?? ''
      for (const part of parts) {
        processLine(part)
      }
    },
    flush(): void {
      if (!remainder) return
      const pending = remainder
      remainder = ''
      processLine(pending)
    },
    readErrorTail(): string {
      if (lastError) return lastError
      const lines = [...diagnosticLines]
      const pending = remainder.trim()
      if (pending) {
        const parsed = parseSidecarTelemetryLine(pending)
        if (parsed?.type === 'error') return parsed.message
        if (!parsed) lines.push(pending)
      }
      return lines.join('\n')
    }
  }
}

function parseDeviceInfo(value: unknown): CaptureDeviceInfo[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id.trim()) return []
  if (typeof record.name !== 'string' || !record.name.trim()) return []
  return [
    {
      id: record.id.trim(),
      name: record.name.trim(),
      isDefault: record.isDefault === true
    }
  ]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function clamp01(value: number): number {
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}
