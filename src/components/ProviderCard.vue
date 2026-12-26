<script setup lang="ts">
import { computed } from 'vue'
import type { ProbeState, ProviderCardStatus, RoleProbe } from '../../electron/shared/ipc-contract'
import ProviderCredentialFields from '@/components/ProviderCredentialFields.vue'
import { Button } from '@/components/ui/button'
import { formatOrgSignInError, isOrgLocked } from '@/lib/org-signin'
import { useSettingsStore } from '@/stores/settings'

const props = defineProps<{
  card: ProviderCardStatus
}>()

const settings = useSettingsStore()
const isOrgCard = computed(() => props.card.credential === 'org-proxy-oauth')
const orgLocked = computed(() => isOrgLocked(settings.proxy))
const cardTitle = computed(() => (isOrgCard.value ? 'Sign in with Organization' : props.card.label))
const testing = computed(() => settings.testingProviderId === props.card.id)
const showLiveOk = computed(() => !isOrgCard.value && props.card.live === 'ok' && !testing.value)
const showLiveBad = computed(
  () => props.card.live === 'bad' && !testing.value && props.card.liveMessage !== ''
)
const liveBadMessage = computed(() =>
  isOrgCard.value ? formatOrgSignInError(props.card.liveMessage) : props.card.liveMessage
)
const showDefaultRadios = computed(
  () => !orgLocked.value && (!isOrgCard.value || props.card.configured)
)

function onModel(role: 'voice' | 'ai', event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  if (!value) return
  const current = role === 'voice' ? props.card.voiceModel : props.card.aiModel
  if (value === current) return
  void settings.setModel(props.card.id, role, value)
}

function probeClass(state: ProbeState): string {
  if (state === 'pass') return 'text-success'
  if (state === 'fail') return 'text-destructive'
  return 'text-muted-foreground'
}

function probeLine(label: string, probe: RoleProbe): string {
  const result =
    probe.state === 'pass' ? 'passed' : probe.state === 'fail' ? 'failed' : 'not available'
  return probe.message ? `${label} ${result}. ${probe.message}` : `${label} ${result}.`
}
</script>

<template>
  <article class="glass flex flex-col gap-4 p-5">
    <div>
      <h3 class="text-base font-semibold tracking-tight">{{ cardTitle }}</h3>
      <p v-if="!isOrgCard" class="mt-1 text-sm text-muted-foreground">{{ card.statusLabel }}</p>
    </div>

    <p v-if="showLiveOk" class="flex items-center gap-2 text-sm" role="status">
      <span class="size-2.5 rounded-full bg-success" aria-hidden="true" />
      {{ card.liveMessage }}
    </p>
    <p v-else-if="showLiveBad" class="text-sm text-destructive" role="status">
      {{ liveBadMessage }}
    </p>

    <ProviderCredentialFields :card="card" />

    <div v-if="!isOrgCard" class="grid gap-3 sm:grid-cols-2">
      <label v-if="card.supportsVoice" class="flex flex-col gap-2 text-sm font-medium">
        Voice model
        <select
          class="h-10 rounded-md border border-input bg-background px-3 font-normal"
          :value="card.voiceModels.length ? card.voiceModel : ''"
          :disabled="settings.saving || card.voiceModels.length === 0"
          @change="onModel('voice', $event)"
        >
          <option v-if="card.voiceModels.length === 0" value="" disabled>
            Test to load models
          </option>
          <option v-for="model in card.voiceModels" :key="model.id" :value="model.id">
            {{ model.label }}
          </option>
        </select>
      </label>
      <label v-if="card.supportsAi" class="flex flex-col gap-2 text-sm font-medium">
        AI model
        <select
          class="h-10 rounded-md border border-input bg-background px-3 font-normal"
          :value="card.aiModels.length ? card.aiModel : ''"
          :disabled="settings.saving || card.aiModels.length === 0"
          @change="onModel('ai', $event)"
        >
          <option v-if="card.aiModels.length === 0" value="" disabled>Test to load models</option>
          <option v-for="model in card.aiModels" :key="model.id" :value="model.id">
            {{ model.label }}
          </option>
        </select>
      </label>
    </div>

    <div v-if="showDefaultRadios" class="flex flex-col gap-2">
      <label v-if="card.supportsVoice" class="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name="voice-default"
          :value="card.id"
          :checked="card.isVoiceDefault"
          :disabled="settings.saving"
          @change="settings.setVoiceDefault(card.id)"
        />
        Default for Voice
      </label>
      <label v-if="card.supportsAi" class="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name="ai-default"
          :value="card.id"
          :checked="card.isAiDefault"
          :disabled="settings.saving"
          @change="settings.setAiDefault(card.id)"
        />
        Default for AI
      </label>
    </div>

    <div v-if="!isOrgCard" class="flex flex-col gap-2">
      <div>
        <Button :disabled="settings.saving" @click="settings.testProvider(card.id)">
          {{ testing ? 'Testing…' : 'Test' }}
        </Button>
      </div>
      <p v-if="testing && card.supportsVoice" class="text-sm text-muted-foreground" role="status">
        Voice: Checking…
      </p>
      <p
        v-else-if="card.voiceProbe.state !== 'idle'"
        class="text-sm"
        :class="probeClass(card.voiceProbe.state)"
        role="status"
      >
        {{ probeLine('Voice', card.voiceProbe) }}
      </p>
      <p v-if="testing && card.supportsAi" class="text-sm text-muted-foreground" role="status">
        AI: Checking…
      </p>
      <p
        v-else-if="card.aiProbe.state !== 'idle'"
        class="text-sm"
        :class="probeClass(card.aiProbe.state)"
        role="status"
      >
        {{ probeLine('AI', card.aiProbe) }}
      </p>
    </div>
  </article>
</template>
