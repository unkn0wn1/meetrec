import { stat } from 'node:fs/promises'
import { isSafeRecordingId } from '../../capture/paths'
import { resolveLibraryAudio } from '../recording/encode-mp3'
import { CAPTURE_AUDIO_FILE, recordingLayout } from '../recording/layout'
import { migrateLibraryFolder, readMeta, writeMeta } from '../recording/store'
import type {
  CloudUploadProvider,
  CloudUploadStatus,
  RecordingMeta,
  RecordingUploads
} from '../recording/meta'
import { withFileChunkSource } from './chunk-reader'
import { CloudHttpError, ensureMeetrecFolder, uploadDriveFile } from './google-drive'
import { artifactName } from './names'
import { uploadOneDriveFile } from './onedrive'
import { sanitizeCloudError, type CloudRetryOptions } from './retry'

export interface CloudUploadResult {
  ok: boolean
  message: string
}

export interface CloudStatusChangeEvent {
  recordingId: string
  cloudStatus: CloudUploadStatus
  cloudError: string | null
  cloudProvider: CloudUploadProvider
}

export interface UploadRecordingInput {
  recordingsRoot: string
  recordingId: string
  provider: CloudUploadProvider
  getAccess: (force?: boolean) => Promise<string>
  fetchImpl?: typeof fetch
  getActiveRecordingId?: () => string | null
  retry?: CloudRetryOptions
  onStatusChange?: (event: CloudStatusChangeEvent) => void
}

type Kind = 'audio' | 'transcript' | 'summary'

interface FileSpec {
  kind: Kind
  path: string
  mime: string
  audioExtension?: 'mp3' | 'wav'
}

export async function uploadRecording(input: UploadRecordingInput): Promise<CloudUploadResult> {
  if (!isSafeRecordingId(input.recordingId)) {
    return { ok: false, message: 'That recording was not found.' }
  }
  if (input.getActiveRecordingId?.() === input.recordingId) {
    return { ok: false, message: 'Stop the recording before uploading it.' }
  }

  await patchCloudMeta(input, { cloudStatus: 'uploading', cloudError: null })

  try {
    await runUpload(input, false)
    await patchCloudMeta(input, { cloudStatus: 'uploaded', cloudError: null })
    return { ok: true, message: 'Uploaded.' }
  } catch (error) {
    if (error instanceof CloudHttpError && error.status === 401) {
      try {
        await runUpload(input, true)
        await patchCloudMeta(input, { cloudStatus: 'uploaded', cloudError: null })
        return { ok: true, message: 'Uploaded.' }
      } catch (retryError) {
        const message = sanitizeCloudError(retryError)
        await patchCloudMeta(input, { cloudStatus: 'failed', cloudError: message })
        return { ok: false, message }
      }
    }
    const message = sanitizeCloudError(error)
    await patchCloudMeta(input, { cloudStatus: 'failed', cloudError: message })
    return { ok: false, message }
  }
}

/**
 * Re-reads fresh `meta.json` immediately before writing and merges ONLY cloud
 * fields (`uploads`, `cloudStatus`, `cloudError`, `cloudProvider`) onto the
 * latest record so concurrent updates (speakers, topic, title) are never clobbered.
 */
async function patchCloudMeta(
  input: UploadRecordingInput,
  patch: {
    uploads?: RecordingUploads
    cloudStatus: CloudUploadStatus
    cloudError: string | null
  },
  options?: { emit?: boolean }
): Promise<void> {
  const latest = await readMeta(input.recordingsRoot, input.recordingId)
  if (!latest) return
  const mergedUploads = patch.uploads ? mergeUploads(latest.uploads, patch.uploads) : latest.uploads
  await writeMeta(input.recordingsRoot, {
    ...latest,
    ...(mergedUploads ? { uploads: mergedUploads } : {}),
    cloudStatus: patch.cloudStatus,
    cloudError: patch.cloudError,
    cloudProvider: input.provider
  })
  if (options?.emit !== false) {
    input.onStatusChange?.({
      recordingId: input.recordingId,
      cloudStatus: patch.cloudStatus,
      cloudError: patch.cloudError,
      cloudProvider: input.provider
    })
  }
}

function mergeUploads(
  existing: RecordingUploads | undefined,
  incoming: RecordingUploads
): RecordingUploads {
  const next: RecordingUploads = { ...existing }
  if (incoming.google) {
    next.google = {
      folderId: incoming.google.folderId,
      files: { ...existing?.google?.files, ...incoming.google.files }
    }
  }
  if (incoming.microsoft) {
    next.microsoft = {
      files: { ...existing?.microsoft?.files, ...incoming.microsoft.files }
    }
  }
  return next
}

async function runUpload(input: UploadRecordingInput, force: boolean): Promise<void> {
  if (input.getActiveRecordingId?.() === input.recordingId) {
    throw new Error('Stop the recording before uploading it.')
  }
  await migrateLibraryFolder(input.recordingsRoot, input.recordingId, {
    getActiveRecordingId: input.getActiveRecordingId
  })
  const initialMeta = await readMeta(input.recordingsRoot, input.recordingId)
  if (!initialMeta) throw new Error('That recording was not found.')
  const layout = recordingLayout(input.recordingsRoot, input.recordingId)
  const audio = await resolveLibraryAudio(layout.dir)
  const files = await presentFiles(layout, audio)
  if (files.length === 0) throw new Error('There is no file to upload yet.')
  const token = await input.getAccess(force)
  if (input.provider === 'google') {
    const folderId =
      initialMeta.uploads?.google?.folderId ||
      (await ensureMeetrecFolder(token, input.fetchImpl, input.retry))
    for (const file of files) {
      const currentMeta = (await readMeta(input.recordingsRoot, input.recordingId)) ?? initialMeta
      const id = await withFileChunkSource(file.path, (source) =>
        uploadDriveFile({
          accessToken: token,
          folderId,
          name: artifactName({
            ...currentMeta,
            kind: file.kind,
            audioExtension: file.audioExtension
          }),
          mimeType: file.mime,
          source,
          fileId: currentMeta.uploads?.google?.files[file.kind],
          fetchImpl: input.fetchImpl,
          retry: input.retry
        })
      )
      await patchCloudMeta(
        input,
        {
          uploads: { google: { folderId, files: { [file.kind]: id } } },
          cloudStatus: 'uploading',
          cloudError: null
        },
        { emit: false }
      )
    }
    return
  }
  for (const file of files) {
    const currentMeta = (await readMeta(input.recordingsRoot, input.recordingId)) ?? initialMeta
    const name = artifactName({
      ...currentMeta,
      kind: file.kind,
      audioExtension: file.audioExtension
    })
    const id = await withFileChunkSource(file.path, (source) =>
      uploadOneDriveFile({
        accessToken: token,
        name,
        source,
        fetchImpl: input.fetchImpl,
        retry: input.retry
      })
    )
    await patchCloudMeta(
      input,
      {
        uploads: { microsoft: { files: { [file.kind]: id } } },
        cloudStatus: 'uploading',
        cloudError: null
      },
      { emit: false }
    )
  }
}

async function presentFiles(
  layout: {
    transcriptPath: string
    summaryPath: string
  },
  audio: { path: string; fileName: string; mime: string } | null
): Promise<FileSpec[]> {
  const specs: FileSpec[] = [
    { kind: 'transcript', path: layout.transcriptPath, mime: 'application/json' },
    { kind: 'summary', path: layout.summaryPath, mime: 'text/markdown' }
  ]
  if (audio) {
    specs.unshift({
      kind: 'audio',
      path: audio.path,
      mime: audio.mime,
      audioExtension: audio.fileName === CAPTURE_AUDIO_FILE ? 'wav' : 'mp3'
    })
  }
  const present: FileSpec[] = []
  for (const spec of specs) {
    if (!(await fileExists(spec.path))) continue
    present.push(spec)
  }
  return present
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

export type { RecordingMeta }
