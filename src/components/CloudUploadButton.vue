<script setup lang="ts">
import { CloudAlert } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import type { CloudUploadProvider, CloudUploadStatus } from '../../electron/shared/cloud-contract'
import { Button } from '@/components/ui/button'
import { messageFrom } from '@/lib/errors'
import { useCalendarStore } from '@/stores/calendar'
import { useLibraryStore } from '@/stores/library'

const props = defineProps<{
  recordingId: string
  cloudStatus?: CloudUploadStatus | null
  cloudError?: string | null
  cloudProvider?: CloudUploadProvider | null
}>()

const calendar = useCalendarStore()
const library = useLibraryStore()
const message = ref<string | null>(null)
const busy = ref(false)

const retryTarget = computed<CloudUploadProvider | null>(() => {
  if (props.cloudProvider) return props.cloudProvider
  if (calendar.status?.google.uploadScopeGranted) return 'google'
  if (calendar.status?.microsoft.uploadScopeGranted) return 'microsoft'
  return null
})

async function upload(provider: CloudUploadProvider): Promise<void> {
  busy.value = true
  message.value = null
  try {
    const result = await library.retryCloudUpload(props.recordingId, provider)
    message.value = result.ok ? 'Uploaded.' : result.message
  } catch (caught) {
    message.value = messageFrom(caught, 'Upload failed.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="flex flex-col gap-2">
    <div
      v-if="cloudStatus === 'failed'"
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
      role="alert"
    >
      <span class="flex items-center gap-2 text-destructive">
        <CloudAlert class="size-4 shrink-0" aria-hidden="true" />
        <span>{{ cloudError || 'Cloud upload failed.' }}</span>
      </span>
      <Button
        v-if="retryTarget"
        size="sm"
        variant="outline"
        :disabled="busy || library.retryingUploadId === recordingId"
        @click="upload(retryTarget)"
      >
        {{ busy || library.retryingUploadId === recordingId ? 'Retrying…' : 'Retry upload' }}
      </Button>
    </div>

    <div class="flex flex-wrap gap-2">
      <Button
        variant="outline"
        :disabled="busy || !calendar.status?.google.uploadScopeGranted"
        @click="upload('google')"
      >
        Upload to Google Drive
      </Button>
      <Button
        variant="outline"
        :disabled="busy || !calendar.status?.microsoft.uploadScopeGranted"
        @click="upload('microsoft')"
      >
        Upload to OneDrive
      </Button>
    </div>
    <p v-if="message" class="text-sm text-muted-foreground" role="status">{{ message }}</p>
  </section>
</template>
