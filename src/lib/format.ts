import type { RecordingMetaView, TranscriptView } from '../../electron/shared/ipc-contract'

export function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const clock = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  if (hours > 0) return `${hours}:${clock}`
  return clock
}

export function formatTimestampHms(seconds: number): string {
  const totalSeconds = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const secs = totalSeconds % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function resolveSpeakerName(
  speakerId: string,
  fallback: string,
  speakers: RecordingMetaView['speakers']
): string {
  const match = speakers.find((speaker) => speaker.id === speakerId)
  return match?.name.trim() || match?.label || fallback
}

export function formatTranscriptForCopy(
  transcript: TranscriptView,
  speakers: RecordingMetaView['speakers']
): string {
  if (transcript.segments.length === 0) return transcript.text.trim()
  return transcript.segments
    .map((segment) => {
      const ts = formatTimestampHms(segment.start)
      const speaker = resolveSpeakerName(segment.speakerId, segment.speakerLabel, speakers)
      return `[${ts}] ${speaker}: ${segment.text.trim()}`
    })
    .join('\n')
}

export function formatWhen(iso: string): string {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return new Date(parsed).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

export function formatEventWhen(iso: string): string {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return new Date(parsed).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

export function formatSegmentTime(seconds: number): string {
  return formatClock(Math.round(seconds * 1000))
}
