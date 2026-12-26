<script setup lang="ts">
import { computed } from 'vue'
import { Button } from '@/components/ui/button'
import { useCalendarStore } from '@/stores/calendar'
import { useRecordingSessionStore } from '@/stores/recordingSession'

const calendar = useCalendarStore()
const recording = useRecordingSessionStore()

const overtime = computed(() =>
  recording.isRecording ? (calendar.status?.overtime ?? null) : null
)
const unexpectedError = computed(() => (!recording.isRecording ? recording.error : null))
</script>

<template>
  <section
    v-if="overtime"
    class="glass border-amber-300/40 bg-amber-300/10 px-4 py-3"
    role="status"
  >
    <p class="text-sm font-medium text-amber-200">
      {{ overtime.title }} ran past its scheduled end time. Still recording.
    </p>
    <div class="mt-3 flex flex-wrap gap-2">
      <Button
        size="sm"
        variant="destructive"
        :disabled="recording.busy || recording.isStopping"
        @click="recording.stop()"
      >
        Stop &amp; Save
      </Button>
      <Button
        size="sm"
        variant="outline"
        :disabled="calendar.busy"
        @click="calendar.extendOvertime()"
      >
        Keep Recording (+15 min)
      </Button>
    </div>
  </section>
  <section
    v-else-if="unexpectedError"
    class="glass border-destructive/40 bg-destructive/10 px-4 py-3"
    role="alert"
  >
    <div class="flex items-start justify-between gap-3">
      <p class="text-sm text-destructive">{{ unexpectedError }}</p>
      <Button size="sm" variant="outline" @click="recording.clearError()">Dismiss</Button>
    </div>
  </section>
</template>
