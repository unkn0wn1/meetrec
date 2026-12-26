import { describe, expect, it, vi } from 'vitest'
import { CALENDAR_OVERTIME_EXTEND_MS } from './constants'
import { extendOvertime, runGraceStop } from './actions'
import { emptyMemory, type CalendarCore } from './deps'
import { emptyPreferences } from './preferences'
import { decideSchedule } from './schedule'
import { emptyRuntimeState } from './state-file'
import { activeOvertime } from './status-view'

describe('calendar overtime handling', () => {
  const NOW = Date.parse('2026-09-23T15:32:00.000Z')

  function createCore(overrides?: { recordingId?: string | null; phase?: 'idle' | 'recording' }) {
    const stop = vi.fn(async () => undefined)
    const onNotify = vi.fn()
    const saveRuntime = vi.fn(async () => undefined)
    const publish = vi.fn(async () => undefined)
    const recordingId = overrides?.recordingId === undefined ? 'rec-1' : overrides.recordingId
    const phase = overrides?.phase ?? (recordingId ? 'recording' : 'idle')
    const memory = emptyMemory(emptyPreferences(), {
      ...emptyRuntimeState(),
      linkedStop: {
        recordingId: 'rec-1',
        stopAt: new Date(NOW).toISOString(),
        occurrenceKey: 'google:evt:2026-09-23T15:00:00.000Z',
        title: 'Design Review',
        overtimeNotifiedAt: null
      }
    })
    const core = {
      deps: {
        now: () => NOW,
        onNotify,
        recording: {
          status: () => ({ phase }),
          recordingId: () => recordingId,
          start: vi.fn(),
          stop
        }
      },
      memory,
      revealMicOnlyNote: false,
      saveRuntime,
      publish
    } as unknown as CalendarCore
    return { core, stop, onNotify, saveRuntime, publish }
  }

  it('does not silently stop an active overtime meeting and emits an overtime notice once', async () => {
    const { core, stop, onNotify } = createCore()

    await runGraceStop(core)

    expect(stop).not.toHaveBeenCalled()
    expect(onNotify).toHaveBeenCalledOnce()
    expect(onNotify.mock.calls[0]?.[0]?.title).toContain('Design Review')
    expect(core.memory.runtime.linkedStop?.overtimeNotifiedAt).toBe(new Date(NOW).toISOString())
    expect(activeOvertime(core, NOW)).toEqual({
      recordingId: 'rec-1',
      occurrenceKey: 'google:evt:2026-09-23T15:00:00.000Z',
      title: 'Design Review',
      endedAt: new Date(NOW).toISOString()
    })

    // Next schedule tick does not re-trigger graceDue while overtime notice is active.
    const nextDecision = decideSchedule({
      now: NOW + 15_000,
      events: [],
      state: core.memory.runtime,
      recording: true,
      snapshotAt: NOW,
      autoRecord: false
    })
    expect(nextDecision.graceDue).toBe(false)
  })

  it('extends overtime by 15 minutes and clears the active overtime banner until the new deadline', async () => {
    const { core, publish } = createCore()
    await runGraceStop(core)
    expect(activeOvertime(core, NOW)).not.toBeNull()

    await extendOvertime(core)

    expect(publish).toHaveBeenCalledOnce()
    expect(core.memory.runtime.linkedStop?.overtimeNotifiedAt).toBeNull()
    expect(core.memory.runtime.linkedStop?.stopAt).toBe(
      new Date(NOW + CALENDAR_OVERTIME_EXTEND_MS).toISOString()
    )
    expect(activeOvertime(core, NOW)).toBeNull()
    expect(activeOvertime(core, NOW + CALENDAR_OVERTIME_EXTEND_MS)).not.toBeNull()
  })

  it('clears stale linkedStop when the recording is no longer running', async () => {
    const { core, stop, onNotify } = createCore({ recordingId: null, phase: 'idle' })

    await runGraceStop(core)

    expect(stop).not.toHaveBeenCalled()
    expect(onNotify).not.toHaveBeenCalled()
    expect(core.memory.runtime.linkedStop).toBeNull()
  })
})
