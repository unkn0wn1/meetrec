import { describe, expect, it } from 'vitest'
import {
  attributedSpeakerLines,
  buildAttributedTurns,
  formatAttributedTranscript,
  formatTimestampHms,
  formatTurnTimeRange,
  type TranscriptLike
} from './format-turns'

describe('format-turns', () => {
  it('formats HH:MM:SS timestamps and time ranges cleanly', () => {
    expect(formatTimestampHms(0)).toBe('00:00:00')
    expect(formatTimestampHms(724)).toBe('00:12:04')
    expect(formatTimestampHms(9015.8)).toBe('02:30:15')
    expect(formatTimestampHms(-5)).toBe('00:00:00')
    expect(formatTurnTimeRange(724, 3661)).toBe('[00:12:04–01:01:01]')
  })

  it('produces timestamped speaker-attributed turns using renamed speakers and fallbacks', () => {
    const transcript: TranscriptLike = {
      text: 'flat text that should not be used when segments exist',
      segments: [
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 724,
          end: 728,
          text: 'We should ship the Windows installer first.'
        },
        {
          speakerId: 'speaker-2',
          speakerLabel: 'Speaker 2',
          start: 730,
          end: 734,
          text: 'Agreed, I will verify the code signing pipeline.'
        }
      ]
    }

    const formatted = formatAttributedTranscript(transcript, [
      { id: 'speaker-1', label: 'Speaker 1', name: 'Alice' },
      { id: 'speaker-2', label: 'Speaker 2', name: '' }
    ])

    expect(formatted).toBe(
      [
        '[00:12:04] Alice: We should ship the Windows installer first.',
        '[00:12:10] Speaker 2: Agreed, I will verify the code signing pipeline.'
      ].join('\n')
    )
    expect(
      attributedSpeakerLines(transcript, [
        { id: 'speaker-1', label: 'Speaker 1', name: 'Alice' },
        { id: 'speaker-2', label: 'Speaker 2', name: '' }
      ])
    ).toEqual(['Alice (Speaker 1)', 'Speaker 2'])
  })

  it('supports record/map speaker names, transcript.speakers labels, and unnamed speaker fallbacks', () => {
    const transcript: TranscriptLike = {
      text: 'raw text',
      speakers: [{ id: 'speaker-2', label: 'Speaker 2', name: 'Bob' }],
      segments: [
        { speakerId: 'speaker-1', speakerLabel: '', start: 5, end: 8, text: 'Hello everyone.' },
        { speakerId: 'speaker-2', speakerLabel: 'Speaker 2', start: 9, end: 12, text: 'Hi!' },
        { speakerId: 'speaker-3', speakerLabel: '', start: 15, end: 18, text: 'Ready to start.' }
      ]
    }

    expect(formatAttributedTranscript(transcript, { 'speaker-1': 'Alice' })).toBe(
      [
        '[00:00:05] Alice: Hello everyone.',
        '[00:00:09] Bob: Hi!',
        '[00:00:15] Speaker 3: Ready to start.'
      ].join('\n')
    )

    expect(formatAttributedTranscript(transcript, new Map([['speaker-3', 'Carol']]))).toBe(
      [
        '[00:00:05] Speaker 1: Hello everyone.',
        '[00:00:09] Bob: Hi!',
        '[00:00:15] Carol: Ready to start.'
      ].join('\n')
    )
  })

  it('merges consecutive segments from the same speaker within 2000 ms and splits larger gaps or speaker switches', () => {
    const transcript: TranscriptLike = {
      text: '',
      segments: [
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 10,
          end: 12.5,
          text: 'First part.'
        },
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 14.5,
          end: 17,
          text: 'Second part at exact 2000 ms gap.'
        },
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 19.5,
          end: 21,
          text: 'New turn after 2500 ms pause.'
        },
        {
          speakerId: 'speaker-2',
          speakerLabel: 'Speaker 2',
          start: 21.5,
          end: 23,
          text: 'Different speaker immediately after.'
        }
      ]
    }

    const turns = buildAttributedTurns(transcript, { 'speaker-1': 'Alice', 'speaker-2': 'Bob' })
    expect(turns).toHaveLength(3)
    expect(turns[0]).toEqual({
      speakerId: 'speaker-1',
      speakerName: 'Alice',
      startSec: 10,
      endSec: 17,
      text: 'First part. Second part at exact 2000 ms gap.'
    })
    expect(turns[1]?.startSec).toBe(19.5)
    expect(turns[1]?.text).toBe('New turn after 2500 ms pause.')
    expect(turns[2]?.speakerName).toBe('Bob')
  })

  it('falls back to raw transcript.text only when segments are empty', () => {
    expect(
      formatAttributedTranscript({
        text: '  Legacy flat transcript without segments.  ',
        segments: []
      })
    ).toBe('Legacy flat transcript without segments.')

    expect(
      formatAttributedTranscript({
        text: 'Raw fallback when all segments are blank.',
        segments: [
          { speakerId: 'speaker-1', speakerLabel: 'Speaker 1', start: 0, end: 1, text: '   ' }
        ]
      })
    ).toBe('Raw fallback when all segments are blank.')
  })
})
