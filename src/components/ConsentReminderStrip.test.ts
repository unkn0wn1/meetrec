// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeetrecApi, RecordingStatus } from '../../electron/shared/ipc-contract'
import AppShell from './AppShell.vue'
import ConsentReminderStrip from './ConsentReminderStrip.vue'
import { CONSENT_REMINDER_DURATION_MS, useConsentReminder } from '@/composables/useConsentReminder'
import { useRecordingSessionStore } from '@/stores/recordingSession'
import { useSettingsStore } from '@/stores/settings'

describe('ConsentReminderStrip & useConsentReminder', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows exact copy with blue-grey tint, no checkbox, dismisses on Got it or after 20s', async () => {
    const isRecording = ref(false)
    const enabled = ref(true)

    const Host = defineComponent({
      components: { ConsentReminderStrip },
      setup() {
        const reminder = useConsentReminder({
          isRecording: () => isRecording.value,
          enabled: () => enabled.value
        })
        return { reminder }
      },
      template:
        '<ConsentReminderStrip :visible="reminder.visible.value" @dismiss="reminder.dismiss()" />'
    })

    const wrapper = mount(Host)
    expect(wrapper.text()).toBe('')

    isRecording.value = true
    await nextTick()

    expect(wrapper.text()).toContain('Recording. Let everyone know, and stop if anyone objects.')
    expect(wrapper.text()).toContain('Got it')
    expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false)
    expect(wrapper.html()).not.toContain('amber')

    // Auto-dismiss after 20 seconds
    vi.advanceTimersByTime(CONSENT_REMINDER_DURATION_MS)
    await nextTick()
    expect(wrapper.text()).toBe('')

    // Restarting recording shows it again, and clicking Got it dismisses immediately
    isRecording.value = false
    await nextTick()
    isRecording.value = true
    await nextTick()
    expect(wrapper.text()).toContain('Recording. Let everyone know, and stop if anyone objects.')

    await wrapper.find('button').trigger('click')
    expect(wrapper.text()).toBe('')

    // Disabled in Settings prevents display
    isRecording.value = false
    enabled.value = false
    await nextTick()
    isRecording.value = true
    await nextTick()
    expect(wrapper.text()).toBe('')

    wrapper.unmount()
  })
})

describe('AppShell global consent reminder tracked per recordingId', () => {
  const originalMeetrec = (window as { meetrec?: MeetrecApi }).meetrec

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalMeetrec === undefined) {
      delete (window as { meetrec?: MeetrecApi }).meetrec
    } else {
      ;(window as { meetrec?: MeetrecApi }).meetrec = originalMeetrec
    }
  })

  function installRecordingMeetrec() {
    let onChangedListener: ((status: RecordingStatus) => void) | null = null
    ;(window as { meetrec?: MeetrecApi }).meetrec = {
      recording: {
        status: vi.fn(async () => ({
          phase: 'idle',
          outPath: null,
          startedAt: null,
          captureMode: null,
          note: null,
          error: null,
          captureSupported: true,
          unsupportedReason: null
        })),
        onChanged: vi.fn((listener: (status: RecordingStatus) => void) => {
          onChangedListener = listener
          return () => undefined
        }),
        onLevels: vi.fn(() => () => undefined),
        onRecovered: vi.fn(() => () => undefined)
      },
      calendar: {
        status: vi.fn(async () => ({
          google: { connected: false, uploadEnabled: false, uploadScopeGranted: false },
          microsoft: { connected: false, uploadEnabled: false, uploadScopeGranted: false },
          overtime: null,
          prompt: null
        })),
        onChanged: vi.fn(() => () => undefined)
      },
      updater: {
        get: vi.fn(async () => ({
          phase: 'idle',
          currentVersion: '0.2.0',
          availableVersion: null,
          message: '',
          transferred: null,
          total: null,
          deferred: false
        })),
        onChanged: vi.fn(() => () => undefined)
      },
      search: {
        get: vi.fn(async () => ({
          prefs: {
            enabled: false,
            indexAfterTranscript: true,
            indexAfterSummary: true,
            idleCatchUp: false
          },
          phase: 'off',
          modelsReady: false,
          download: null,
          index: { running: false, currentId: null },
          error: null,
          records: {},
          runtime: { nodeOk: false, qmdOnPath: false, installed: false, needsDownload: true }
        })),
        onChanged: vi.fn(() => () => undefined)
      }
    } as unknown as MeetrecApi
    return {
      emitStatus(status: RecordingStatus) {
        onChangedListener?.(status)
      }
    }
  }

  const shellStubs = {
    BrandMark: true,
    ModeNav: true,
    RecordingAlertBanner: true,
    UpdateBanner: true,
    MeetingSearchDialog: true
  }

  it('shows the consent strip on Library when recording starts externally and stays dismissed across navigation for the same recordingId', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const { emitStatus } = installRecordingMeetrec()

    const settings = useSettingsStore()
    settings.showConsentReminder = true
    const session = useRecordingSessionStore()

    // (a) Mount AppShell representing Library view while idle
    const libraryWrapper = mount(AppShell, {
      props: { title: 'Library' },
      global: { plugins: [pinia], stubs: shellStubs }
    })
    expect(libraryWrapper.text()).not.toContain('Recording. Let everyone know')

    // Recording starts from Tray / Calendar / Auto-record while user is on Library
    emitStatus({
      phase: 'recording',
      recordingId: 'rec-100',
      outPath: '/tmp/rec-100/audio.mp3',
      startedAt: '2026-12-26T14:00:00.000Z',
      captureMode: 'mix',
      note: null,
      error: null,
      captureSupported: true,
      unsupportedReason: null
    })
    await nextTick()

    expect(libraryWrapper.text()).toContain(
      'Recording. Let everyone know, and stop if anyone objects.'
    )

    // (b) Dismiss on Library -> stays dismissed when navigating to Settings and back to Library/Record
    await libraryWrapper.find('button').trigger('click')
    await nextTick()
    expect(libraryWrapper.text()).not.toContain('Recording. Let everyone know')
    expect(session.dismissedConsentRecordingId).toBe('rec-100')

    libraryWrapper.unmount()

    const settingsWrapper = mount(AppShell, {
      props: { title: 'Settings' },
      global: { plugins: [pinia], stubs: shellStubs }
    })
    await nextTick()
    expect(settingsWrapper.text()).not.toContain('Recording. Let everyone know')
    settingsWrapper.unmount()

    const backToLibrary = mount(AppShell, {
      props: { title: 'Library' },
      global: { plugins: [pinia], stubs: shellStubs }
    })
    await nextTick()
    expect(backToLibrary.text()).not.toContain('Recording. Let everyone know')

    // Stopping and starting a new recording resets cleanly and shows the strip again
    emitStatus({
      phase: 'idle',
      recordingId: null,
      outPath: null,
      startedAt: null,
      captureMode: null,
      note: null,
      error: null,
      captureSupported: true,
      unsupportedReason: null
    })
    await nextTick()
    expect(session.dismissedConsentRecordingId).toBeNull()

    emitStatus({
      phase: 'recording',
      recordingId: 'rec-101',
      outPath: '/tmp/rec-101/audio.mp3',
      startedAt: '2026-12-26T14:10:00.000Z',
      captureMode: 'mix',
      note: null,
      error: null,
      captureSupported: true,
      unsupportedReason: null
    })
    await nextTick()
    expect(backToLibrary.text()).toContain(
      'Recording. Let everyone know, and stop if anyone objects.'
    )

    backToLibrary.unmount()
  })
})
