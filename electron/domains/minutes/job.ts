import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { recordingLayout } from '../recording/layout'
import type { RecordingMeta } from '../recording/meta'
import { readMeta, writeMeta } from '../recording/store'

export async function saveSummary(input: {
  recordingsDir: string
  meta: RecordingMeta
  markdown: string
  topic: string | null
}): Promise<RecordingMeta> {
  const layout = recordingLayout(input.recordingsDir, input.meta.id)
  const content = input.markdown.endsWith('\n') ? input.markdown : `${input.markdown}\n`
  await writeSummaryAtomically(layout.dir, layout.summaryPath, content)
  const latest = (await readMeta(input.recordingsDir, input.meta.id)) ?? input.meta
  const next: RecordingMeta = {
    ...latest,
    topic: input.topic,
    paths: { ...latest.paths, summary: 'summary.md' }
  }
  await writeMeta(input.recordingsDir, next)
  return next
}

export async function writeSummaryAtomically(
  dir: string,
  summaryPath: string,
  content: string
): Promise<void> {
  await mkdir(dir, { recursive: true })
  const tmpPath = `${summaryPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tmpPath, content, 'utf8')
    await rename(tmpPath, summaryPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}
