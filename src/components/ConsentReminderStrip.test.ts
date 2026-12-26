// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { defineComponent, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ConsentReminderStrip from './ConsentReminderStrip.vue'
import { CONSENT_REMINDER_DURATION_MS, useConsentReminder } from '@/composables/useConsentReminder'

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
