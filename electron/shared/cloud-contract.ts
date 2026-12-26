export type CloudUploadStatus = 'uploaded' | 'uploading' | 'failed'
export type CloudUploadProvider = 'google' | 'microsoft'

export interface CloudUploadResult {
  ok: boolean
  message: string
}

export interface CloudUploadInput {
  recordingId: string
  provider: CloudUploadProvider
}

export interface CloudSetUploadInput {
  provider: CloudUploadProvider
  enabled: boolean
}

export interface CloudStatusChangeEvent {
  recordingId: string
  cloudStatus: CloudUploadStatus
  cloudError: string | null
  cloudProvider: CloudUploadProvider | null
}
