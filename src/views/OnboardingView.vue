<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import BrandMark from '@/components/BrandMark.vue'
import OnboardingStepCalendar from '@/components/onboarding/OnboardingStepCalendar.vue'
import OnboardingStepSignIn from '@/components/onboarding/OnboardingStepSignIn.vue'
import OnboardingStepSound from '@/components/onboarding/OnboardingStepSound.vue'
import { useSettingsStore } from '@/stores/settings'

const STEPS = [1, 2, 3] as const
type OnboardingStep = (typeof STEPS)[number]

const router = useRouter()
const settings = useSettingsStore()
const step = ref<OnboardingStep>(1)

onMounted(() => {
  void settings.ensureLoaded()
})

async function onUseApiKey(): Promise<void> {
  await settings.completeOnboarding()
  await router.replace({ name: 'settings', query: { section: 'providers' } })
}

async function onFinish(): Promise<void> {
  await settings.completeOnboarding()
  await router.replace({ name: 'record' })
}
</script>

<template>
  <main class="flex min-h-screen w-full flex-col items-center justify-center px-6 py-10">
    <section class="glass flex w-full max-w-[480px] flex-col gap-6 p-7" aria-label="Setup wizard">
      <header class="flex items-center justify-between gap-4">
        <BrandMark size="md" />
        <ol
          class="flex items-center gap-2 text-xs font-medium tabular-nums"
          :aria-label="`Step ${step} of 3`"
        >
          <template v-for="(item, index) in STEPS" :key="item">
            <li
              class="inline-flex size-6 items-center justify-center rounded-full transition-colors"
              :class="
                item === step
                  ? 'bg-primary text-primary-foreground'
                  : item < step
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'bg-white/10 text-muted-foreground'
              "
              :aria-current="item === step ? 'step' : undefined"
            >
              {{ item }}
            </li>
            <li v-if="index < STEPS.length - 1" class="text-muted-foreground/50" aria-hidden="true">
              •
            </li>
          </template>
        </ol>
      </header>

      <OnboardingStepSignIn v-if="step === 1" @next="step = 2" @use-api-key="onUseApiKey" />
      <OnboardingStepSound v-else-if="step === 2" @next="step = 3" />
      <OnboardingStepCalendar v-else @finish="onFinish" />
    </section>
  </main>
</template>
