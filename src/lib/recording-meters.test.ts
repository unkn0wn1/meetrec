import { describe, expect, it } from 'vitest'
import {
  MEETING_SILENCE_WARNING_MS,
  MIC_SILENCE_WARNING_MS,
  advanceSilenceWarnings,
  formatDefaultDeviceOption,
  initialSilenceWarningState,
  rmsToMeterPercent
} from './recording-meters'

describe('advanceSilenceWarnings', () => {
  it('triggers mic warning at 15s and clears immediately on signal', () => {
    let state = initialSilenceWarningState()
    const t0 = 1_000

    state = advanceSilenceWarnings(state, {
      nowMs: t0,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.001,
      sysRms: 0.2
    })
    expect(state.micWarning).toBe(false)
    expect(state.meetingWarning).toBe(false)

    state = advanceSilenceWarnings(state, {
      nowMs: t0 + MIC_SILENCE_WARNING_MS - 1,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.001,
      sysRms: 0.2
    })
    expect(state.micWarning).toBe(false)

    state = advanceSilenceWarnings(state, {
      nowMs: t0 + MIC_SILENCE_WARNING_MS,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.001,
      sysRms: 0.2
    })
    expect(state.micWarning).toBe(true)
    expect(state.meetingWarning).toBe(false)

    // Clears immediately on mic signal
    state = advanceSilenceWarnings(state, {
      nowMs: t0 + MIC_SILENCE_WARNING_MS + 100,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.05,
      sysRms: 0.2
    })
    expect(state.micWarning).toBe(false)
    expect(state.micSilentSinceMs).toBeNull()
  })

  it('triggers meeting warning at 60s in mix/dual-track mode and clears immediately on signal', () => {
    let state = initialSilenceWarningState()
    const t0 = 5_000

    state = advanceSilenceWarnings(state, {
      nowMs: t0,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.1,
      sysRms: 0
    })
    expect(state.meetingWarning).toBe(false)

    state = advanceSilenceWarnings(state, {
      nowMs: t0 + MEETING_SILENCE_WARNING_MS - 1,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.1,
      sysRms: 0
    })
    expect(state.meetingWarning).toBe(false)

    state = advanceSilenceWarnings(state, {
      nowMs: t0 + MEETING_SILENCE_WARNING_MS,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.1,
      sysRms: 0
    })
    expect(state.micWarning).toBe(false)
    expect(state.meetingWarning).toBe(true)

    // Clears immediately on system signal
    state = advanceSilenceWarnings(state, {
      nowMs: t0 + MEETING_SILENCE_WARNING_MS + 50,
      isRecording: true,
      hasMeetingTrack: true,
      micRms: 0.1,
      sysRms: 0.08
    })
    expect(state.meetingWarning).toBe(false)
    expect(state.meetingSilentSinceMs).toBeNull()
  })

  it('never triggers meeting warning in mic-only mode and resets everything when idle', () => {
    let state = initialSilenceWarningState()
    state = advanceSilenceWarnings(state, {
      nowMs: 1_000,
      isRecording: true,
      hasMeetingTrack: false,
      micRms: 0,
      sysRms: 0
    })
    state = advanceSilenceWarnings(state, {
      nowMs: 1_000 + MEETING_SILENCE_WARNING_MS + 5_000,
      isRecording: true,
      hasMeetingTrack: false,
      micRms: 0,
      sysRms: 0
    })
    expect(state.micWarning).toBe(true)
    expect(state.meetingWarning).toBe(false)

    state = advanceSilenceWarnings(state, {
      nowMs: 100_000,
      isRecording: false,
      hasMeetingTrack: true,
      micRms: 0,
      sysRms: 0
    })
    expect(state).toEqual(initialSilenceWarningState())
  })
})

describe('rmsToMeterPercent & formatDefaultDeviceOption', () => {
  it('maps silence to 0 and loud speech toward 100', () => {
    expect(rmsToMeterPercent(0)).toBe(0)
    expect(rmsToMeterPercent(0.0005)).toBe(0)
    expect(rmsToMeterPercent(0.1)).toBeGreaterThan(50)
    expect(rmsToMeterPercent(0.1)).toBeLessThan(85)
    expect(rmsToMeterPercent(0.9)).toBe(100)
  })

  it('formats platform default option labels with the real default device name', () => {
    expect(
      formatDefaultDeviceOption('win32', [
        { id: 'a', name: 'Webcam Mic', isDefault: false },
        { id: 'b', name: 'Headset Mic (Jabra)', isDefault: true }
      ])
    ).toBe('Same as Windows (Headset Mic (Jabra))')

    expect(
      formatDefaultDeviceOption('linux', [{ id: 's1', name: 'Built-in Audio', isDefault: true }])
    ).toBe('Same as Linux (Built-in Audio)')

    expect(formatDefaultDeviceOption('win32', [])).toBe('Same as Windows')
  })
})
