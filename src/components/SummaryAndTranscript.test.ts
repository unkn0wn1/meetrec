// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeetrecApi, TranscriptView } from '../../electron/shared/ipc-contract'
import SummaryPanel from './SummaryPanel.vue'
import TranscriptPanel from './TranscriptPanel.vue'

describe('SummaryPanel XSS safety and sticky action bar', () => {
  const originalWindowMeetrec = (window as { meetrec?: MeetrecApi }).meetrec
  const originalClipboard = navigator.clipboard

  afterEach(() => {
    vi.useRealTimers()
    if (originalWindowMeetrec === undefined) {
      delete (window as { meetrec?: MeetrecApi }).meetrec
    } else {
      ;(window as { meetrec?: MeetrecApi }).meetrec = originalWindowMeetrec
    }
    Object.defineProperty(navigator, 'clipboard', {
      value: originalClipboard,
      configurable: true
    })
  })

  it('renders untrusted HTML payloads as escaped text and handles copy/export/show actions', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })
    const exportSummary = vi.fn(async () => ({ savedPath: '/tmp/summary.md', canceled: false }))
    const showInFolder = vi.fn(async () => undefined)
    ;(window as { meetrec?: MeetrecApi }).meetrec = {
      library: { exportSummary, showInFolder }
    } as unknown as MeetrecApi

    const summary = [
      '## Overview',
      '',
      'Discuss <script>alert(1)</script> and <img src=x onerror=alert(2)> safely.',
      '',
      '## Action items',
      '',
      '- Prepare report (Priya, due Friday)'
    ].join('\n')

    const transcript: TranscriptView = {
      text: 'Hello everyone',
      language: 'en',
      durationSec: 75,
      segments: [
        { speakerId: 's1', speakerLabel: 'Speaker 1', start: 65, end: 70, text: 'Hello everyone' }
      ]
    }

    const wrapper = mount(SummaryPanel, {
      props: {
        recordingId: 'rec-1',
        summary,
        transcript,
        speakers: [{ id: 's1', label: 'Speaker 1', name: 'Priya' }],
        hasTranscript: true,
        busy: false,
        canSummarize: true,
        aiGate: null
      }
    })

    // Zero injected <script> or <img> elements
    expect(wrapper.find('script').exists()).toBe(false)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain('<script>alert(1)</script>')
    expect(wrapper.text()).toContain('Prepare report')
    expect(wrapper.text()).toContain('Priya')
    expect(wrapper.text()).toContain('due Friday')

    const toolbar = wrapper.get('[role="toolbar"][aria-label="Summary actions"]')
    expect(toolbar.classes()).toContain('min-h-10')
    expect(toolbar.classes()).toContain('flex-wrap')
    expect(toolbar.classes()).not.toContain('h-10')

    const buttons = toolbar.findAll('button')
    expect(buttons).toHaveLength(4)
    for (const button of buttons) {
      expect(button.classes()).toContain('whitespace-nowrap')
      expect(button.classes()).toContain('shrink-0')
    }
    const copySummaryBtn = buttons.find((b) => b.text().includes('Copy summary'))!
    const copyTranscriptBtn = buttons.find((b) => b.text().includes('Copy transcript'))!
    const saveFileBtn = buttons.find((b) => b.text().includes('Save as file'))!
    const showFolderBtn = buttons.find((b) => b.text().includes('Show in folder'))!

    expect(copySummaryBtn.find('[data-reserve="Copy summary"]').exists()).toBe(true)
    expect(copyTranscriptBtn.find('[data-reserve="Copy transcript"]').exists()).toBe(true)

    await copySummaryBtn.trigger('click')
    expect(writeText).toHaveBeenCalledWith(summary)
    expect(copySummaryBtn.text()).toBe('Copied')
    expect(copySummaryBtn.find('[data-reserve="Copy summary"]').exists()).toBe(true)

    vi.advanceTimersByTime(2000)
    await nextTick()
    expect(copySummaryBtn.text()).toBe('Copy summary')

    await copyTranscriptBtn.trigger('click')
    expect(writeText).toHaveBeenCalledWith('[00:01:05] Priya: Hello everyone')
    expect(copyTranscriptBtn.text()).toBe('Copied')
    expect(copyTranscriptBtn.find('[data-reserve="Copy transcript"]').exists()).toBe(true)

    await saveFileBtn.trigger('click')
    expect(exportSummary).toHaveBeenCalledWith('rec-1')

    await showFolderBtn.trigger('click')
    expect(showInFolder).toHaveBeenCalledWith('rec-1')

    wrapper.unmount()
  })
})

describe('TranscriptPanel virtualization, search, and clickable seek timestamps', () => {
  it('virtualizes 2,000 turns, searches with counter/navigation, and emits seek ms on timestamp click', async () => {
    const segments = Array.from({ length: 2000 }, (_, i) => ({
      speakerId: i % 2 === 0 ? 's1' : 's2',
      speakerLabel: i % 2 === 0 ? 'Speaker 1' : 'Speaker 2',
      start: i * 5,
      end: i * 5 + 4,
      text: i === 1500 ? 'Critical clinic budget approval needed' : `Turn number ${i} discussion`
    }))

    const wrapper = mount(TranscriptPanel, {
      props: {
        transcript: {
          text: 'full',
          language: 'en',
          durationSec: 10000,
          segments
        },
        speakers: [{ id: 's1', label: 'Speaker 1', name: 'Priya' }],
        busy: false,
        canTranscribe: true,
        voiceGate: null
      }
    })

    // Virtualized: renders only a tiny slice of 2,000 items
    const initialItems = wrapper.findAll('li')
    expect(initialItems.length).toBeGreaterThan(0)
    expect(initialItems.length).toBeLessThan(40)

    // Clickable HH:MM:SS timestamp seeks audio
    const firstTimestampBtn = wrapper.find('li button')
    expect(firstTimestampBtn.text()).toBe('00:00:00')
    await firstTimestampBtn.trigger('click')
    expect(wrapper.emitted('seek')?.[0]).toEqual([0])

    // Search jumps to turn #1500 and highlights match
    const input = wrapper.find('input[placeholder="Search this meeting"]')
    await input.setValue('clinic budget')
    await nextTick()

    expect(wrapper.text()).toContain('1 of 1')
    expect(wrapper.find('mark').text()).toBe('clinic budget')

    // Zero matches state
    await input.setValue('nonexistent phrase xyz')
    await nextTick()
    expect(wrapper.text()).toContain('0 matches')

    wrapper.unmount()
  })
})
