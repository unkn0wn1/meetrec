<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Building2 } from 'lucide-vue-next'
import { safeOrgLogoUrl } from '@/lib/org-signin'

const props = withDefaults(
  defineProps<{
    logoUrl: string | null
    orgName: string | null
    size?: 'sm' | 'md'
  }>(),
  { size: 'md' }
)

const failed = ref(false)
const safeUrl = computed(() => safeOrgLogoUrl(props.logoUrl))
const initial = computed(() => {
  const name = props.orgName?.trim()
  return name ? name[0]!.toUpperCase() : null
})

watch(
  () => props.logoUrl,
  () => {
    failed.value = false
  }
)

const boxClass = computed(() => (props.size === 'sm' ? 'size-8 rounded-lg' : 'size-10 rounded-xl'))
</script>

<template>
  <span
    class="inline-flex shrink-0 items-center justify-center overflow-hidden border border-white/10 bg-white/[0.06]"
    :class="boxClass"
  >
    <img
      v-if="safeUrl && !failed"
      :src="safeUrl"
      :alt="orgName ? `${orgName} logo` : 'Organisation logo'"
      class="size-full object-contain p-1"
      referrerpolicy="no-referrer"
      @error="failed = true"
    />
    <span v-else-if="initial" class="text-sm font-semibold text-foreground" aria-hidden="true">
      {{ initial }}
    </span>
    <Building2 v-else class="size-4 text-muted-foreground" aria-hidden="true" />
  </span>
</template>
