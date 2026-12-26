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
})
