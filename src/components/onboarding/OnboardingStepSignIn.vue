<script setup lang="ts">
import { computed, onUnmounted } from 'vue'
import OrgSignInForm from '@/components/OrgSignInForm.vue'
import { Button } from '@/components/ui/button'
import { isOrgLocked } from '@/lib/org-signin'
import { useSettingsStore } from '@/stores/settings'

const emit = defineEmits<{
  next: []
  useApiKey: []
}>()

const settings = useSettingsStore()
let advanceTimer: ReturnType<typeof setTimeout> | null = null

const orgCard = computed(() => settings.cards.find((card) => card.id === 'org-proxy'))
const orgConfigured = computed(() => orgCard.value?.configured === true)
const orgLocked = computed(() => isOrgLocked(settings.proxy))

function clearAdvanceTimer(): void {
  if (advanceTimer) {
    clearTimeout(advanceTimer)
    advanceTimer = null
  }
}

function onSignedIn(): void {
  clearAdvanceTimer()
  advanceTimer = setTimeout(() => {
    advanceTimer = null
    emit('next')
  }, 900)
}

function onNext(): void {
  clearAdvanceTimer()
  emit('next')
}

onUnmounted(() => {
  clearAdvanceTimer()
})
</script>

<template>
  <div class="flex flex-col gap-5">
    <div>
      <h1 class="text-xl font-semibold tracking-tight text-foreground">Sign in</h1>
      <p class="mt-1.5 text-sm text-muted-foreground">
        Use your work account. Your IT team has set this up.
      </p>
    </div>

    <OrgSignInForm
      :configured="orgConfigured"
      mode="onboarding"
      input-id="onboarding-org-address"
      @signed-in="onSignedIn"
    >
      <template #footer-left>
        <button
          v-if="!orgLocked"
          type="button"
          class="text-xs text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground"
          @click="emit('useApiKey')"
        >
          Use my own API key
        </button>
      </template>

      <template #signed-in-action>
        <Button @click="onNext">Next</Button>
      </template>
    </OrgSignInForm>
  </div>
</template>
