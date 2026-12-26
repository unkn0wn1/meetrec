export interface VirtualItemPosition {
  index: number
  top: number
  height: number
}

export interface VirtualWindow {
  startIndex: number
  endIndex: number
  totalHeight: number
  offsetTop: number
  items: VirtualItemPosition[]
}

export interface VirtualWindowInput {
  count: number
  scrollTop: number
  viewportHeight: number
  estimatedHeight: number
  measuredHeights: ReadonlyMap<number, number>
  overscan: number
}

export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const { count, estimatedHeight, measuredHeights, overscan } = input
  if (count <= 0) {
    return { startIndex: 0, endIndex: -1, totalHeight: 0, offsetTop: 0, items: [] }
  }

  const scrollTop = Math.max(0, input.scrollTop)
  const viewportHeight = Math.max(1, input.viewportHeight)
  const viewportBottom = scrollTop + viewportHeight

  const tops = new Array<number>(count)
  const heights = new Array<number>(count)
  let totalHeight = 0
  let firstVisible = -1
  let lastVisible = count - 1

  for (let i = 0; i < count; i += 1) {
    const h = measuredHeights.get(i) ?? estimatedHeight
    tops[i] = totalHeight
    heights[i] = h
    const bottom = totalHeight + h
    if (firstVisible === -1 && bottom >= scrollTop) {
      firstVisible = i
    }
    if (totalHeight <= viewportBottom) {
      lastVisible = i
    }
    totalHeight = bottom
  }

  if (firstVisible === -1) firstVisible = count - 1

  const startIndex = Math.max(0, firstVisible - overscan)
  const endIndex = Math.min(count - 1, Math.max(firstVisible, lastVisible) + overscan)
  const items: VirtualItemPosition[] = []
  for (let i = startIndex; i <= endIndex; i += 1) {
    items.push({ index: i, top: tops[i] ?? 0, height: heights[i] ?? estimatedHeight })
  }

  return {
    startIndex,
    endIndex,
    totalHeight,
    offsetTop: tops[startIndex] ?? 0,
    items
  }
}

export function computeScrollTopForIndex(input: {
  index: number
  count: number
  viewportHeight: number
  estimatedHeight: number
  measuredHeights: ReadonlyMap<number, number>
}): number {
  const { count, estimatedHeight, measuredHeights, viewportHeight } = input
  if (count <= 0) return 0
  const target = Math.min(Math.max(0, input.index), count - 1)
  let top = 0
  for (let i = 0; i < target; i += 1) {
    top += measuredHeights.get(i) ?? estimatedHeight
  }
  const itemHeight = measuredHeights.get(target) ?? estimatedHeight
  const centered = top - Math.max(0, (viewportHeight - itemHeight) / 2)
  return Math.max(0, Math.round(centered))
}
