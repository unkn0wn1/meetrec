import {
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter
} from 'vue'
import { computeScrollTopForIndex, computeVirtualWindow } from '@/lib/virtual-list'

export function useVirtualList(options: {
  count: MaybeRefOrGetter<number>
  resetKey?: MaybeRefOrGetter<unknown>
  estimatedHeight?: number
  overscan?: number
  defaultViewportHeight?: number
}) {
  const estimatedHeight = options.estimatedHeight ?? 92
  const overscan = options.overscan ?? 8
  const defaultViewportHeight = options.defaultViewportHeight ?? 512

  const container = ref<HTMLElement | null>(null)
  const scrollTop = ref(0)
  const viewportHeight = ref(defaultViewportHeight)
  const measuredHeights = new Map<number, number>()
  const measureVersion = ref(0)
  let resizeObserver: ResizeObserver | null = null

  const virtualWindow = computed(() => {
    // Establish reactive dependency when measurements update.
    void measureVersion.value
    return computeVirtualWindow({
      count: toValue(options.count),
      scrollTop: scrollTop.value,
      viewportHeight: viewportHeight.value,
      estimatedHeight,
      measuredHeights,
      overscan
    })
  })

  function onScroll(event: Event): void {
    const target = event.target
    if (target instanceof HTMLElement) {
      scrollTop.value = target.scrollTop
    }
  }

  function measureItem(index: number, el: unknown): void {
    if (!(el instanceof HTMLElement)) return
    const height = Math.round(el.getBoundingClientRect().height)
    if (height <= 0) return
    if (measuredHeights.get(index) !== height) {
      measuredHeights.set(index, height)
      measureVersion.value += 1
    }
  }

  function scrollToIndex(index: number): void {
    const count = toValue(options.count)
    if (count <= 0) return
    const nextTop = computeScrollTopForIndex({
      index,
      count,
      viewportHeight: viewportHeight.value,
      estimatedHeight,
      measuredHeights
    })
    scrollTop.value = nextTop
    if (container.value) {
      container.value.scrollTop = nextTop
    }
    void nextTick(() => {
      if (!container.value) return
      const refinedTop = computeScrollTopForIndex({
        index,
        count: toValue(options.count),
        viewportHeight: viewportHeight.value,
        estimatedHeight,
        measuredHeights
      })
      if (Math.abs(refinedTop - scrollTop.value) > 4) {
        scrollTop.value = refinedTop
        container.value.scrollTop = refinedTop
      }
    })
  }

  function syncViewport(): void {
    const el = container.value
    if (!el) return
    const h = el.clientHeight
    if (h > 0) viewportHeight.value = h
  }

  if (options.resetKey) {
    watch(
      () => toValue(options.resetKey),
      () => {
        measuredHeights.clear()
        measureVersion.value += 1
        scrollTop.value = 0
        if (container.value) container.value.scrollTop = 0
      }
    )
  }

  onMounted(() => {
    syncViewport()
    if (typeof ResizeObserver !== 'undefined' && container.value) {
      resizeObserver = new ResizeObserver(() => syncViewport())
      resizeObserver.observe(container.value)
    }
  })

  onUnmounted(() => {
    resizeObserver?.disconnect()
    resizeObserver = null
  })

  return {
    container,
    virtualWindow,
    onScroll,
    measureItem,
    scrollToIndex
  }
}
