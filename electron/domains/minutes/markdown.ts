export interface ActionItem {
  text: string
  owner: string | null
}

export interface MinutesDraft {
  overview: string
  topic: string
  decisions: string[]
  actions: ActionItem[]
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type CompleteChatFn = (
  messages: ChatMessage[],
  options?: { jsonMode?: boolean }
) => Promise<string>

export const MINUTES_SYSTEM_PROMPT =
  'You extract meeting minutes. Reply with a single JSON object and nothing else.'

export const JSON_CORRECTION_PROMPT =
  'Your previous response was not valid JSON matching the required schema. Reply with a single valid JSON object only, with no markdown code fences and no surrounding prose.'

const HEADINGS = ['## Overview', '## Topic', '## Decisions', '## Action items'] as const
const FENCED_BLOCK_RE = /```(?:json)?\s*\r?\n?([\s\S]*?)```/gi

export function minutesToMarkdown(draft: MinutesDraft): string {
  const decisions =
    draft.decisions.length === 0
      ? '- None recorded.'
      : draft.decisions.map((item) => `- ${item}`).join('\n')
  const actions =
    draft.actions.length === 0
      ? '- None recorded.'
      : draft.actions
          .map((item) => (item.owner ? `- ${item.text} (${item.owner})` : `- ${item.text}`))
          .join('\n')
  return [
    HEADINGS[0],
    '',
    draft.overview.trim() || 'No overview.',
    '',
    HEADINGS[1],
    '',
    draft.topic.trim() || 'Untitled meeting',
    '',
    HEADINGS[2],
    '',
    decisions,
    '',
    HEADINGS[3],
    '',
    actions,
    ''
  ].join('\n')
}

export function topicFromMarkdown(markdown: string): string | null {
  const match = /## Topic\s*\n+([^\n#].*)/.exec(markdown)
  const topic = match?.[1]?.trim()
  if (!topic || topic === 'Untitled meeting') return topic || null
  return topic
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const fencedCandidates: string[] = []
  for (const match of trimmed.matchAll(FENCED_BLOCK_RE)) {
    const inner = match[1]?.trim()
    if (inner) fencedCandidates.push(inner)
  }

  for (const candidate of fencedCandidates) {
    const parsed = parseObjectCandidate(candidate)
    if (parsed) return parsed
  }

  const stripped = stripOuterCodeFences(trimmed)
  return parseObjectCandidate(stripped)
}

export function parseMinutesJson(raw: string): MinutesDraft | null {
  const record = extractJsonObject(raw)
  if (!record) return null
  const overview = firstNonEmptyString(record.overview, record.summary)
  const topic = firstNonEmptyString(record.topic, record.title)
  if (!overview && !topic) return null
  const decisions = Array.isArray(record.decisions) ? record.decisions.flatMap(parseDecision) : []
  const rawActions = firstArray(record.actions, record.actionItems, record.action_items)
  const actions = rawActions.flatMap(parseAction)
  return {
    overview: overview || 'No overview.',
    topic: topic || 'Untitled meeting',
    decisions,
    actions
  }
}

export function parseAction(value: unknown): ActionItem[] {
  if (typeof value === 'string' && value.trim()) return [{ text: value.trim(), owner: null }]
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  const text = firstNonEmptyString(
    record.text,
    record.task,
    record.item,
    record.action,
    record.description
  )
  if (!text) return []
  const owner = firstNonEmptyString(record.owner, record.assignee, record.speaker) || null
  return [{ text, owner }]
}

export function parseDecision(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  const text = firstNonEmptyString(record.text, record.decision, record.summary)
  if (!text) return []
  const owner = firstNonEmptyString(record.owner, record.speaker)
  return [owner && !text.includes(owner) ? `${text} (${owner})` : text]
}

export async function completeJsonWithRetry<T>(input: {
  completeChat: CompleteChatFn
  systemPrompt?: string
  userPrompt: string
  parse: (raw: string) => T | null
  errorMessage: string
  jsonMode?: boolean
}): Promise<T> {
  const jsonMode = input.jsonMode ?? true
  const baseMessages: ChatMessage[] = [
    { role: 'system', content: input.systemPrompt ?? MINUTES_SYSTEM_PROMPT },
    { role: 'user', content: input.userPrompt }
  ]

  const firstRaw = await input.completeChat(baseMessages, { jsonMode })
  const firstParsed = input.parse(firstRaw)
  if (firstParsed !== null) return firstParsed

  const retryMessages: ChatMessage[] = [...baseMessages]
  if (firstRaw.trim()) {
    retryMessages.push({ role: 'assistant', content: firstRaw })
  }
  retryMessages.push({ role: 'user', content: JSON_CORRECTION_PROMPT })

  const secondRaw = await input.completeChat(retryMessages, { jsonMode })
  const secondParsed = input.parse(secondRaw)
  if (secondParsed !== null) return secondParsed

  throw new Error(input.errorMessage)
}

export function minutesPrompt(attributedTranscript: string, speakerLines: string[]): string {
  const speakers = speakerLines.length ? speakerLines.join('\n') : 'Speakers were not labeled.'
  return [
    'You write meeting minutes from a speaker-attributed timestamped transcript.',
    'Reply with JSON only. No markdown fences.',
    'Shape: {"overview": string, "topic": string, "decisions": string[], "actions": [{"text": string, "owner": string | null}]}',
    'overview is 2-4 sentences. topic is a short title. decisions and actions may be empty arrays.',
    'Use the exact speaker names shown on each transcript turn to attribute decisions and action item owners.',
    'Do not invent attendees who are not in the transcript.',
    '',
    'Speakers:',
    speakers,
    '',
    'Transcript:',
    attributedTranscript
  ].join('\n')
}

function stripOuterCodeFences(text: string): string {
  return text
    .replace(/^\s*```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?\s*```\s*$/, '')
    .trim()
}

function parseObjectCandidate(text: string): Record<string, unknown> | null {
  const direct = tryParsePlainObject(text)
  if (direct) return direct

  const balanced = extractBalancedObjectSlice(text)
  if (balanced) {
    const parsed = tryParsePlainObject(balanced)
    if (parsed) return parsed
  }

  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return tryParsePlainObject(text.slice(start, end + 1))
  }

  return null
}

function extractBalancedObjectSlice(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return text.slice(start, i + 1)
      }
    }
  }
  return null
}

function tryParsePlainObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as Record<string, unknown>
  } catch {
    return null
  }
}

export function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function firstArray(...values: unknown[]): unknown[] {
  for (const value of values) {
    if (Array.isArray(value)) return value
  }
  return []
}
