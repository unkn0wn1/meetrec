import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseActionChecklistItem, parseInlineRuns, parseMarkdownBlocks } from './markdown-blocks'

describe('parseMarkdownBlocks (safe structured renderer)', () => {
  it('parses standard meeting summary sections into typed blocks', () => {
    const md = [
      '## Overview',
      '',
      'Reviewed **Q3 budget** and shelter capacity.',
      '',
      '## Decisions',
      '',
      '- Approve clinic expansion',
      '- Keep weekly triage calls',
      '',
      '## Action items',
      '',
      '- Send revised budget to board (Priya, due Friday)',
      '- Confirm vaccine delivery (Alex)',
      '- [x] Publish updated roster (**Sam**) — due 2026-05-03'
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks.map((b) => b.kind)).toEqual(['h2', 'paragraph', 'h2', 'list', 'h2', 'checklist'])

    const overview = blocks[1]
    expect(overview).toEqual({
      kind: 'paragraph',
      runs: [
        { kind: 'text', text: 'Reviewed ' },
        { kind: 'bold', text: 'Q3 budget' },
        { kind: 'text', text: ' and shelter capacity.' }
      ]
    })

    const checklist = blocks[5]
    expect(checklist?.kind).toBe('checklist')
    if (checklist?.kind === 'checklist') {
      expect(checklist.items).toHaveLength(3)
      expect(checklist.items[0]).toEqual({
        checked: false,
        task: [{ kind: 'text', text: 'Send revised budget to board' }],
        owner: 'Priya',
        dueDate: 'due Friday'
      })
      expect(checklist.items[1]).toEqual({
        checked: false,
        task: [{ kind: 'text', text: 'Confirm vaccine delivery' }],
        owner: 'Alex',
        dueDate: null
      })
      expect(checklist.items[2]).toEqual({
        checked: true,
        task: [{ kind: 'text', text: 'Publish updated roster' }],
        owner: 'Sam',
        dueDate: 'due 2026-05-03'
      })
    }
  })

  it('keeps placeholder "None recorded." under Action items as a regular list, not a fake checkbox', () => {
    const blocks = parseMarkdownBlocks('## Action items\n\n- None recorded.\n')
    expect(blocks).toEqual([
      { kind: 'h2', text: 'Action items' },
      { kind: 'list', ordered: false, items: [[{ kind: 'text', text: 'None recorded.' }]] }
    ])
  })

  it('treats XSS payloads strictly as inert plain text runs', () => {
    const xss = [
      '## Overview',
      '',
      '<script>alert("xss")</script> and <img src=x onerror=alert(1)>',
      '',
      '## Action items',
      '',
      '- Click [bad](javascript:alert(1)) (<svg onload=alert(2)>)'
    ].join('\n')

    const blocks = parseMarkdownBlocks(xss)
    const para = blocks[1]
    expect(para?.kind).toBe('paragraph')
    if (para?.kind === 'paragraph') {
      expect(para.runs).toEqual([
        {
          kind: 'text',
          text: '<script>alert("xss")</script> and <img src=x onerror=alert(1)>'
        }
      ])
    }

    const runs = parseInlineRuns('**<img src=x onerror=alert(1)>**')
    expect(runs).toEqual([{ kind: 'bold', text: '<img src=x onerror=alert(1)>' }])

    const action = parseActionChecklistItem('**Priya**: File report (due Monday)')
    expect(action.owner).toBe('Priya')
    expect(action.dueDate).toBe('due Monday')
  })

  it('never uses v-html in SummaryPanel.vue or TranscriptPanel.vue', () => {
    const summarySrc = readFileSync(resolve('src/components/SummaryPanel.vue'), 'utf8')
    const transcriptSrc = readFileSync(resolve('src/components/TranscriptPanel.vue'), 'utf8')
    expect(summarySrc).not.toContain('v-html')
    expect(transcriptSrc).not.toContain('v-html')
  })
})
