import type { CaptureDeviceInfo, CaptureDeviceList } from './types'

export interface PulseSource {
  name: string
  description: string
}

export interface PulseDevices {
  defaultSource: string | null
  defaultSink: string | null
  sources: PulseSource[]
}

const DEFAULT_SOURCE = /^\*\s+(\S+)/
const DEFAULT_SINK_LINE = /^Default Sink:\s+(\S+)/
const DEFAULT_SOURCE_LINE = /^Default Source:\s+(\S+)/
const SOURCE_LINE = /^\s*(\S+)\s+\[(.+)\]/

/**
 * Parse `ffmpeg -sources pulse` text.
 * ffmpeg marks the Pulse default source with a leading asterisk.
 */
export function parseFfmpegPulseSources(text: string): {
  defaultSource: string | null
  sources: PulseSource[]
} {
  const sources: PulseSource[] = []
  let defaultSource: string | null = null
  let inPulse = false

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.includes('Auto-detected sources for pulse')) {
      inPulse = true
      continue
    }
    if (!inPulse) continue
    if (line.startsWith('Auto-detected sources for ')) break
    if (!line.trim()) continue

    const marked = line.match(DEFAULT_SOURCE)
    const plain = line.trim().match(SOURCE_LINE)
    const match = marked ?? plain
    if (!match) continue

    const name = match[1]
    const bracketMatch = line.match(/\[(.+)\]/)
    const description = bracketMatch?.[1]?.replace(/\s+\([^)]*\)\s*$/, '').trim() || name
    sources.push({ name, description })
    if (line.trimStart().startsWith('*')) {
      defaultSource = name
    }
  }

  return { defaultSource, sources }
}

/**
 * Parse `pactl list short sources` output (`<index>\t<name>\t<driver>\t<spec>\t<state>`).
 */
export function parsePactlShortSources(text: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    const name = parts[1]?.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

/** Merge `ffmpeg -sources pulse` with `pactl list short sources` so no real source is missed. */
export function mergePulseSources(
  ffmpegSources: PulseSource[],
  pactlSourceNames: string[]
): PulseSource[] {
  const merged = [...ffmpegSources]
  const seen = new Set(ffmpegSources.map((s) => s.name))
  for (const name of pactlSourceNames) {
    if (seen.has(name)) continue
    seen.add(name)
    merged.push({ name, description: name })
  }
  return merged
}

export function parseDefaultSink(pactlInfo: string): string | null {
  for (const line of pactlInfo.split(/\r?\n/)) {
    const match = line.match(DEFAULT_SINK_LINE)
    if (match) return match[1]
  }
  const trimmed = pactlInfo.trim()
  if (trimmed && !trimmed.includes('\n') && !trimmed.includes(' ')) return trimmed
  return null
}

export function parseDefaultSource(pactlInfo: string): string | null {
  for (const line of pactlInfo.split(/\r?\n/)) {
    const match = line.match(DEFAULT_SOURCE_LINE)
    if (match) return match[1]
  }
  const trimmed = pactlInfo.trim()
  if (trimmed && !trimmed.includes('\n') && !trimmed.includes(' ')) return trimmed
  return null
}

export function monitorNameForSink(sink: string): string {
  return sink.endsWith('.monitor') ? sink : `${sink}.monitor`
}

export function findSource(devices: PulseDevices, name: string | null): PulseSource | null {
  if (!name) return null
  return devices.sources.find((source) => source.name === name) ?? null
}

/**
 * Resolve verified default mic and sink monitor.
 * Returns `monitor: null` if the monitor does not exist in the listed Pulse sources.
 */
export function resolveMixInputs(devices: PulseDevices): {
  mic: string | null
  monitor: string | null
} {
  const mic = devices.defaultSource
  const sink = devices.defaultSink
  if (!sink) return { mic, monitor: null }
  const monitor = monitorNameForSink(sink)
  const known = devices.sources.some((source) => source.name === monitor)
  return { mic, monitor: known ? monitor : null }
}

/** Convert discovered Pulse sources into renderer-friendly capture/render device lists. */
export function toLinuxDeviceList(devices: PulseDevices): CaptureDeviceList {
  const defaultMonitor = devices.defaultSink ? monitorNameForSink(devices.defaultSink) : null
  const capture: CaptureDeviceInfo[] = []
  const render: CaptureDeviceInfo[] = []

  for (const source of devices.sources) {
    if (source.name.endsWith('.monitor')) {
      render.push({
        id: source.name,
        name: cleanMonitorLabel(source.description),
        isDefault: source.name === defaultMonitor
      })
    } else {
      capture.push({
        id: source.name,
        name: source.description,
        isDefault: source.name === devices.defaultSource
      })
    }
  }

  return {
    platform: 'linux',
    capture,
    render
  }
}

function cleanMonitorLabel(description: string): string {
  const stripped = description.replace(/^Monitor of\s+/i, '').trim()
  return stripped || description
}
