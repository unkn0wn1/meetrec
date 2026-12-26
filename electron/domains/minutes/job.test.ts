import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recordingLayout } from '../recording/layout'
import { emptyMeta } from '../recording/meta'
import { readMeta, writeMeta } from '../recording/store'
import { saveSummary, writeSummaryAtomically } from './job'

describe('saveSummary atomic persistence', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  it('writes summary.md atomically, leaves no tmp files, and updates meta.json topic', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-summary-atomic-'))
    dirs.push(root)
    const id = '2026-09-25T10-00-00-000Z-abc123'
    const meta = emptyMeta({ id, startedAt: '2026-09-25T10:00:00.000Z' })
    await writeMeta(root, meta)

    const updated = await saveSummary({
      recordingsDir: root,
      meta,
      markdown: '## Overview\n\nShipped atomic writes.\n\n## Topic\n\nAtomic summary',
      topic: 'Atomic summary'
    })

    const layout = recordingLayout(root, id)
    expect(readFileSync(layout.summaryPath, 'utf8')).toBe(
      '## Overview\n\nShipped atomic writes.\n\n## Topic\n\nAtomic summary\n'
    )
    expect(updated.topic).toBe('Atomic summary')
    expect((await readMeta(root, id))?.topic).toBe('Atomic summary')
    const entries = readdirSync(layout.dir)
    expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('cleans up temp files and preserves existing summary.md if rename fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-summary-fail-'))
    dirs.push(root)
    const existingPath = join(root, 'summary.md')
    writeFileSync(existingPath, 'Previous summary\n', 'utf8')
    const invalidTargetDir = join(root, 'missing-dir', 'summary.md')

    await expect(writeSummaryAtomically(root, invalidTargetDir, 'New summary\n')).rejects.toThrow()
    expect(readFileSync(existingPath, 'utf8')).toBe('Previous summary\n')
    expect(readdirSync(root).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it('re-reads fresh meta.json and preserves concurrent cloud upload metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'meetrec-summary-merge-'))
    dirs.push(root)
    const id = '2026-11-16T10-00-00-000Z-sum001'
    const staleMeta = emptyMeta({ id, startedAt: '2026-11-16T10:00:00.000Z' })
    await writeMeta(root, staleMeta)

    // Simulate a cloud upload finishing while summarization was in flight.
    await writeMeta(root, {
      ...staleMeta,
      uploads: { microsoft: { files: { audio: 'od-audio-1', transcript: 'od-tr-1' } } },
      cloudStatus: 'uploaded',
      cloudError: null,
      cloudProvider: 'microsoft',
      speakers: [{ id: 'speaker-1', label: 'Speaker 1', name: 'Priya' }]
    })

    const saved = await saveSummary({
      recordingsDir: root,
      meta: staleMeta,
      markdown: '## Overview\n\nSummary ready.',
      topic: 'Clinic Sync'
    })

    const onDisk = await readMeta(root, id)
    expect(saved.topic).toBe('Clinic Sync')
    expect(onDisk?.topic).toBe('Clinic Sync')
    expect(onDisk?.uploads).toEqual({
      microsoft: { files: { audio: 'od-audio-1', transcript: 'od-tr-1' } }
    })
    expect(onDisk?.cloudStatus).toBe('uploaded')
    expect(onDisk?.cloudError).toBeNull()
    expect(onDisk?.cloudProvider).toBe('microsoft')
    expect(onDisk?.speakers).toEqual([{ id: 'speaker-1', label: 'Speaker 1', name: 'Priya' }])
  })
})
