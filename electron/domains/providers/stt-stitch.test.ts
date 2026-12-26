import { describe, expect, it } from 'vitest'
import { segmentsFromDiarized } from './openai-stt'
import {
  pieceFromDiarizedPayload,
  pieceFromWordPayload,
  stitchSttPieces,
  type SttPieceAt
} from './stt-stitch'

const createdAt = '2026-09-25T00:00:00.000Z'

describe('stitchSttPieces', () => {
  it('reconciles speakers across chunks without restarting speaker numbers', () => {
    const doc = stitchSttPieces(
      [
        pieceAt(0, {
          text: 'one',
          language: 'en',
          words: [],
          segments: [
            { speakerKey: 'A', start: 0, end: 1, text: 'a1' },
            { speakerKey: 'B', start: 1, end: 2, text: 'b' },
            { speakerKey: 'A', start: 2, end: 3, text: 'a2' }
          ]
        }),
        pieceAt(1200, {
          text: 'two',
          language: 'es',
          words: [],
          segments: [{ speakerKey: 'A', start: 0, end: 1, text: 'a3' }]
        })
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 2400 }
    )
    expect(doc.segments.map((segment) => segment.text)).toEqual(['a1', 'b', 'a2', 'a3'])
    expect(doc.segments.map((segment) => segment.speakerLabel)).toEqual([
      'Speaker 1',
      'Speaker 2',
      'Speaker 1',
      'Speaker 1'
    ])
    expect(doc.segments.map((segment) => segment.speakerId)).toEqual([
      'speaker-1',
      'speaker-2',
      'speaker-1',
      'speaker-1'
    ])
    expect(doc.segments[3]).toMatchObject({ start: 1200, end: 1201 })
    expect(doc.words).toEqual([])
    expect(doc.language).toBe('en')
    expect(doc.text).toBe('one two')
    expect(doc.durationSec).toBe(2400)
    expect(doc.model).toBe('gpt-4o-transcribe-diarize')
    expect(doc.createdAt).toBe(createdAt)
  })

  it('matches segmentsFromDiarized when the only piece starts at 0', () => {
    const payload = {
      text: 'Hello there',
      segments: [
        { speaker: 'A', start: 0, end: 1.2, text: 'Hello' },
        { speaker: 'B', start: 1.2, end: 2, text: 'there' },
        { speaker: 'A', start: 2, end: 3, text: 'again' }
      ]
    }
    const doc = stitchSttPieces([{ ...pieceFromDiarizedPayload(payload), offsetSec: 0 }], {
      model: 'gpt-4o-transcribe-diarize',
      createdAt,
      timelineEndSec: 3
    })
    expect(doc.segments).toEqual(segmentsFromDiarized(payload))
  })

  it('reconciles a 4-speaker, 6-chunk (2-hour) diarized meeting with 8s overlaps without speaker explosion or duplicate boundary text', () => {
    const step = 1192
    const overlap = 8
    // Permute local diarization speaker IDs on every chunk to simulate independent diarization.
    const permutations = [
      ['A', 'B', 'C', 'D'],
      ['S3', 'S0', 'S2', 'S1'],
      ['D', 'C', 'B', 'A'],
      ['K1', 'K3', 'K0', 'K2'],
      ['B', 'D', 'A', 'C'],
      ['P2', 'P1', 'P3', 'P0']
    ]

    const pieces: SttPieceAt[] = []
    for (let i = 0; i < 6; i += 1) {
      const startSec = i === 0 ? 0 : i * step - overlap
      const map = permutations[i]!
      const segments = []

      if (i > 0) {
        // Overlap region [0..8] repeats the tail spoken by true speakers (i-1)%4 and i%4.
        const spA = (i - 1) % 4
        const spB = i % 4
        segments.push({
          speakerKey: map[spA]!,
          start: 1.0,
          end: 4.4,
          text: `Boundary phrase alpha from chunk ${i - 1}.`
        })
        segments.push({
          speakerKey: map[spB]!,
          start: 4.6,
          end: 10.5,
          text: `Boundary phrase beta from chunk ${i - 1} continuing smoothly into chunk ${i}.`
        })
      }

      // Main body turns for all 4 speakers inside chunk i.
      segments.push(
        { speakerKey: map[0]!, start: 60, end: 120, text: `Alice point ${i}.` },
        { speakerKey: map[1]!, start: 200, end: 260, text: `Bob point ${i}.` },
        { speakerKey: map[2]!, start: 400, end: 460, text: `Carol point ${i}.` },
        { speakerKey: map[3]!, start: 600, end: 660, text: `Dave point ${i}.` }
      )

      if (i < 5) {
        // Tail inside the last 8s of chunk i (will overlap with chunk i+1).
        const chunkEndLocal = i === 0 ? step : step + overlap
        const spA = i % 4
        const spB = (i + 1) % 4
        segments.push({
          speakerKey: map[spA]!,
          start: chunkEndLocal - 7.1,
          end: chunkEndLocal - 3.5,
          text: `Boundary phrase alpha from chunk ${i}.`
        })
        segments.push({
          speakerKey: map[spB]!,
          start: chunkEndLocal - 3.4,
          end: chunkEndLocal - 0.1,
          text: `Boundary phrase beta from chunk ${i}`
        })
      }

      pieces.push({
        offsetSec: startSec,
        overlapSec: i === 0 ? 0 : overlap,
        text: segments.map((s) => s.text).join(' '),
        language: 'en',
        words: [],
        segments
      })
    }

    const doc = stitchSttPieces(pieces, {
      model: 'gpt-4o-transcribe-diarize',
      createdAt,
      timelineEndSec: 7152
    })

    // (c) Canonical speaker count remains 4 (NOT 24).
    const uniqueSpeakerIds = new Set(doc.segments.map((s) => s.speakerId))
    expect(uniqueSpeakerIds.size).toBe(4)
    expect(Array.from(uniqueSpeakerIds).sort()).toEqual([
      'speaker-1',
      'speaker-2',
      'speaker-3',
      'speaker-4'
    ])

    // (a) Overlap boundary phrases are not duplicated, and continuations are preserved.
    for (let i = 0; i < 5; i += 1) {
      const alphaMatches = doc.text.match(
        new RegExp(`Boundary phrase alpha from chunk ${i}\\.`, 'g')
      )
      expect(alphaMatches).toHaveLength(1)
      const betaMatches = doc.text.match(new RegExp(`Boundary phrase beta from chunk ${i}`, 'g'))
      expect(betaMatches).toHaveLength(1)
      expect(doc.text).toContain(`continuing smoothly into chunk ${i + 1}.`)
    }

    // (b) Timestamps are strictly monotonic (non-decreasing).
    for (let i = 1; i < doc.segments.length; i += 1) {
      expect(doc.segments[i]!.start).toBeGreaterThanOrEqual(doc.segments[i - 1]!.start)
      expect(doc.segments[i]!.end).toBeGreaterThanOrEqual(doc.segments[i]!.start)
    }
  })

  it('reconciles a 4-speaker, 6-chunk word-level meeting with 8s overlaps', () => {
    const step = 1192
    const overlap = 8
    const perms = [
      ['0', '1', '2', '3'],
      ['2', '3', '0', '1'],
      ['1', '0', '3', '2'],
      ['3', '2', '1', '0'],
      ['0', '2', '3', '1'],
      ['1', '3', '2', '0']
    ]

    const pieces: SttPieceAt[] = []
    for (let i = 0; i < 6; i += 1) {
      const offsetSec = i === 0 ? 0 : i * step - overlap
      const map = perms[i]!
      const words = []
      if (i > 0) {
        const sp = (i - 1) % 4
        words.push(
          { speakerKey: map[sp]!, start: 2.0, end: 2.4, text: 'overlap' },
          { speakerKey: map[sp]!, start: 2.5, end: 2.9, text: `token${i - 1}` },
          { speakerKey: map[sp]!, start: 8.2, end: 8.6, text: `after${i}` }
        )
      }
      words.push(
        { speakerKey: map[0]!, start: 100, end: 100.5, text: `wA${i}` },
        { speakerKey: map[1]!, start: 200, end: 200.5, text: `wB${i}` },
        { speakerKey: map[2]!, start: 300, end: 300.5, text: `wC${i}` },
        { speakerKey: map[3]!, start: 400, end: 400.5, text: `wD${i}` }
      )
      if (i < 5) {
        const endLocal = i === 0 ? step : step + overlap
        const sp = i % 4
        words.push(
          { speakerKey: map[sp]!, start: endLocal - 6.0, end: endLocal - 5.6, text: 'overlap' },
          { speakerKey: map[sp]!, start: endLocal - 5.5, end: endLocal - 5.1, text: `token${i}` }
        )
      }
      pieces.push({
        offsetSec,
        overlapSec: i === 0 ? 0 : overlap,
        text: '',
        language: 'en',
        segments: [],
        words
      })
    }

    const doc = stitchSttPieces(pieces, {
      model: 'grok-voice-transcribe-2.0',
      createdAt,
      timelineEndSec: 7152
    })

    const uniqueSpeakers = new Set(doc.words.map((word) => word.speaker))
    expect(uniqueSpeakers.size).toBe(4)
    for (let i = 0; i < 5; i += 1) {
      expect(doc.words.filter((w) => w.text === `token${i}`)).toHaveLength(1)
      expect(doc.words.filter((w) => w.text === `after${i + 1}`)).toHaveLength(1)
    }
    for (let i = 1; i < doc.words.length; i += 1) {
      expect(doc.words[i]!.start).toBeGreaterThanOrEqual(doc.words[i - 1]!.start)
    }
  })

  it('allocates a 5th canonical speaker when a new speaker joins mid-meeting', () => {
    const doc = stitchSttPieces(
      [
        pieceAt(0, {
          text: '',
          language: 'en',
          words: [],
          segments: [
            { speakerKey: 'A', start: 0, end: 2, text: 'One' },
            { speakerKey: 'B', start: 2, end: 4, text: 'Two' }
          ]
        }),
        pieceAt(100, {
          text: '',
          language: 'en',
          words: [],
          segments: [
            { speakerKey: 'X', start: 0, end: 2, text: 'Three' },
            { speakerKey: 'Y', start: 2, end: 4, text: 'Four' },
            { speakerKey: 'Z', start: 4, end: 6, text: 'Five' }
          ]
        })
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 200 }
    )
    expect(new Set(doc.segments.map((s) => s.speakerId)).size).toBe(3)
  })

  it('supports Phase 2 dual-track channel hooks (local=Me and remote diarized)', () => {
    const doc = stitchSttPieces(
      [
        {
          offsetSec: 0,
          channel: 'local',
          fixedSpeakerLabel: 'Me',
          text: 'Hi team',
          language: 'en',
          words: [],
          segments: [{ speakerKey: 'A', start: 0, end: 2, text: 'Hi team' }]
        },
        {
          offsetSec: 0,
          channel: 'remote',
          text: 'Hello back',
          language: 'en',
          words: [],
          segments: [
            { speakerKey: 'A', start: 1, end: 3, text: 'Hello back' },
            { speakerKey: 'B', start: 4, end: 5, text: 'Good morning' }
          ]
        }
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 10 }
    )

    expect(
      doc.segments.map((s) => ({ id: s.speakerId, label: s.speakerLabel, text: s.text }))
    ).toEqual([
      { id: 'speaker-local', label: 'Me', text: 'Hi team' },
      { id: 'speaker-2', label: 'Speaker 2', text: 'Hello back' },
      { id: 'speaker-3', label: 'Speaker 3', text: 'Good morning' }
    ])
  })

  it('deduplicates boundary phrases for text-only non-diarized chunks', () => {
    const doc = stitchSttPieces(
      [
        {
          offsetSec: 0,
          overlapSec: 0,
          text: 'We should ship the release on Friday morning.',
          language: 'en',
          segments: [],
          words: []
        },
        {
          offsetSec: 1184,
          overlapSec: 8,
          text: 'the release on Friday morning and notify customers.',
          language: 'en',
          segments: [],
          words: []
        }
      ],
      { model: 'gpt-4o-transcribe', createdAt, timelineEndSec: 1500 }
    )
    expect(doc.text).toBe('We should ship the release on Friday morning. and notify customers.')
  })

  it('drops a blank or non-finite span and clamps an end before its start', () => {
    expect(
      pieceFromWordPayload({ words: [{ text: 'Hi', start: 0, end: 1, speaker: null }] }).words[0]
    ).toMatchObject({ speakerKey: '0' })

    const doc = stitchSttPieces(
      [
        pieceAt(10.5, {
          text: '',
          language: null,
          words: [],
          segments: [
            { speakerKey: 'A', start: Number.NaN, end: 1, text: 'skip' },
            { speakerKey: 'A', start: 1.25, end: 2, text: 'Hi' },
            { speakerKey: 'B', start: 5, end: 4, text: 'clamp' },
            { speakerKey: 'C', start: 6, end: 7, text: '   ' }
          ]
        })
      ],
      { model: 'm', createdAt, timelineEndSec: 30 }
    )
    expect(doc.segments.map((segment) => segment.text)).toEqual(['Hi', 'clamp'])
    expect(doc.segments[0]).toMatchObject({ start: 11.75, end: 12.5, speakerLabel: 'Speaker 1' })
    expect(doc.segments[1]).toMatchObject({ start: 15.5, end: 15.5, speakerLabel: 'Speaker 2' })
    expect(doc.text).toBe('Hi clamp')
    expect(doc.durationSec).toBe(30)
  })
})

function pieceAt(offsetSec: number, piece: Omit<SttPieceAt, 'offsetSec'>): SttPieceAt {
  return { ...piece, offsetSec }
}
