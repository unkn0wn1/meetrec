import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isSafeRecordingId } from '../../capture/paths'
import { formatAttributedTranscript } from '../minutes/format-turns'
import { summarizeTranscript } from '../minutes/hierarchical'
import { saveSummary } from '../minutes/job'
import { topicFromMarkdown } from '../minutes/markdown'
import type {
  LibraryListItem,
  ProviderRole,
  SummarizeStage,
  TranscribeStage
} from '../../shared/ipc-contract'
import type { ActiveAuth } from '../providers/auth'
import { providerGateHint } from '../providers/auth'
import { completeChatWithAuth, transcribeWithAuth } from '../providers/dispatch'
import { saveTranscript } from '../transcript/job'
import { parseTranscript, type TranscriptDocument } from '../transcript/parse'
import { resolveLibraryAudio } from './encode-mp3'
import { LIBRARY_AUDIO_FILE, libraryAudioContentType, recordingLayout } from './layout'
import {
  applySpeakerNames,
  cloudStateView,
  uploadFlags,
  type RecordingMeta,
  type RecordingUploads
} from './meta'
import {
  deleteRecording,
  loadRecording,
  scanRecordings,
  writeMeta,
  type RecordingFlags,
  type StoredRecording
} from './store'

export interface LibraryDetail {
  meta: RecordingMeta
  flags: RecordingFlags
  transcript: TranscriptDocument | null
  summary: string | null
  audioUrl: string
}

export type RemoveCloudCopies = (uploads: RecordingUploads) => Promise<void>

export class LibraryService {
  constructor(
    private readonly recordingsDir: () => string,
    private readonly readAuth: (role: ProviderRole) => Promise<ActiveAuth> = async () => {
      throw new Error(providerGateHint('xai-key'))
    },
    private readonly removeCloudCopies: RemoveCloudCopies = () =>
      Promise.reject(new Error('Cloud delete is not available.')),
    private readonly getActiveRecordingId: () => string | null = () => null,
    private readonly fetchImpl?: typeof fetch
  ) {}

  async list(): Promise<LibraryListItem[]> {
    const stored = await scanRecordings(this.recordingsDir(), {
      migrate: false,
      getActiveRecordingId: this.getActiveRecordingId
    })
    return stored.map(toListItem)
  }

  async detail(id: string): Promise<LibraryDetail> {
    const stored = await this.require(id)
    const layout = recordingLayout(this.recordingsDir(), id)
    const transcript = stored.flags.hasTranscript
      ? await readTranscript(layout.transcriptPath)
      : null
    const summary = stored.flags.hasSummary ? await readFile(layout.summaryPath, 'utf8') : null
    const audio = await resolveLibraryAudio(layout.dir)
    const fileName = audio?.fileName ?? LIBRARY_AUDIO_FILE
    return {
      meta: stored.meta,
      flags: stored.flags,
      transcript,
      summary,
      audioUrl: `meetrec://recording/${encodeURIComponent(id)}/${fileName}`
    }
  }

  async delete(id: string, options?: { removeCloud?: boolean }): Promise<void> {
    const stored = await this.require(id)
    if (options?.removeCloud === true) {
      const uploads = stored.meta.uploads
      const flags = uploadFlags(uploads)
      if (uploads && (flags.hasGoogleDrive || flags.hasOneDrive)) {
        await this.removeCloudCopies(uploads)
      }
    }
    await deleteRecording(this.recordingsDir(), id)
  }

  async updateSpeakers(id: string, names: Record<string, string>): Promise<RecordingMeta> {
    const stored = await this.require(id)
    const speakers = applySpeakerNames(stored.meta.speakers, names)
    const next = { ...stored.meta, speakers }
    await writeMeta(this.recordingsDir(), next)
    return next
  }

  async resolveRecordingDir(id: string): Promise<string> {
    await this.require(id)
    return recordingLayout(this.recordingsDir(), id).dir
  }

  async transcribe(
    id: string,
    report: (stage: TranscribeStage, message?: string) => void = () => {}
  ): Promise<LibraryDetail> {
    const stored = await this.require(id)
    const auth = await this.readAuth('voice')
    const layout = recordingLayout(this.recordingsDir(), id)
    const audio = await resolveLibraryAudio(layout.dir)
    if (!audio) throw new Error('Recording audio is missing.')
    const document = await transcribeWithAuth({
      auth,
      audioPath: audio.path,
      audioChannels: stored.meta.audioChannels ?? null,
      checkpointPath: layout.sttCheckpointPath,
      onStage: report
    })
    report('saving')
    await saveTranscript({
      recordingsDir: this.recordingsDir(),
      meta: stored.meta,
      document
    })
    return this.detail(id)
  }

  async summarize(
    id: string,
    report: (stage: SummarizeStage, message?: string) => void = () => {}
  ): Promise<LibraryDetail> {
    const stored = await this.require(id)
    if (!stored.flags.hasTranscript) {
      throw new Error('Transcribe this recording before generating a summary.')
    }
    const auth = await this.readAuth('ai')
    report('preparing')
    const layout = recordingLayout(this.recordingsDir(), id)
    const transcript = await readTranscript(layout.transcriptPath)
    if (!transcript || !formatAttributedTranscript(transcript, stored.meta.speakers).trim()) {
      throw new Error('The transcript file is empty.')
    }
    const result = await summarizeTranscript({
      transcript,
      speakerNames: stored.meta.speakers,
      completeChat: (messages, options) =>
        completeChatWithAuth({
          auth,
          messages,
          jsonMode: options?.jsonMode,
          fetchImpl: this.fetchImpl
        }),
      onStage: report
    })
    const topic = result.draft.topic.trim() || topicFromMarkdown(result.markdown)
    report('saving')
    await saveSummary({
      recordingsDir: this.recordingsDir(),
      meta: stored.meta,
      markdown: result.markdown,
      topic
    })
    return this.detail(id)
  }

  private async require(id: string): Promise<StoredRecording> {
    if (!isSafeRecordingId(id)) {
      throw new Error('Unknown recording.')
    }
    const stored = await loadRecording(this.recordingsDir(), id, {
      migrate: false,
      getActiveRecordingId: this.getActiveRecordingId
    })
    if (!stored) throw new Error('Recording not found.')
    return stored
  }
}

function toListItem(stored: StoredRecording): LibraryListItem {
  return {
    id: stored.meta.id,
    title: stored.meta.title?.trim() || stored.meta.startedAt,
    startedAt: stored.meta.startedAt,
    durationMs: stored.meta.durationMs,
    topic: stored.meta.topic,
    speakerCount: stored.meta.speakers.length,
    hasTranscript: stored.flags.hasTranscript,
    hasSummary: stored.flags.hasSummary,
    ...uploadFlags(stored.meta.uploads),
    ...cloudStateView(stored.meta)
  }
}

async function readTranscript(path: string): Promise<TranscriptDocument | null> {
  try {
    return parseTranscript(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

export async function readAudioBytes(
  recordingsDir: string,
  id: string,
  fileName: string
): Promise<Buffer> {
  if (!isSafeRecordingId(id) || !libraryAudioContentType(fileName)) {
    throw new Error('Unknown recording.')
  }
  const layout = recordingLayout(recordingsDir, id)
  return readFile(join(layout.dir, fileName))
}
