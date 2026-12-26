import { defineStore } from 'pinia'
import { ref } from 'vue'
import type {
  CloudStatusChangeEvent,
  CloudUploadProvider,
  CloudUploadResult
} from '../../electron/shared/cloud-contract'
import type {
  LibraryDetail,
  LibraryJobProgress,
  LibraryListItem,
  RecordingMetaView,
  RecordingRecoveryNotice
} from '../../electron/shared/ipc-contract'
import { useMeetrec } from '@/composables/useMeetrec'
import { messageFrom } from '@/lib/errors'
import { elapsedLabel, nextJobView, type JobView } from '@/lib/job-progress'

export const useLibraryStore = defineStore('library', () => {
  const items = ref<LibraryListItem[]>([])
  const detail = ref<LibraryDetail | null>(null)
  const error = ref<string | null>(null)
  const loading = ref(false)
  const busy = ref(false)
  const retryingUploadId = ref<string | null>(null)
  const recoveryNotice = ref<RecordingRecoveryNotice | null>(null)
  const jobProgress = ref<JobView | null>(null)
  const jobElapsed = ref('00:00')
  let sealedStartedAt: number | null = null
  let acceptProgress = false
  let ticker: ReturnType<typeof setInterval> | null = null

  function applyProgress(event: LibraryJobProgress): void {
    if (!acceptProgress) return
    const next = nextJobView(jobProgress.value, sealedStartedAt, event)
    sealedStartedAt = next.sealedStartedAt
    jobProgress.value = next.current
    if (jobProgress.value) startTicker()
    else stopTicker()
  }

  function tick(): void {
    const current = jobProgress.value
    if (!current) {
      jobElapsed.value = '00:00'
      return
    }
    jobElapsed.value = elapsedLabel(current.startedAt, Date.now())
  }

  function startTicker(): void {
    tick()
    if (ticker) return
    ticker = setInterval(tick, 500)
  }

  function stopTicker(): void {
    if (ticker) {
      clearInterval(ticker)
      ticker = null
    }
    if (!jobProgress.value) jobElapsed.value = '00:00'
  }

  function clearJob(): void {
    jobProgress.value = null
    stopTicker()
  }

  function beginJob(): void {
    acceptProgress = true
    clearJob()
    busy.value = true
    error.value = null
  }

  function endJob(): void {
    acceptProgress = false
    clearJob()
    busy.value = false
  }

  function applyCloudStatus(event: CloudStatusChangeEvent): void {
    let matched = false
    items.value = items.value.map((item) => {
      if (item.id !== event.recordingId) return item
      matched = true
      const nextProvider = event.cloudProvider ?? item.cloudProvider
      return {
        ...item,
        cloudStatus: event.cloudStatus,
        cloudError: event.cloudError,
        cloudProvider: nextProvider,
        hasGoogleDrive:
          event.cloudStatus === 'uploaded' && nextProvider === 'google'
            ? true
            : item.hasGoogleDrive,
        hasOneDrive:
          event.cloudStatus === 'uploaded' && nextProvider === 'microsoft' ? true : item.hasOneDrive
      }
    })
    if (detail.value?.meta.id === event.recordingId) {
      detail.value = {
        ...detail.value,
        meta: {
          ...detail.value.meta,
          cloudStatus: event.cloudStatus,
          cloudError: event.cloudError,
          cloudProvider: event.cloudProvider ?? detail.value.meta.cloudProvider
        }
      }
    }
    if (!matched) {
      void refreshQuiet()
    }
  }

  if (typeof window !== 'undefined' && window.meetrec) {
    window.meetrec.library.onJobProgress(applyProgress)
    window.meetrec.cloud?.onChanged?.(applyCloudStatus)
    window.meetrec.recording.onRecovered((notice) => {
      recoveryNotice.value = notice
      if (notice && notice.count > 0) {
        void refreshQuiet()
      }
    })
  }

  async function loadRecoveryNotice(): Promise<void> {
    try {
      recoveryNotice.value = await useMeetrec().recording.recovered()
    } catch {
      // Ignore if recovery status is unavailable.
    }
  }

  async function dismissRecoveryNotice(): Promise<void> {
    recoveryNotice.value = null
    try {
      await useMeetrec().recording.dismissRecovered()
    } catch {
      // Already dismissed locally.
    }
  }

  async function refresh(): Promise<void> {
    loading.value = true
    error.value = null
    try {
      items.value = await useMeetrec().library.list()
    } catch (caught) {
      error.value = messageFrom(caught)
    } finally {
      loading.value = false
    }
  }

  async function open(id: string): Promise<void> {
    loading.value = true
    error.value = null
    try {
      detail.value = await useMeetrec().library.detail(id)
    } catch (caught) {
      error.value = messageFrom(caught)
    } finally {
      loading.value = false
    }
  }

  async function saveSpeakers(
    id: string,
    names: Record<string, string>
  ): Promise<RecordingMetaView | null> {
    busy.value = true
    error.value = null
    try {
      const meta = await useMeetrec().library.updateSpeakers(id, names)
      if (detail.value?.meta.id === id) {
        detail.value = { ...detail.value, meta }
      }
      return meta
    } catch (caught) {
      error.value = messageFrom(caught)
      return null
    } finally {
      busy.value = false
    }
  }

  async function transcribe(id: string): Promise<void> {
    beginJob()
    try {
      detail.value = await useMeetrec().library.transcribe(id)
      await refreshQuiet()
    } catch (caught) {
      error.value = messageFrom(caught)
    } finally {
      endJob()
    }
  }

  async function summarize(id: string): Promise<void> {
    beginJob()
    try {
      detail.value = await useMeetrec().library.summarize(id)
      await refreshQuiet()
    } catch (caught) {
      error.value = messageFrom(caught)
    } finally {
      endJob()
    }
  }

  async function remove(id: string, removeCloud = false): Promise<boolean> {
    busy.value = true
    error.value = null
    try {
      await useMeetrec().library.delete(id, { removeCloud: removeCloud === true })
      items.value = items.value.filter((item) => item.id !== id)
      if (detail.value?.meta.id === id) {
        detail.value = null
      }
      return true
    } catch (caught) {
      error.value = messageFrom(caught)
      return false
    } finally {
      busy.value = false
    }
  }

  async function retryCloudUpload(
    id: string,
    provider: CloudUploadProvider
  ): Promise<CloudUploadResult> {
    retryingUploadId.value = id
    try {
      const result = await useMeetrec().cloud.upload({ recordingId: id, provider })
      await refreshQuiet()
      if (detail.value?.meta.id === id) {
        try {
          detail.value = await useMeetrec().library.detail(id)
        } catch {
          // Keep existing detail view on transient refresh error.
        }
      }
      return result
    } catch (caught) {
      return { ok: false, message: messageFrom(caught, 'Upload failed.') }
    } finally {
      if (retryingUploadId.value === id) {
        retryingUploadId.value = null
      }
    }
  }

  async function refreshQuiet(): Promise<void> {
    try {
      items.value = await useMeetrec().library.list()
    } catch {
      // The detail view already shows the action error.
    }
  }

  return {
    items,
    detail,
    error,
    loading,
    busy,
    retryingUploadId,
    recoveryNotice,
    jobProgress,
    jobElapsed,
    loadRecoveryNotice,
    dismissRecoveryNotice,
    refresh,
    open,
    saveSpeakers,
    transcribe,
    summarize,
    remove,
    retryCloudUpload
  }
})
