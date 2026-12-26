<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Check, Loader2 } from 'lucide-vue-next'
import type { ProxyDiscoveryInfo } from '../../electron/shared/ipc-contract'
import OrgLogo from '@/components/OrgLogo.vue'
import { Button } from '@/components/ui/button'
import {
  displayOrgHost,
  formatOrgSignInError,
  isManagedOrg,
  isOrgLocked,
  resolveOrgDisplayName,
  resolveOrgLogoUrl,
  signInButtonLabel
} from '@/lib/org-signin'
import { useSettingsStore } from '@/stores/settings'

withDefaults(
  defineProps<{
    configured: boolean
    mode?: 'settings' | 'onboarding'
    inputId?: string
  }>(),
  {
    mode: 'settings',
    inputId: 'org-address-input'
  }
)

const emit = defineEmits<{
  signedIn: []
}>()

const settings = useSettingsStore()
const addressDraft = ref('')
const discovered = ref<ProxyDiscoveryInfo | null>(null)
const editingAddress = ref(false)

const managed = computed(() => isManagedOrg(settings.proxy))
const locked = computed(() => isOrgLocked(settings.proxy))
const orgName = computed(() => resolveOrgDisplayName(settings.proxy, discovered.value))
const orgLogoUrl = computed(() => resolveOrgLogoUrl(settings.proxy, discovered.value))
const signInLabel = computed(() => signInButtonLabel(orgName.value))

const targetBaseUrl = computed(() => {
  if (managed.value) return settings.proxy.managed?.proxyUrl ?? null
  if (discovered.value) return discovered.value.apiBaseUrl
  if (!editingAddress.value && settings.proxy.baseUrl && settings.proxy.orgName) {
    return settings.proxy.baseUrl
  }
  return null
})

const readyToSignIn = computed(() => managed.value || targetBaseUrl.value !== null)
const signedInLine = computed(() =>
  settings.proxy.accountEmail ? `Signed in as ${settings.proxy.accountEmail}` : 'Signed in'
)
const errorMessage = computed(() => {
  if (settings.proxyError) return settings.proxyError
  if (settings.proxy.connectError) return formatOrgSignInError(settings.proxy.connectError)
  return null
})

async function hydrateManagedMetadata(): Promise<void> {
  const managedUrl = settings.proxy.managed?.proxyUrl
  if (!managedUrl || discovered.value) return
  if (settings.proxy.orgName && settings.proxy.logoUrl) return
  const info = await settings.discoverProxy(managedUrl, { silent: true })
  if (info) discovered.value = info
}

onMounted(() => {
  if (settings.proxy.baseUrl && !managed.value) {
    addressDraft.value = displayOrgHost(settings.proxy.baseUrl)
  }
  void hydrateManagedMetadata()
})

watch(
  () => settings.proxy.managed?.proxyUrl,
  () => {
    void hydrateManagedMetadata()
  }
)

async function onContinue(): Promise<void> {
  const info = await settings.discoverProxy(addressDraft.value)
  if (!info) return
  discovered.value = info
  editingAddress.value = false
}

async function onSignIn(): Promise<void> {
  const ok = await settings.connectProxy(
    managed.value ? undefined : (targetBaseUrl.value ?? undefined)
  )
  if (ok) emit('signedIn')
}

function onChangeAddress(): void {
  editingAddress.value = true
  discovered.value = null
  settings.clearProxyError()
  if (settings.proxy.baseUrl) {
    addressDraft.value = displayOrgHost(settings.proxy.baseUrl)
  }
}

function onAddressInput(): void {
  if (settings.proxyError) settings.clearProxyError()
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- Signed in -->
    <template v-if="configured">
      <div class="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3.5">
        <OrgLogo :logo-url="orgLogoUrl" :org-name="orgName" />
        <div class="min-w-0 flex-1">
          <p v-if="orgName" class="truncate text-sm font-semibold text-foreground">
            {{ orgName }}
          </p>
          <p class="mt-0.5 flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
            <Check class="size-4 shrink-0 text-emerald-400" aria-hidden="true" />
            <span class="truncate">{{ signedInLine }}</span>
          </p>
        </div>
      </div>

      <div v-if="mode === 'settings'" class="flex flex-wrap items-center gap-2">
        <Button variant="outline" :disabled="settings.saving" @click="settings.signOutProxy()">
          Sign out
        </Button>
      </div>
      <div v-else class="flex items-center justify-between gap-3 pt-2">
        <div>
          <slot name="footer-left" />
        </div>
        <slot name="signed-in-action" />
      </div>
    </template>

    <!-- Waiting for browser sign-in -->
    <template v-else-if="settings.proxyPending">
      <div
        v-if="orgName"
        class="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3.5"
      >
        <OrgLogo :logo-url="orgLogoUrl" :org-name="orgName" />
        <p class="truncate text-sm font-semibold text-foreground">{{ orgName }}</p>
      </div>

      <p class="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 class="size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
        <span>Waiting for sign-in in your browser...</span>
      </p>

      <div
        class="flex items-center gap-3"
        :class="mode === 'onboarding' ? 'justify-between pt-2' : ''"
      >
        <div v-if="mode === 'onboarding'">
          <slot name="footer-left" />
        </div>
        <Button variant="outline" @click="settings.cancelProxyConnect()">Cancel</Button>
      </div>
    </template>

    <!-- Managed by IT or discovered organisation: single Sign in button -->
    <template v-else-if="readyToSignIn">
      <div class="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3.5">
        <OrgLogo :logo-url="orgLogoUrl" :org-name="orgName" />
        <div class="min-w-0 flex-1">
          <p class="truncate text-sm font-semibold text-foreground">
            {{ orgName ?? 'Your organisation' }}
          </p>
          <p
            v-if="mode === 'settings' && locked && settings.proxy.managed?.proxyUrl"
            class="mt-0.5 truncate text-xs text-muted-foreground"
          >
            {{ displayOrgHost(settings.proxy.managed.proxyUrl) }}
          </p>
        </div>
        <button
          v-if="!managed"
          type="button"
          class="shrink-0 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
          @click="onChangeAddress"
        >
          Change
        </button>
      </div>

      <p v-if="errorMessage" class="text-sm text-destructive" role="alert">{{ errorMessage }}</p>

      <div
        class="flex items-center gap-3"
        :class="mode === 'onboarding' ? 'justify-between pt-2' : ''"
      >
        <div v-if="mode === 'onboarding'">
          <slot name="footer-left" />
        </div>
        <Button :disabled="settings.saving || settings.proxyDiscovering" @click="onSignIn">
          {{ signInLabel }}
        </Button>
      </div>
    </template>

    <!-- Not managed & not yet discovered: address input + Continue -->
    <template v-else>
      <form class="flex flex-col gap-4" @submit.prevent="onContinue">
        <label class="flex flex-col gap-2 text-sm font-medium" :for="inputId">
          Your organisation's address
          <input
            :id="inputId"
            v-model="addressDraft"
            class="h-10 rounded-md border border-input bg-background px-3 font-normal text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-2 focus:ring-ring"
            type="text"
            inputmode="url"
            autocomplete="off"
            spellcheck="false"
            placeholder="ai.yourcharity.org"
            :disabled="settings.proxyDiscovering"
            @input="onAddressInput"
          />
        </label>

        <p v-if="errorMessage" class="text-sm text-destructive" role="alert">{{ errorMessage }}</p>

        <div
          class="flex items-center gap-3"
          :class="mode === 'onboarding' ? 'justify-between pt-2' : ''"
        >
          <div v-if="mode === 'onboarding'">
            <slot name="footer-left" />
          </div>
          <Button type="submit" :disabled="settings.proxyDiscovering || !addressDraft.trim()">
            {{ settings.proxyDiscovering ? 'Checking…' : 'Continue' }}
          </Button>
        </div>
      </form>
    </template>
  </div>
</template>
