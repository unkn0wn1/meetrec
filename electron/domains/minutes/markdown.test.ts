import { describe, expect, it, vi } from 'vitest'
import {
  completeJsonWithRetry,
  minutesPrompt,
  minutesToMarkdown,
  parseMinutesJson,
  topicFromMarkdown
} from './markdown'

describe('minutes markdown', () => {
  it('renders overview, topic, decisions, and action items', () => {
    const markdown = minutesToMarkdown({
      overview: 'We agreed to ship the library.',
      topic: 'Library review',
      decisions: ['Keep files local.'],
      actions: [{ text: 'Write the README', owner: 'Spencer' }]
    })
    expect(markdown).toContain('## Overview')
    expect(markdown).toContain('## Action items')
    expect(markdown).toContain('- Write the README (Spencer)')
    expect(topicFromMarkdown(markdown)).toBe('Library review')
  })

  it('parses a JSON object wrapped in extra prose', () => {
    const draft = parseMinutesJson(
      'Here you go:\n{"overview":"Short.","topic":"Standup","decisions":[],"actions":[{"text":"Ship it","owner":null}]}'
    )
    expect(draft?.topic).toBe('Standup')
    expect(draft?.actions[0]?.text).toBe('Ship it')
  })

  it('strips markdown json code fences cleanly before parsing', () => {
    const raw = [
      'Sure! Here are the minutes:',
      '```json',
      '{',
      '  "overview": "Alice and Bob finalized the release.",',
      '  "topic": "Release sync",',
      '  "decisions": ["Ship Windows installer first."],',
      '  "actions": [{"text": "Verify signing", "owner": "Bob"}]',
      '}',
      '```',
      'Let me know if you need {anything else}.'
    ].join('\n')

    const draft = parseMinutesJson(raw)
    expect(draft).toEqual({
      overview: 'Alice and Bob finalized the release.',
      topic: 'Release sync',
      decisions: ['Ship Windows installer first.'],
      actions: [{ text: 'Verify signing', owner: 'Bob' }]
    })
  })

  it('tolerates minor structural variants like summary, title, actionItems, and object decisions', () => {
    const draft = parseMinutesJson(
      JSON.stringify({
        summary: 'Aligned on Q4 deliverables.',
        title: 'Q4 planning',
        decisions: [{ decision: 'Freeze schema on Friday', owner: 'Alice' }],
        actionItems: [
          { task: 'Draft migration guide', assignee: 'Carol' },
          'Update release checklist'
        ]
      })
    )

    expect(draft).toEqual({
      overview: 'Aligned on Q4 deliverables.',
      topic: 'Q4 planning',
      decisions: ['Freeze schema on Friday (Alice)'],
      actions: [
        { text: 'Draft migration guide', owner: 'Carol' },
        { text: 'Update release checklist', owner: null }
      ]
    })
  })

  it('extracts the first balanced JSON object even when trailing prose contains braces', () => {
    const raw =
      '{"overview":"Concise.","topic":"Sync","decisions":[],"actions":[]}\nNote: {ignore me}'
    expect(parseMinutesJson(raw)?.topic).toBe('Sync')
  })

  it('rejects text that is not minutes JSON', () => {
    expect(parseMinutesJson('no json here')).toBeNull()
  })

  it('builds a speaker-attributed minutes prompt', () => {
    const prompt = minutesPrompt('[00:00:05] Alice: Ship v1.', ['Alice (Speaker 1)'])
    expect(prompt).toContain('[00:00:05] Alice: Ship v1.')
    expect(prompt).toContain('Alice (Speaker 1)')
    expect(prompt).toContain('exact speaker names')
  })

  it('performs one bounded corrective retry on JSON parse failure', async () => {
    const completeChat = vi
      .fn()
      .mockResolvedValueOnce('Sorry, here is a bullet list instead of JSON.')
      .mockResolvedValueOnce(
        JSON.stringify({
          overview: 'Recovered after retry.',
          topic: 'Retry test',
          decisions: [],
          actions: []
        })
      )

    const draft = await completeJsonWithRetry({
      completeChat,
      userPrompt: 'Summarize',
      parse: parseMinutesJson,
      errorMessage: 'The summary model did not return minutes JSON.'
    })

    expect(draft.topic).toBe('Retry test')
    expect(completeChat).toHaveBeenCalledTimes(2)
    expect(completeChat.mock.calls[1]?.[0]?.at(-1)?.content).toContain('valid JSON')
  })

  it('fails cleanly after one corrective retry when both attempts return invalid JSON', async () => {
    const completeChat = vi
      .fn()
      .mockResolvedValueOnce('not json 1')
      .mockResolvedValueOnce('not json 2')

    await expect(
      completeJsonWithRetry({
        completeChat,
        userPrompt: 'Summarize',
        parse: parseMinutesJson,
        errorMessage: 'The summary model did not return minutes JSON.'
      })
    ).rejects.toThrow('The summary model did not return minutes JSON.')
    expect(completeChat).toHaveBeenCalledTimes(2)
  })
})
