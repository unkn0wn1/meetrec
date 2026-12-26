<script setup lang="ts">
import BrandMark from '@/components/BrandMark.vue'
import ConsentReminderStrip from '@/components/ConsentReminderStrip.vue'
import MeetingSearchDialog from '@/components/MeetingSearchDialog.vue'
import ModeNav from '@/components/ModeNav.vue'
import RecordingAlertBanner from '@/components/RecordingAlertBanner.vue'
import UpdateBanner from '@/components/UpdateBanner.vue'
import { useRecordingSessionStore } from '@/stores/recordingSession'

defineProps<{
  title?: string
  inlineConsent?: boolean
}>()

const recording = useRecordingSessionStore()
</script>

<template>
  <main class="mx-auto flex min-h-screen w-full max-w-3xl flex-col gap-6 px-6 py-8">
    <header class="flex items-start justify-between gap-4">
      <div class="min-w-0">
        <slot name="heading">
          <BrandMark class="mb-2" />
          <h1 class="text-2xl font-semibold tracking-tight">{{ title }}</h1>
          <slot name="subtitle" />
        </slot>
      </div>
      <ModeNav />
    </header>
    <RecordingAlertBanner />
    <UpdateBanner />
    <ConsentReminderStrip
      v-if="!inlineConsent"
      :visible="recording.consentReminderVisible"
      @dismiss="recording.dismissConsentReminder()"
    />
    <slot />
    <MeetingSearchDialog />
  </main>
</template>
