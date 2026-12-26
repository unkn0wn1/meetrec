<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { Check, Loader2 } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { formatCalendarConnectError } from '@/lib/org-signin'
import { useCalendarStore } from '@/stores/calendar'

const emit = defineEmits<{
  finish: []
}>()

const calendar = useCalendarStore()

const googleAccounts = computed(() => calendar.status?.googleAccounts ?? [])
const microsoftAccounts = computed(() => calendar.status?.microsoftAccounts ?? [])
const googleEmail = computed(() => googleAccounts.value[0]?.accountEmail ?? null)
const microsoftEmail = computed(() => microsoftAccounts.value[0]?.accountEmail ?? null)
const googleConnected = computed(() => googleAccounts.value.length > 0)
const microsoftConnected = computed(() => microsoftAccounts.value.length > 0)
const googlePending = computed(() => calendar.status?.connectPending === 'google')
const microsoftPending = computed(() => calendar.status?.connectPending === 'microsoft')
const connectPending = computed(() => googlePending.value || microsoftPending.value)
const anyConnected = computed(() => googleConnected.value || microsoftConnected.value)
const finishLabel = computed(() => (anyConnected.value ? 'Finish' : 'Skip for now'))

const errorMessage = computed(() => {
  const raw =
    calendar.error ?? calendar.status?.google.error ?? calendar.status?.microsoft.error ?? null
  return raw ? formatCalendarConnectError(raw) : null
})

onMounted(() => {
  void calendar.refresh()
})
</script>

<template>
  <div class="flex flex-col gap-5">
    <div>
      <h1 class="text-xl font-semibold tracking-tight text-foreground">
        Connect your calendar (optional)
      </h1>
      <p class="mt-1.5 text-sm text-muted-foreground">
        MeetRec can name recordings after your meetings.
      </p>
    </div>

    <div class="grid grid-cols-2 gap-3">
      <Button
        variant="outline"
        class="h-auto min-h-12 flex-col gap-1 px-4 py-3"
        :disabled="calendar.busy || connectPending"
        @click="calendar.connectGoogle()"
      >
        <span class="flex items-center gap-1.5 text-sm font-semibold">
          <Check v-if="googleConnected" class="size-4 text-emerald-400" aria-hidden="true" />
          <span>Google</span>
        </span>
        <span
          v-if="googleEmail"
          class="max-w-full truncate text-xs font-normal text-muted-foreground"
        >
          {{ googleEmail }}
        </span>
      </Button>

      <Button
        variant="outline"
        class="h-auto min-h-12 flex-col gap-1 px-4 py-3"
        :disabled="calendar.busy || connectPending"
        @click="calendar.connectMicrosoft()"
      >
        <span class="flex items-center gap-1.5 text-sm font-semibold">
          <Check v-if="microsoftConnected" class="size-4 text-emerald-400" aria-hidden="true" />
          <span>Microsoft</span>
        </span>
        <span
          v-if="microsoftEmail"
          class="max-w-full truncate text-xs font-normal text-muted-foreground"
        >
          {{ microsoftEmail }}
        </span>
      </Button>
    </div>

    <div v-if="connectPending" class="flex items-center justify-between gap-3">
      <p class="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 class="size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
        <span>Waiting for sign-in in your browser...</span>
      </p>
      <Button variant="outline" size="sm" @click="calendar.cancelConnect()">Cancel</Button>
    </div>

    <p v-if="errorMessage" class="text-sm text-destructive" role="alert">{{ errorMessage }}</p>

    <div class="flex items-center justify-end pt-2">
      <Button @click="emit('finish')">{{ finishLabel }}</Button>
    </div>
  </div>
</template>
