// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MeetrecApi } from '../../electron/shared/ipc-contract'
import SettingsMeetingSearch from './SettingsMeetingSearch.vue'
import LibraryView from '@/views/LibraryView.vue'

const pushMock = vi.fn()

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
  useRoute: () => ({ name: 'library', params: {}, query: {} })
}))

describe('Built-in FTS5 Search UI & Cloud Failure Retry Badge', () => {
  const originalMeetrec = (window as { meetrec?: MeetrecApi }).meetrec

  beforeEach(() => {
    pushMock.mockReset()
  })

  afterEach(() => {
    if (originalMeetrec === undefined) {
      delete (window as { meetrec?: MeetrecApi }).meetrec
    } else {
      ;(window as { meetrec?: MeetrecApi }).meetrec = originalMeetrec
    }
  })

  function installMockApi() {
    const cloudUpload = vi.fn(async () => ({ ok: true, message: 'Uploaded.' }))
    const searchQuery = vi.fn(async () => [
      {
        recordingId: '2026-11-12T10-30-00-000Z-alpha1',
        title: 'Clinic Budget',
        date: '2026-11-12T10:30:00.000Z',
        snippet: 'Approved rabies vaccine purchase.',
        source: 'transcript' as const,
        startMs: 12_000,
        score: 2.5
      }
    ])
    const searchRebuild = vi.fn(async () => ({
      phase: 'ready' as const,
      indexedCount: 3,
      lastIndexedAt: '2026-11-12T11:00:00.000Z',
      error: null
    }))
    ;(window as { meetrec?: MeetrecApi }).meetrec = {
      library: {
        list: vi.fn(async () => [
          {
            id: '2026-11-12T10-30-00-000Z-alpha1',
            title: 'Clinic Budget',
            startedAt: '2026-11-12T10:30:00.000Z',
            durationMs: 60_000,
            topic: 'Clinic Budget',
            speakerCount: 2,
            hasTranscript: true,
            hasSummary: true,
            hasGoogleDrive: false,
            hasOneDrive: false,
            cloudStatus: 'failed',
            cloudError: 'Network error while uploading. Check your connection and retry.',
            cloudProvider: 'google'
          }
        ]),
        onJobProgress: vi.fn(() => () => undefined)
      },
      recording: {
        recovered: vi.fn(async () => null),
        onRecovered: vi.fn(() => () => undefined)
      },
      settings: {
        get: vi.fn(async () => ({
          voiceProviderId: 'org-proxy',
          aiProviderId: 'org-proxy',
          providers: [],
          destination: 'local',
          autoRecord: false,
          silenceAutoStop: false,
          silenceAutoStopSeconds: 120,
          capture: { micId: null, renderId: null },
          proxy: null,
          managed: null,
          onboardingCompleted: true,
          showConsentReminder: true
        }))
      },
      calendar: {
        status: vi.fn(async () => ({
          connected: true,
          google: {
            connected: true,
            uploadEnabled: true,
            uploadScopeGranted: true,
            accounts: []
          },
          microsoft: {
            connected: false,
            uploadEnabled: false,
            uploadScopeGranted: false,
            accounts: []
          },
          overtime: null,
          prompt: null
        })),
        onChanged: vi.fn(() => () => undefined)
      },
      cloud: {
        upload: cloudUpload,
        onChanged: vi.fn(() => () => undefined)
      },
      search: {
        get: vi.fn(async () => ({
          phase: 'ready',
          indexedCount: 3,
          lastIndexedAt: '2026-11-12T11:00:00.000Z',
          error: null
        })),
        sync: searchRebuild,
        rebuild: searchRebuild,
        query: searchQuery,
        onChanged: vi.fn(() => () => undefined)
      }
    } as unknown as MeetrecApi
    return { cloudUpload, searchQuery, searchRebuild }
  }

  it('shows built-in instant search results and a Retry upload badge on failed recordings in LibraryView', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const { cloudUpload, searchQuery } = installMockApi()

    const wrapper = mount(LibraryView, {
      global: {
        plugins: [pinia],
        stubs: {
          AppShell: { template: '<div><slot /></div>' },
          DeleteRecordingButton: true
        }
      }
    })
    await nextTick()
    await Promise.resolve()
    await nextTick()

    expect(wrapper.text()).toContain('Upload failed')
    const retryBtn = wrapper.findAll('button').find((b) => b.text().includes('Retry upload'))
    expect(retryBtn).toBeDefined()
    await retryBtn!.trigger('click')
    expect(cloudUpload).toHaveBeenCalledWith({
      recordingId: '2026-11-12T10-30-00-000Z-alpha1',
      provider: 'google'
    })

    // Type into built-in search bar and submit
    const input = wrapper.find('input[type="search"]')
    await input.setValue('rabies')
    await wrapper.find('form').trigger('submit')
    await nextTick()
    await Promise.resolve()
    await nextTick()

    expect(searchQuery).toHaveBeenCalledWith('rabies')
    expect(wrapper.text()).toContain('Approved rabies vaccine purchase.')
    const hitBtn = wrapper.findAll('button').find((b) => b.text().includes('Clinic Budget'))
    await hitBtn!.trigger('click')
    expect(pushMock).toHaveBeenCalledWith({
      name: 'recording',
      params: { id: '2026-11-12T10-30-00-000Z-alpha1' },
      query: { t: '12000' }
    })

    wrapper.unmount()
  })

  it('renders simplified SettingsMeetingSearch with rebuild button and zero qmd messaging', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const { searchRebuild } = installMockApi()

    const wrapper = mount(SettingsMeetingSearch, {
      global: { plugins: [pinia] }
    })
    await nextTick()
    await Promise.resolve()
    await nextTick()

    const text = wrapper.text()
    expect(text).toContain('3 meetings indexed.')
    expect(text).toContain('Rebuild search index')
    expect(text.toLowerCase()).not.toContain('qmd')
    expect(text).not.toContain('2 GB')
    expect(text).not.toContain('16 GB')
    expect(text).not.toContain('Node.js')

    await wrapper.find('button').trigger('click')
    expect(searchRebuild).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })
})
