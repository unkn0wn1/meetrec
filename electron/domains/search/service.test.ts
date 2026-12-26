import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyMeta } from '../recording/meta'
import { createSearchService } from './service'

const dirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meetrec-search-svc-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function writeMeeting(
  recordingsDir: string,
  input: {
    id: string
    title?: string
    speakers?: { id: string; label: string; name: string }[]
    segments?: {
      speakerId: string
      speakerLabel: string
      start: number
      end: number
      text: string
    }[]
    summary?: string
  }
): void {
  const folder = join(recordingsDir, input.id)
  mkdirSync(folder, { recursive: true })
  const meta = {
    ...emptyMeta({
      id: input.id,
      startedAt: '2026-11-12T10:30:00.000Z',
      title: input.title ?? null
    }),
    speakers: input.speakers ?? []
  }
  writeFileSync(join(folder, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  if (input.segments) {
    writeFileSync(
      join(folder, 'transcript.json'),
      JSON.stringify({
        text: input.segments.map((s) => s.text).join(' '),
        language: 'en',
        durationSec: 120,
        words: [],
        segments: input.segments,
        model: 'test',
        createdAt: '2026-11-12T10:32:00.000Z'
      }),
      'utf8'
    )
  }
  if (input.summary !== undefined) {
    writeFileSync(join(folder, 'summary.md'), input.summary, 'utf8')
  }
}

describe('SearchService lifecycle', () => {
  it('auto-indexes on start and updates on transcript, summary, speaker rename, title change, and delete', async () => {
    const root = makeTempDir()
    const userDataDir = join(root, 'userData')
    const recordingsDir = join(root, 'recordings')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(recordingsDir, { recursive: true })

    const recId = '2026-11-12T10-30-00-000Z-alpha1'
    writeMeeting(recordingsDir, {
      id: recId,
      title: 'Morning Standup',
      speakers: [{ id: 'speaker-1', label: 'Speaker 1', name: '' }],
      segments: [
        {
          speakerId: 'speaker-1',
          speakerLabel: 'Speaker 1',
          start: 15.2,
          end: 20.0,
          text: 'We dispatched the rescue ambulance to sector four.'
        }
      ]
    })

    const service = createSearchService({ userDataDir, recordingsDir })
    try {
      await service.start()
      expect(service.snapshot().phase).toBe('ready')
      expect(service.snapshot().indexedCount).toBe(1)

      const initial = await service.query('ambulance')
      expect(initial).toHaveLength(1)
      expect(initial[0]).toMatchObject({
        recordingId: recId,
        source: 'transcript',
        startMs: 15_200
      })

      // Add summary & notifySummary
      writeMeeting(recordingsDir, {
        id: recId,
        title: 'Morning Standup',
        speakers: [{ id: 'speaker-1', label: 'Speaker 1', name: '' }],
        segments: [
          {
            speakerId: 'speaker-1',
            speakerLabel: 'Speaker 1',
            start: 15.2,
            end: 20.0,
            text: 'We dispatched the rescue ambulance to sector four.'
          }
        ],
        summary: 'Key decision: stock extra bandages and splint kits.'
      })
      service.notifySummary(recId)
      const summaryHits = await service.query('splint')
      expect(summaryHits).toHaveLength(1)
      expect(summaryHits[0]).toMatchObject({
        recordingId: recId,
        source: 'summary',
        startMs: null
      })

      // Rename speaker & title -> notifySpeakers / notifyTitle
      writeMeeting(recordingsDir, {
        id: recId,
        title: 'Emergency Dispatch Review',
        speakers: [{ id: 'speaker-1', label: 'Speaker 1', name: 'Dr. Kavita' }],
        segments: [
          {
            speakerId: 'speaker-1',
            speakerLabel: 'Speaker 1',
            start: 15.2,
            end: 20.0,
            text: 'We dispatched the rescue ambulance to sector four.'
          }
        ],
        summary: 'Key decision: stock extra bandages and splint kits.'
      })
      service.notifySpeakers(recId)
      service.notifyTitle(recId)
      const renamedHits = await service.query('Kavita')
      expect(renamedHits).toHaveLength(1)
      expect(renamedHits[0]!.title).toBe('Emergency Dispatch Review')

      // Rebuild re-indexes cleanly from disk
      const rebuilt = await service.rebuild()
      expect(rebuilt.phase).toBe('ready')
      expect(rebuilt.indexedCount).toBe(1)

      // Delete removes recording immediately from index
      rmSync(join(recordingsDir, recId), { recursive: true, force: true })
      service.notifyDelete(recId)
      expect(await service.query('ambulance')).toEqual([])
      expect(service.snapshot().indexedCount).toBe(0)
    } finally {
      service.stop()
    }
  })
})
