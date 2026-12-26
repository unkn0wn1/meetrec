<script setup lang="ts">
import { computed } from 'vue'
import ProviderCard from '@/components/ProviderCard.vue'
import { isOrgLocked } from '@/lib/org-signin'
import { useSettingsStore } from '@/stores/settings'

const settings = useSettingsStore()
const orgLocked = computed(() => isOrgLocked(settings.proxy))
const visibleCards = computed(() =>
  orgLocked.value ? settings.cards.filter((card) => card.id === 'org-proxy') : settings.cards
)
</script>

<template>
  <section class="flex flex-col gap-4">
    <div>
      <h2 class="text-lg font-semibold tracking-tight">Providers</h2>
      <p v-if="orgLocked" class="mt-1 text-sm text-muted-foreground">
        Your IT team manages your account on this computer.
      </p>
      <p v-else class="mt-1 text-sm text-muted-foreground">
        Sign in with your organisation, or pick one Voice default and one AI default. Transcribe
        uses the Voice default. Generate summary uses the AI default. Secrets stay in the main
        process and are never loaded back into this window.
      </p>
    </div>

    <p v-if="settings.error" class="text-sm text-destructive" role="alert">{{ settings.error }}</p>
    <p
      v-else-if="settings.loading && settings.cards.length === 0"
      class="text-sm text-muted-foreground"
    >
      Loading settings…
    </p>

    <ProviderCard v-for="card in visibleCards" :key="card.id" :card="card" />
  </section>
</template>
