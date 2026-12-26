export type InlineRun =
  { kind: 'text'; text: string } | { kind: 'bold'; text: string } | { kind: 'code'; text: string }

export interface ActionChecklistItem {
  checked: boolean
  task: InlineRun[]
  owner: string | null
  dueDate: string | null
}

export type MarkdownBlock =
  | { kind: 'h2'; text: string }
  | { kind: 'h3'; text: string }
  | { kind: 'paragraph'; runs: InlineRun[] }
  | { kind: 'list'; ordered: boolean; items: InlineRun[][] }
  | { kind: 'checklist'; items: ActionChecklistItem[] }

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const TASK_ITEM_RE = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/
const UNORDERED_ITEM_RE = /^\s*[-*+•]\s+(.+)$/
const ORDERED_ITEM_RE = /^\s*\d+[.)]\s+(.+)$/
const ACTION_SECTION_RE = /^(?:action\s*items?|actions|next\s*steps|follow[- ]?ups?)$/i
const EMPTY_PLACEHOLDER_RE = /^(?:none(?:\s+recorded)?|n\/a)\.?\s*$/i
const DUE_MARKER_RE = /^(?:due|by)\b/i
const DATE_LIKE_RE =
  /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s*\d{4})?|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|eod|eow|next\s+\w+)$/i

/**
 * Parses inline `**bold**`, `__bold__`, and `` `code` `` into safe plain-text runs.
 * Never interprets HTML tags or links; all text stays literal for Vue `{{ }}` rendering.
 */
export function parseInlineRuns(input: string): InlineRun[] {
  const runs: InlineRun[] = []
  let i = 0
  let buffer = ''

  const flushText = (): void => {
    if (buffer) {
      runs.push({ kind: 'text', text: buffer })
      buffer = ''
    }
  }

  while (i < input.length) {
    const ch = input[i]
    const next = input[i + 1]

    if ((ch === '*' && next === '*') || (ch === '_' && next === '_')) {
      const marker = ch + next
      const close = input.indexOf(marker, i + 2)
      if (close > i + 2) {
        flushText()
        runs.push({ kind: 'bold', text: input.slice(i + 2, close) })
        i = close + 2
        continue
      }
    }

    if (ch === '`') {
      const close = input.indexOf('`', i + 1)
      if (close > i + 1) {
        flushText()
        runs.push({ kind: 'code', text: input.slice(i + 1, close) })
        i = close + 1
        continue
      }
    }

    buffer += ch
    i += 1
  }

  flushText()
  return runs.length > 0 ? runs : [{ kind: 'text', text: '' }]
}

/**
 * Extracts task text, optional owner, and optional due date from a single action item line.
 */
export function parseActionChecklistItem(rawText: string, checked = false): ActionChecklistItem {
  let working = rawText.trim()
  let owner: string | null = null
  let dueDate: string | null = null

  // Case 1: Leading bold owner prefix "**Priya**: Send budget (due Friday)"
  const leadingOwner = /^\*\*([^*]{1,80})\*\*\s*:\s+(.+)$/.exec(working)
  if (leadingOwner && leadingOwner[1] && leadingOwner[2]) {
    owner = leadingOwner[1].trim()
    working = leadingOwner[2].trim()
  }

  // Case 2: Trailing dash/em-dash metadata "Task — **Priya** — due Friday" or "Task (**Sam**) — due 2026-05-03"
  const dashDue = /^(.+?)\s+(?:—|–|-)\s+((?:due|by)\s+[^—–\n]{1,60})$/i.exec(working)
  if (!dueDate && dashDue && dashDue[1] && dashDue[2]) {
    working = dashDue[1].trim()
    dueDate = dashDue[2].trim()
  }

  const dashOwner = /^(.+?)\s+(?:—|–|-)\s+\*\*([^*]{1,80})\*\*(?:,\s*((?:due|by)\s+.+))?$/i.exec(
    working
  )
  if (!owner && dashOwner && dashOwner[1] && dashOwner[2]) {
    working = dashOwner[1].trim()
    owner = dashOwner[2].trim()
    if (!dueDate && dashOwner[3]) {
      dueDate = dashOwner[3].trim()
    }
  }

  // Case 3: Trailing parenthetical "(Priya, due Friday)", "(Priya)", "(due Friday)"
  const parenMatch = /^(.+?)\s*\(([^()]{1,120})\)\s*$/.exec(working)
  if (parenMatch && parenMatch[1] && parenMatch[2]) {
    const parsedMeta = parseOwnerAndDue(parenMatch[2], owner)
    if (parsedMeta.matched) {
      working = parenMatch[1].trim()
      owner = parsedMeta.owner ?? owner
      dueDate = parsedMeta.dueDate ?? dueDate
    }
  }

  return {
    checked,
    task: parseInlineRuns(working),
    owner: owner ? stripBoldMarkers(owner) : null,
    dueDate
  }
}

function parseOwnerAndDue(
  inside: string,
  existingOwner: string | null
): { matched: boolean; owner: string | null; dueDate: string | null } {
  const trimmed = inside.trim()
  if (!trimmed) return { matched: false, owner: null, dueDate: null }

  if (DUE_MARKER_RE.test(trimmed) || DATE_LIKE_RE.test(trimmed)) {
    return { matched: true, owner: null, dueDate: trimmed }
  }

  // Split "Owner, due Friday" or "Owner — by May 3" or "Owner - 2026-05-03"
  const splitMatch = /^([^,–—-]{1,80}?)\s*(?:,|—|–|-)\s*(.+)$/.exec(trimmed)
  if (splitMatch && splitMatch[1] && splitMatch[2]) {
    const left = stripBoldMarkers(splitMatch[1].trim())
    const right = splitMatch[2].trim()
    if (DUE_MARKER_RE.test(right) || DATE_LIKE_RE.test(right)) {
      return { matched: true, owner: existingOwner ? null : left, dueDate: right }
    }
  }

  // If no existing owner, treat short parenthetical as owner name (standard minutesToMarkdown format).
  if (!existingOwner && trimmed.length <= 60) {
    return { matched: true, owner: stripBoldMarkers(trimmed), dueDate: null }
  }

  return { matched: false, owner: null, dueDate: null }
}

function stripBoldMarkers(text: string): string {
  return text.replace(/^\*\*|\*\*$/g, '').trim()
}

/**
 * Safely parses `summary.md` into typed Vue-renderable blocks without ever producing HTML.
 */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let inActionSection = false
  let paragraphLines: string[] = []
  let listState: { ordered: boolean; items: InlineRun[][] } | null = null
  let checklistItems: ActionChecklistItem[] | null = null

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return
    blocks.push({ kind: 'paragraph', runs: parseInlineRuns(paragraphLines.join(' ')) })
    paragraphLines = []
  }

  const flushList = (): void => {
    if (!listState) return
    blocks.push({ kind: 'list', ordered: listState.ordered, items: listState.items })
    listState = null
  }

  const flushChecklist = (): void => {
    if (!checklistItems) return
    blocks.push({ kind: 'checklist', items: checklistItems })
    checklistItems = null
  }

  const flushAll = (): void => {
    flushParagraph()
    flushList()
    flushChecklist()
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (!line.trim()) {
      flushAll()
      continue
    }

    const heading = HEADING_RE.exec(line.trim())
    if (heading && heading[1] && heading[2]) {
      flushAll()
      const level = heading[1].length
      const text = heading[2].trim()
      inActionSection = ACTION_SECTION_RE.test(text)
      blocks.push({ kind: level <= 2 ? 'h2' : 'h3', text })
      continue
    }

    const taskItem = TASK_ITEM_RE.exec(line)
    if (taskItem && taskItem[1] && taskItem[2]) {
      flushParagraph()
      flushList()
      checklistItems ??= []
      checklistItems.push(parseActionChecklistItem(taskItem[2], taskItem[1].toLowerCase() === 'x'))
      continue
    }

    const unordered = UNORDERED_ITEM_RE.exec(line)
    if (unordered && unordered[1]) {
      const content = unordered[1].trim()
      if (inActionSection && !EMPTY_PLACEHOLDER_RE.test(content)) {
        flushParagraph()
        flushList()
        checklistItems ??= []
        checklistItems.push(parseActionChecklistItem(content, false))
      } else {
        flushParagraph()
        flushChecklist()
        if (!listState || listState.ordered) {
          flushList()
          listState = { ordered: false, items: [] }
        }
        listState.items.push(parseInlineRuns(content))
      }
      continue
    }

    const ordered = ORDERED_ITEM_RE.exec(line)
    if (ordered && ordered[1]) {
      flushParagraph()
      flushChecklist()
      if (!listState || !listState.ordered) {
        flushList()
        listState = { ordered: true, items: [] }
      }
      listState.items.push(parseInlineRuns(ordered[1].trim()))
      continue
    }

    flushList()
    flushChecklist()
    paragraphLines.push(line.trim())
  }

  flushAll()
  return blocks
}
