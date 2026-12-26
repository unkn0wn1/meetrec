import { describe, expect, it } from 'vitest'
import { segmentsFromDiarized } from './openai-stt'
import {
  pieceFromDiarizedPayload,
  pieceFromWordPayload,
  stitchSttPieces,
  type SttPieceAt,
  type SttTimedText
} from './stt-stitch'

const createdAt = '2026-09-25T00:00:00.000Z'
const seg = (speakerKey: string, start: number, end: number, text: string): SttTimedText => ({
  speakerKey,
  start,
  end,
  text
})
const segPiece = (
  offsetSec: number,
  segments: SttTimedText[],
  opts?: { overlapSec?: number; text?: string; language?: string | null }
): SttPieceAt => ({
  offsetSec,
  overlapSec: opts?.overlapSec,
  text: opts?.text ?? segments.map((s) => s.text).join(' '),
  language: opts?.language === undefined ? 'en' : opts.language,
  words: [],
  segments
})
const wordPiece = (
  offsetSec: number,
  words: SttTimedText[],
  opts?: { overlapSec?: number; language?: string | null }
): SttPieceAt => ({
  offsetSec,
  overlapSec: opts?.overlapSec,
  text: '',
  language: opts?.language === undefined ? 'en' : opts.language,
  segments: [],
  words
})

describe('stitchSttPieces', () => {
  it('reconciles speakers via boundary continuation and allocates new IDs when unbound', () => {
    const continued = stitchSttPieces(
      [
        segPiece(0, [seg('A', 0, 1, 'a1'), seg('B', 1, 2, 'b'), seg('A', 2, 3, 'a2 continuing')], {
          text: 'one'
        }),
        segPiece(3.2, [seg('X', 0, 1, 'still speaking.')], { text: 'two', language: 'es' })
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 10 }
    )
    expect(continued.segments.map((s) => s.speakerId)).toEqual([
      'speaker-1',
      'speaker-2',
      'speaker-1',
      'speaker-1'
    ])
    expect(continued.language).toBe('en')
    expect(continued.text).toBe('one two')
    expect(continued.durationSec).toBe(10)
    expect(continued.createdAt).toBe(createdAt)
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
    const perms = [
      ['A', 'B', 'C', 'D'],
      ['S3', 'S0', 'S2', 'S1'],
      ['D', 'C', 'B', 'A'],
      ['K1', 'K3', 'K0', 'K2'],
      ['B', 'D', 'A', 'C'],
      ['P2', 'P1', 'P3', 'P0']
    ]
    const names = ['Alice', 'Bob', 'Carol', 'Dave']
    const pieces: SttPieceAt[] = []
    for (let i = 0; i < 6; i += 1) {
      const startSec = i === 0 ? 0 : i * step - overlap
      const map = perms[i]!
      const segments: SttTimedText[] = []
      if (i > 0) {
        segments.push(
          seg(map[0]!, 0.5, 2.0, `Alpha overlap ${i - 1}.`),
          seg(map[1]!, 2.2, 3.8, `Beta overlap ${i - 1}.`),
          seg(map[2]!, 4.0, 5.6, `Gamma overlap ${i - 1}.`),
          seg(map[3]!, 5.8, 10.5, `Delta overlap ${i - 1} continuing smoothly into chunk ${i}.`)
        )
      }
      for (let s = 0; s < 4; s += 1) {
        segments.push(seg(map[s]!, 60 + s * 150, 120 + s * 150, `${names[s]} point ${i}.`))
      }
      if (i < 5) {
        const end = i === 0 ? step : step + overlap
        segments.push(
          seg(map[0]!, end - 7.5, end - 6.0, `Alpha overlap ${i}.`),
          seg(map[1]!, end - 5.8, end - 4.2, `Beta overlap ${i}.`),
          seg(map[2]!, end - 4.0, end - 2.4, `Gamma overlap ${i}.`),
          seg(map[3]!, end - 2.2, end - 0.1, `Delta overlap ${i}`)
        )
      }
      pieces.push(segPiece(startSec, segments, { overlapSec: i === 0 ? 0 : overlap }))
    }

    const doc = stitchSttPieces(pieces, {
      model: 'gpt-4o-transcribe-diarize',
      createdAt,
      timelineEndSec: 7152
    })

    expect(Array.from(new Set(doc.segments.map((s) => s.speakerId))).sort()).toEqual([
      'speaker-1',
      'speaker-2',
      'speaker-3',
      'speaker-4'
    ])
    for (let i = 0; i < 6; i += 1) {
      for (let s = 0; s < 4; s += 1) {
        const found = doc.segments.find((segItem) => segItem.text === `${names[s]} point ${i}.`)
        expect(found?.speakerId).toBe(`speaker-${s + 1}`)
      }
    }
    for (let i = 0; i < 5; i += 1) {
      expect(doc.text.match(new RegExp(`Alpha overlap ${i}\\.`, 'g'))).toHaveLength(1)
      expect(doc.text.match(new RegExp(`Delta overlap ${i}`, 'g'))).toHaveLength(1)
      expect(doc.text).toContain(`continuing smoothly into chunk ${i + 1}.`)
    }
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
      const words: SttTimedText[] = []
      if (i > 0) {
        for (let s = 0; s < 4; s += 1) {
          words.push(seg(map[s]!, 1 + s * 1.6, 1.5 + s * 1.6, `ov${s}_${i - 1}`))
        }
        words.push(seg(map[3]!, 8.2, 8.6, `after${i}`))
      }
      for (let s = 0; s < 4; s += 1) {
        words.push(seg(map[s]!, 100 + s * 100, 100.5 + s * 100, `body${s}_${i}`))
      }
      if (i < 5) {
        const end = i === 0 ? step : step + overlap
        for (let s = 0; s < 4; s += 1) {
          words.push(seg(map[s]!, end - 7 + s * 1.6, end - 6.5 + s * 1.6, `ov${s}_${i}`))
        }
      }
      pieces.push(wordPiece(offsetSec, words, { overlapSec: i === 0 ? 0 : overlap }))
    }

    const doc = stitchSttPieces(pieces, {
      model: 'grok-voice-transcribe-2.0',
      createdAt,
      timelineEndSec: 7152
    })

    expect(new Set(doc.words.map((w) => w.speaker)).size).toBe(4)
    for (let i = 0; i < 6; i += 1) {
      for (let s = 0; s < 4; s += 1) {
        expect(doc.words.find((w) => w.text === `body${s}_${i}`)?.speaker).toBe(s)
      }
    }
    for (let i = 0; i < 5; i += 1) {
      expect(doc.words.filter((w) => w.text === `ov0_${i}`)).toHaveLength(1)
      expect(doc.words.filter((w) => w.text === `after${i + 1}`)).toHaveLength(1)
    }
    for (let i = 1; i < doc.words.length; i += 1) {
      expect(doc.words[i]!.start).toBeGreaterThanOrEqual(doc.words[i - 1]!.start)
    }
  })

  it('allocates a 5th canonical speaker when a new speaker joins mid-meeting', () => {
    const doc = stitchSttPieces(
      [
        segPiece(0, [
          seg('A', 10, 12, 'Alice early.'),
          seg('B', 20, 22, 'Bob early.'),
          seg('C', 30, 32, 'Carol early.'),
          seg('D', 40, 42, 'Dave early.'),
          seg('A', 1185, 1186.5, 'Alice bridge.'),
          seg('B', 1187, 1188.5, 'Bob bridge.'),
          seg('C', 1189, 1190, 'Carol bridge.'),
          seg('D', 1190.5, 1191.8, 'Dave bridge.')
        ]),
        segPiece(
          1184,
          [
            seg('S3', 1, 2.5, 'Alice bridge.'),
            seg('S2', 3, 4.5, 'Bob bridge.'),
            seg('S1', 5, 6, 'Carol bridge.'),
            seg('S0', 6.5, 7.8, 'Dave bridge.'),
            seg('S4', 20, 24, 'Eve joins mid-meeting.')
          ],
          { overlapSec: 8 }
        )
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 1300 }
    )
    expect(new Set(doc.segments.map((s) => s.speakerId)).size).toBe(5)
    expect(doc.segments.find((s) => s.text === 'Eve joins mid-meeting.')?.speakerId).toBe(
      'speaker-5'
    )
  })

  it('does not collapse speakers across an empty overlap (segment and word level)', () => {
    const segDoc = stitchSttPieces(
      [
        segPiece(0, [seg('A', 10, 15, 'Alice intro.'), seg('B', 20, 25, 'Bob intro.')]),
        segPiece(
          1184,
          [
            seg('A', 30, 35, 'Carol later.'),
            seg('B', 40, 45, 'Dan later.'),
            seg('C', 50, 55, 'Eve later.')
          ],
          { overlapSec: 8 }
        )
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 1400 }
    )
    expect(segDoc.segments.map((s) => s.speakerId)).toEqual([
      'speaker-1',
      'speaker-2',
      'speaker-3',
      'speaker-4',
      'speaker-5'
    ])

    const wordDoc = stitchSttPieces(
      [
        wordPiece(0, [seg('0', 10, 11, 'Alice'), seg('1', 20, 21, 'Bob')]),
        wordPiece(
          1184,
          [seg('0', 30, 31, 'Carol'), seg('1', 40, 41, 'Dan'), seg('2', 50, 51, 'Eve')],
          { overlapSec: 8 }
        )
      ],
      { model: 'grok-voice-transcribe-2.0', createdAt, timelineEndSec: 1400 }
    )
    expect(wordDoc.words.map((w) => w.speaker)).toEqual([0, 1, 2, 3, 4])
  })

  it('does not falsely label Bob as Speaker 1 after a silent 8s boundary with permuted labels (segment and word level)', () => {
    const segDoc = stitchSttPieces(
      [
        segPiece(0, [seg('A', 100, 110, 'Alice earlier.'), seg('B', 1100, 1110, 'Bob earlier.')]),
        segPiece(
          1184,
          [seg('A', 20, 25, 'Bob after silence.'), seg('B', 30, 35, 'Alice after silence.')],
          { overlapSec: 8 }
        )
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 1300 }
    )
    expect(segDoc.segments.find((s) => s.text === 'Bob after silence.')?.speakerId).not.toBe(
      'speaker-1'
    )
    expect(segDoc.segments.map((s) => s.speakerId)).toEqual([
      'speaker-1',
      'speaker-2',
      'speaker-3',
      'speaker-4'
    ])

    const wordDoc = stitchSttPieces(
      [
        wordPiece(0, [seg('0', 100, 101, 'Alice'), seg('1', 1100, 1101, 'Bob')]),
        wordPiece(1184, [seg('0', 20, 21, 'BobNext'), seg('1', 30, 31, 'AliceNext')], {
          overlapSec: 8
        })
      ],
      { model: 'grok-voice-transcribe-2.0', createdAt, timelineEndSec: 1300 }
    )
    expect(wordDoc.words.find((w) => w.text === 'BobNext')?.speaker).not.toBe(0)
    expect(wordDoc.words.map((w) => w.speaker)).toEqual([0, 1, 2, 3])
  })

  it('gives a new speaker joining after a silent boundary a fresh canonical ID (segment and word level)', () => {
    const segDoc = stitchSttPieces(
      [
        segPiece(0, [seg('A', 10, 14, 'Alice.'), seg('B', 20, 24, 'Bob.')]),
        segPiece(1184, [seg('A', 15, 19, 'Carol joins after silence.')], { overlapSec: 8 })
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 1300 }
    )
    expect(segDoc.segments.find((s) => s.text === 'Carol joins after silence.')?.speakerId).toBe(
      'speaker-3'
    )

    const wordDoc = stitchSttPieces(
      [
        wordPiece(0, [seg('0', 10, 11, 'Alice'), seg('1', 20, 21, 'Bob')]),
        wordPiece(1184, [seg('0', 15, 16, 'Carol')], { overlapSec: 8 })
      ],
      { model: 'grok-voice-transcribe-2.0', createdAt, timelineEndSec: 1300 }
    )
    expect(wordDoc.words.find((w) => w.text === 'Carol')?.speaker).toBe(2)
  })

  it('supports Phase 2 dual-track channel hooks (local=You and remote diarized as Speaker 1, 2, ...)', () => {
    const doc = stitchSttPieces(
      [
        {
          ...segPiece(0, [seg('A', 0, 2, 'Hi team')]),
          channel: 'local',
          fixedSpeakerLabel: 'You'
        },
        {
          ...segPiece(0, [seg('A', 1, 3, 'Hello back'), seg('B', 4, 5, 'Good morning')]),
          channel: 'remote'
        }
      ],
      { model: 'gpt-4o-transcribe-diarize', createdAt, timelineEndSec: 10 }
    )
    expect(
      doc.segments.map((s) => ({ id: s.speakerId, label: s.speakerLabel, text: s.text }))
    ).toEqual([
      { id: 'speaker-local', label: 'You', text: 'Hi team' },
      { id: 'speaker-1', label: 'Speaker 1', text: 'Hello back' },
      { id: 'speaker-2', label: 'Speaker 2', text: 'Good morning' }
    ])
  })

  it('deduplicates boundary phrases for text-only non-diarized chunks', () => {
    const doc = stitchSttPieces(
      [
        segPiece(0, [], { overlapSec: 0, text: 'We should ship the release on Friday morning.' }),
        segPiece(1184, [], {
          overlapSec: 8,
          text: 'the release on Friday morning and notify customers.'
        })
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
        segPiece(
          10.5,
          [
            seg('A', Number.NaN, 1, 'skip'),
            seg('A', 1.25, 2, 'Hi'),
            seg('B', 5, 4, 'clamp'),
            seg('C', 6, 7, '   ')
          ],
          { text: '', language: null }
        )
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
