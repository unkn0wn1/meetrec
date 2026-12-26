import { describe, expect, it } from 'vitest'
import { durationMs, formatDuration, formatMinutesSeconds } from './duration'

describe('durationMs', () => {
  it('returns elapsed milliseconds', () => {
    expect(durationMs(1_000, 3_400)).toBe(2400)
  })

  it('never returns a negative duration', () => {
    expect(durationMs(5_000, 1_000)).toBe(0)
  })

  it('returns 0 for non-finite input', () => {
    expect(durationMs(Number.NaN, 10)).toBe(0)
  })
})

describe('formatDuration', () => {
  it('formats elapsed time as HH:MM:SS', () => {
    expect(formatDuration(0)).toBe('00:00:00')
    expect(formatDuration(65_000)).toBe('00:01:05')
    expect(formatDuration((1 * 3600 + 12 * 60 + 45) * 1000)).toBe('01:12:45')
    expect(formatDuration(10 * 3600 * 1000)).toBe('10:00:00')
  })

  it('clamps negative or non-finite values to 00:00:00', () => {
    expect(formatDuration(-5_000)).toBe('00:00:00')
    expect(formatDuration(Number.NaN)).toBe('00:00:00')
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('00:00:00')
  })
})

describe('formatMinutesSeconds', () => {
  it('formats short elapsed job durations as MM:SS', () => {
    expect(formatMinutesSeconds(0)).toBe('00:00')
    expect(formatMinutesSeconds(65_000)).toBe('01:05')
    expect(formatMinutesSeconds(3_600_000)).toBe('60:00')
  })
})
