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

  await setCloudStatus(input, 'uploading', null)

  try {
    await runUpload(input, false)
    await setCloudStatus(input, 'uploaded', null)
    return { ok: true, message: 'Uploaded.' }
  } catch (error) {
    if (error instanceof CloudHttpError && error.status === 401) {
      try {
        await runUpload(input, true)
        await setCloudStatus(input, 'uploaded', null)
        return { ok: true, message: 'Uploaded.' }
      } catch (retryError) {
        const message = sanitizeCloudError(retryError)
        await setCloudStatus(input, 'failed', message)
        return { ok: false, message }
      }
    }
    const message = sanitizeCloudError(error)
    await setCloudStatus(input, 'failed', message)
    return { ok: false, message }
  }
}

async function setCloudStatus(
  input: UploadRecordingInput,
  cloudStatus: CloudUploadStatus,
  cloudError: string | null
): Promise<void> {
  const existing = await readMeta(input.recordingsRoot, input.recordingId)
  if (!existing) return
  await writeMeta(input.recordingsRoot, {
    ...existing,
    cloudStatus,
    cloudError,
    cloudProvider: input.provider
  })
  input.onStatusChange?.({
    recordingId: input.recordingId,
    cloudStatus,
    cloudError,
    cloudProvider: input.provider
  })
}

async function runUpload(input: UploadRecordingInput, force: boolean): Promise<void> {
  if (input.getActiveRecordingId?.() === input.recordingId) {
    throw new Error('Stop the recording before uploading it.')
  }
  await migrateLibraryFolder(input.recordingsRoot, input.recordingId, {
    getActiveRecordingId: input.getActiveRecordingId
  })
  const meta = await readMeta(input.recordingsRoot, input.recordingId)
  if (!meta) throw new Error('That recording was not found.')
  const layout = recordingLayout(input.recordingsRoot, input.recordingId)
  const audio = await resolveLibraryAudio(layout.dir)
  const files = await presentFiles(layout, audio)
  if (files.length === 0) throw new Error('There is no file to upload yet.')
  const token = await input.getAccess(force)
  if (input.provider === 'google') {
    const folderId =
      meta.uploads?.google?.folderId ||
      (await ensureMeetrecFolder(token, input.fetchImpl, input.retry))
    let uploads = withFolder(meta.uploads, folderId)
    for (const file of files) {
      const id = await withFileChunkSource(file.path, (source) =>
        uploadDriveFile({
          accessToken: token,
          folderId,
          name: artifactName({ ...meta, kind: file.kind, audioExtension: file.audioExtension }),
          mimeType: file.mime,
          source,
          fileId: uploads.google?.files[file.kind],
          fetchImpl: input.fetchImpl,
          retry: input.retry
        })
      )
      uploads = {
        ...uploads,
        google: {
          folderId,
          files: { ...uploads.google?.files, [file.kind]: id }
        }
      }
      await writeMeta(input.recordingsRoot, {
        ...meta,
        uploads,
        cloudStatus: 'uploading',
        cloudError: null,
        cloudProvider: input.provider
      })
      meta.uploads = uploads
    }
    return
  }
  let uploads = meta.uploads ?? {}
  for (const file of files) {
    const name = artifactName({ ...meta, kind: file.kind, audioExtension: file.audioExtension })
    const id = await withFileChunkSource(file.path, (source) =>
      uploadOneDriveFile({
        accessToken: token,
        name,
        source,
        fetchImpl: input.fetchImpl,
        retry: input.retry
      })
    )
    uploads = {
      ...uploads,
      microsoft: { files: { ...uploads.microsoft?.files, [file.kind]: id } }
    }
    await writeMeta(input.recordingsRoot, {
      ...meta,
      uploads,
      cloudStatus: 'uploading',
      cloudError: null,
      cloudProvider: input.provider
    })
    meta.uploads = uploads
  }
}

function withFolder(uploads: RecordingUploads | undefined, folderId: string): RecordingUploads {
  return {
    ...uploads,
    google: { folderId, files: { ...uploads?.google?.files } }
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
