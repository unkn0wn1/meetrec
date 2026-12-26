import { onUnmounted, ref, watch, type MaybeRefOrGetter, toValue } from 'vue'

export const CONSENT_REMINDER_DURATION_MS = 20_000

export function useConsentReminder(options: {
  isRecording: MaybeRefOrGetter<boolean>
  enabled: MaybeRefOrGetter<boolean>
  durationMs?: number
}) {
  const visible = ref(false)
  const durationMs = options.durationMs ?? CONSENT_REMINDER_DURATION_MS
  let timer: ReturnType<typeof setTimeout> | null = null

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function dismiss(): void {
    clearTimer()
    visible.value = false
  }

  function show(): void {
    clearTimer()
    visible.value = true
    timer = setTimeout(() => {
      timer = null
      visible.value = false
    }, durationMs)
  }

  watch(
    () => toValue(options.isRecording),
    (recording) => {
      if (recording && toValue(options.enabled)) {
        show()
      } else {
        dismiss()
      }
    },
    { immediate: true }
  )

  watch(
    () => toValue(options.enabled),
    (enabled) => {
      if (!enabled) dismiss()
    }
  )

  onUnmounted(() => {
    clearTimer()
  })

  return { visible, dismiss }
}
