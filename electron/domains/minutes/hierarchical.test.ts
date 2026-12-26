import { describe, expect, it, vi } from 'vitest'
import { buildAttributedTurns, type TranscriptLike } from './format-turns'
import type { CompleteChatFn } from './markdown'
import {
  SECTION_MAX_TOKENS,
  SINGLE_SHOT_MAX_TOKENS,
  estimateTokens,
  parseSectionSummaryJson,
  splitTurnsIntoSections,
  summarizeTranscript
} from './hierarchical'

function buildLongThreeHourTranscript(): TranscriptLike {
  const speakers = [
    { id: 'speaker-1', label: 'Speaker 1' },
    { id: 'speaker-2', label: 'Speaker 2' },
    { id: 'speaker-3', label: 'Speaker 3' }
  ]
  const filler =
    'We reviewed telemetry latency, audio segment recovery, and release rollout milestones across Linux and Windows environments in detail.'
  const segments = []
  // 300 turns * ~100 words (~30,000 words) spanning 3 hours (0s .. 10,800s)
  for (let i = 0; i < 300; i += 1) {
    const speaker = speakers[i % speakers.length]!
    const start = i * 36
    const end = start + 30
    let special = ''
    if (i === 5) {
      special = ' DECISION_EARLY: Adopt rolling MP3 segments. ACTION_EARLY: Alice will update docs.'
    } else if (i === 150) {
      special = ' DECISION_MID: Enforce strict JSON mode. ACTION_MID: Bob will add fallback tests.'
    } else if (i === 295) {
      special =
        ' DECISION_LATE: Ship Phase 1 release Friday. ACTION_LATE: Carol will cut the v0.2 tag.'
    }
    const text = `${filler} ${filler} ${filler} ${filler} ${filler}${special}`
    segments.push({
      speakerId: speaker.id,
      speakerLabel: speaker.label,
      start,
      end,
      text
    })
  }
  return {
    text: segments.map((s) => s.text).join(' '),
    durationSec: 10_800,
    segments
  }
}

describe('hierarchical summarization', () => {
  it('estimates tokens conservatively using ceil(length / 3.5)', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('1234567')).toBe(2)
    expect(estimateTokens('12345678')).toBe(3)
  })

  it('uses the single-shot fast path for meetings at or below 14,000 estimated tokens', async () => {
    const transcript: TranscriptLike = {
      text: 'Short meeting text.',
      segments: [
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 12,
          end: 20,
          text: 'Let us ship the Linux AppImage this week.'
        },
        {
          speakerId: 'speaker-2',
          speakerLabel: 'Speaker 2',
          start: 22,
          end: 30,
          text: 'I will run the smoke tests tomorrow.'
        }
      ]
    }
    const completeChat = vi.fn<CompleteChatFn>(async (messages) => {
      const userPrompt = messages.find((m) => m.role === 'user')?.content ?? ''
      expect(userPrompt).toContain('[00:00:12] Alice: Let us ship the Linux AppImage this week.')
      expect(userPrompt).toContain('[00:00:22] Bob: I will run the smoke tests tomorrow.')
      return JSON.stringify({
        overview: 'Alice and Bob aligned on shipping the Linux AppImage.',
        topic: 'Release sync',
        decisions: ['Ship the Linux AppImage this week.'],
        actions: [{ text: 'Run smoke tests tomorrow', owner: 'Bob' }]
      })
    })

    const stages: Array<[string, string | undefined]> = []
    const result = await summarizeTranscript({
      transcript,
      speakerNames: { 'speaker-1': 'Alice', 'speaker-2': 'Bob' },
      completeChat,
      onStage: (stage, message) => stages.push([stage, message])
    })

    expect(result.mode).toBe('single-shot')
    expect(result.sectionsCount).toBe(1)
    expect(completeChat).toHaveBeenCalledTimes(1)
    expect(stages).toEqual([['waiting', undefined]])
    expect(result.draft.actions).toEqual([{ text: 'Run smoke tests tomorrow', owner: 'Bob' }])
  })

  it('triggers hierarchical map-reduce for a 30k-word 3-hour transcript and preserves decisions/actions across all sections', async () => {
    const transcript = buildLongThreeHourTranscript()
    const speakerNames = [
      { id: 'speaker-1', label: 'Speaker 1', name: 'Alice' },
      { id: 'speaker-2', label: 'Speaker 2', name: 'Bob' },
      { id: 'speaker-3', label: 'Speaker 3', name: 'Carol' }
    ]

    const turns = buildAttributedTurns(transcript, speakerNames)
    const sections = splitTurnsIntoSections(turns, SECTION_MAX_TOKENS)
    expect(estimateTokens(transcript.text)).toBeGreaterThan(SINGLE_SHOT_MAX_TOKENS)
    expect(sections.length).toBeGreaterThanOrEqual(4)

    for (const section of sections) {
      expect(section.estimatedTokens).toBeLessThanOrEqual(SECTION_MAX_TOKENS)
      expect(section.timeRange).toMatch(/^\[\d{2}:\d{2}:\d{2}–\d{2}:\d{2}:\d{2}\]$/)
      for (const line of section.text.split('\n')) {
        expect(line).toMatch(/^\[\d{2}:\d{2}:\d{2}\] (Alice|Bob|Carol): /)
      }
    }
    expect(sections[0]?.timeRange.startsWith('[00:00:00–')).toBe(true)
    expect(sections.at(-1)?.timeRange.endsWith('02:59:54]')).toBe(true)

    const mapPrompts: string[] = []
    let reducePrompt = ''
    const stages: Array<[string, string | undefined]> = []

    const completeChat = vi.fn<CompleteChatFn>(async (messages) => {
      const userPrompt = messages.find((m) => m.role === 'user')?.content ?? ''
      if (userPrompt.includes('Chronological section summaries:')) {
        reducePrompt = userPrompt
        const decisions: string[] = []
        const actions: Array<{ text: string; owner: string | null }> = []
        if (userPrompt.includes('Adopt rolling MP3 segments')) {
          decisions.push('Adopt rolling MP3 segments.')
          actions.push({ text: 'Update docs', owner: 'Alice' })
        }
        if (userPrompt.includes('Enforce strict JSON mode')) {
          decisions.push('Enforce strict JSON mode.')
          actions.push({ text: 'Add fallback tests', owner: 'Bob' })
        }
        if (userPrompt.includes('Ship Phase 1 release Friday')) {
          decisions.push('Ship Phase 1 release Friday.')
          actions.push({ text: 'Cut the v0.2 tag', owner: 'Carol' })
        }
        return JSON.stringify({
          overview: 'Full 3-hour engineering review covering capture, JSON mode, and release.',
          topic: 'Phase 1 Engineering Review',
          decisions,
          actions
        })
      }

      mapPrompts.push(userPrompt)
      const rangeMatch = /Transcript section (\[[^\]]+\]):/.exec(userPrompt)
      const timeRange = rangeMatch?.[1] ?? '[00:00:00–00:00:00]'
      const decisions: string[] = []
      const actionItems: Array<{ text: string; owner: string | null; speaker: string | null }> = []
      if (userPrompt.includes('DECISION_EARLY')) {
        decisions.push('Adopt rolling MP3 segments.')
        actionItems.push({ text: 'Update docs', owner: 'Alice', speaker: 'Carol' })
      }
      if (userPrompt.includes('DECISION_MID')) {
        decisions.push('Enforce strict JSON mode.')
        actionItems.push({ text: 'Add fallback tests', owner: 'Bob', speaker: 'Alice' })
      }
      if (userPrompt.includes('DECISION_LATE')) {
        decisions.push('Ship Phase 1 release Friday.')
        actionItems.push({ text: 'Cut the v0.2 tag', owner: 'Carol', speaker: 'Bob' })
      }
      return JSON.stringify({
        timeRange,
        sectionOverview: `Covered engineering items in ${timeRange}.`,
        keyPoints: ['Reviewed latency and reliability milestones.'],
        decisions,
        actionItems,
        openQuestions: []
      })
    })

    const result = await summarizeTranscript({
      transcript,
      speakerNames,
      completeChat,
      onStage: (stage, message) => stages.push([stage, message])
    })

    expect(result.mode).toBe('map-reduce')
    expect(result.sectionsCount).toBe(sections.length)
    expect(mapPrompts).toHaveLength(sections.length)
    expect(completeChat).toHaveBeenCalledTimes(sections.length + 1)
    expect(reducePrompt).toContain(sections[0]!.timeRange)
    expect(reducePrompt).toContain(sections.at(-1)!.timeRange)
    expect(result.draft.decisions).toEqual([
      'Adopt rolling MP3 segments.',
      'Enforce strict JSON mode.',
      'Ship Phase 1 release Friday.'
    ])
    expect(result.draft.actions).toEqual([
      { text: 'Update docs', owner: 'Alice' },
      { text: 'Add fallback tests', owner: 'Bob' },
      { text: 'Cut the v0.2 tag', owner: 'Carol' }
    ])
    expect(stages[0]).toEqual(['waiting', `Summarizing section 1 of ${sections.length}`])
    expect(stages.at(-1)).toEqual(['waiting', 'Synthesizing final minutes'])
  })

  it('safely splits a pathological single turn exceeding the section budget while preserving speaker prefix', () => {
    const sentence =
      'Alice explained the distributed storage architecture and crash recovery invariants clearly.'
    const hugeText = Array.from({ length: 20 }, () => sentence).join(' ')
    const sections = splitTurnsIntoSections(
      [
        {
          speakerId: 'speaker-1',
          speakerName: 'Alice',
          startSec: 125,
          endSec: 400,
          text: hugeText
        }
      ],
      120
    )

    expect(sections.length).toBeGreaterThan(2)
    for (const section of sections) {
      expect(section.estimatedTokens).toBeLessThanOrEqual(120)
      expect(section.text.startsWith('[00:02:05] Alice: ')).toBe(true)
    }
    const reconstructed = sections
      .map((section) => section.text.replace(/^\[00:02:05\] Alice: /, ''))
      .join(' ')
    expect(reconstructed).toBe(hugeText)
  })

  it('parses fenced section summary JSON and retries once on invalid section JSON', async () => {
    const parsed = parseSectionSummaryJson(
      '```json\n{"sectionOverview":"Discussed roadmap.","keyPoints":["Q4"],"decisions":[],"actionItems":[],"openQuestions":[]}\n```',
      '[00:00:00–00:20:00]'
    )
    expect(parsed?.timeRange).toBe('[00:00:00–00:20:00]')
    expect(parsed?.sectionOverview).toBe('Discussed roadmap.')

    let calls = 0
    const transcript: TranscriptLike = {
      text: 'word '.repeat(200),
      segments: [
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 0,
          end: 10,
          text: 'a '.repeat(60)
        },
        {
          speakerId: 'speaker-2',
          speakerLabel: 'Speaker 2',
          start: 15,
          end: 25,
          text: 'b '.repeat(60)
        }
      ]
    }
    const result = await summarizeTranscript({
      transcript,
      singleShotMaxTokens: 30,
      sectionMaxTokens: 45,
      completeChat: async (messages) => {
        calls += 1
        const userPrompt = messages.find((m) => m.role === 'user')?.content ?? ''
        if (calls === 1) return 'not valid json'
        if (userPrompt.includes('Chronological section summaries:')) {
          return JSON.stringify({
            overview: 'Synthesized after section retry.',
            topic: 'Retry map-reduce',
            decisions: ['Recovered'],
            actions: []
          })
        }
        return JSON.stringify({
          timeRange: '[00:00:00–00:00:10]',
          sectionOverview: 'Recovered section.',
          keyPoints: [],
          decisions: ['Recovered'],
          actionItems: [],
          openQuestions: []
        })
      }
    })

    expect(result.mode).toBe('map-reduce')
    expect(result.draft.topic).toBe('Retry map-reduce')
    expect(calls).toBe(4) // section 1 fail + section 1 retry + section 2 + reduce
  })
})
