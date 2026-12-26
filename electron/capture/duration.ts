export function durationMs(startedAtMs: number, stoppedAtMs: number): number {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(stoppedAtMs)) {
    return 0
  }
  return Math.max(0, Math.round(stoppedAtMs - startedAtMs))
}

/** Format elapsed recording time as `HH:MM:SS` (e.g. `01:12:45`). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '00:00:00'
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':')
}

/** Format short elapsed job durations as `MM:SS` (e.g. `01:30`, `60:00`). */
export function formatMinutesSeconds(ms: number): string {
  if (!Number.isFinite(ms)) return '00:00'
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}
