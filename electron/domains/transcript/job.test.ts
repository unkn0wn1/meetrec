import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyMeta } from '../recording/meta'
import { readMeta, writeMeta } from '../recording/store'
import { saveTranscript } from './job'
import type { TranscriptDocument } from './parse'

describe('saveTranscript meta merge', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  it('re-reads fresh meta.json and preserves concurrent cloud upload metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-transcript-merge-'))
    dirs.push(root)
    const id = '2026-11-16T09-00-00-000Z-stt001'
    const staleMeta = emptyMeta({ id, startedAt: '2026-11-16T09:00:00.000Z', title: 'Standup' })
    await writeMeta(root, staleMeta)

    // Simulate a cloud upload finishing while transcription was in flight.
    await writeMeta(root, {
      ...staleMeta,
      uploads: { google: { folderId: 'folder-1', files: { audio: 'drive-audio-9' } } },
      cloudStatus: 'uploaded',
      cloudError: null,
      cloudProvider: 'google',
      topic: 'Existing Topic'
    })

    const document: TranscriptDocument = {
      text: 'Hello team.',
      language: 'en',
      durationSec: 42.5,
      words: [],
      segments: [
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 0,
          end: 2.5,
          text: 'Hello team.'
        }
      ],
      model: 'gpt-4o-transcribe-diarize',
      createdAt: '2026-11-16T09:01:00.000Z'
    }

    const saved = await saveTranscript({ recordingsDir: root, meta: staleMeta, document })
    const onDisk = await readMeta(root, id)

    expect(saved.durationMs).toBe(42_500)
    expect(saved.speakers).toEqual([{ id: 'speaker-1', label: 'Speaker 1', name: '' }])
    expect(onDisk?.uploads).toEqual({
      google: { folderId: 'folder-1', files: { audio: 'drive-audio-9' } }
    })
    expect(onDisk?.cloudStatus).toBe('uploaded')
    expect(onDisk?.cloudError).toBeNull()
    expect(onDisk?.cloudProvider).toBe('google')
    expect(onDisk?.topic).toBe('Existing Topic')
  })
})
