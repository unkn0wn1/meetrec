import { join } from 'node:path'

export const LIBRARY_AUDIO_FILE = 'audio.mp3'
export const CAPTURE_AUDIO_FILE = 'audio.wav'
export const LIBRARY_MP3_PARTIAL = 'audio.mp3.partial'
export const LIBRARY_AUDIO_TMP_FILE = 'audio.mp3.tmp'
export const SEGMENTS_DIR = 'segments'
export const SEGMENT_PATTERN = 'seg-%05d.mp3'
export const SESSION_JOURNAL_FILE = 'session.json'
export const META_FILE = 'meta.json'
export const TRANSCRIPT_FILE = 'transcript.json'
export const STT_CHECKPOINT_FILE = 'stt-checkpoint.json'
export const SUMMARY_FILE = 'summary.md'

export interface RecordingLayout {
  dir: string
  /** Durable library file after a successful stop (`audio.mp3`). */
  audioPath: string
  /** Legacy PCM path used by older WAV recordings and background migration. */
  captureAudioPath: string
  /** Rolling live MP3 segments folder during active capture. */
  segmentsDir: string
  /** FFmpeg segment output pattern (`segments/seg-%05d.mp3`). */
  segmentPatternPath: string
  /** Atomic session journal (`session.json`) present only while recording/finalizing. */
  sessionPath: string
  metaPath: string
  transcriptPath: string
  sttCheckpointPath: string
  summaryPath: string
}

export function recordingLayout(recordingsDir: string, id: string): RecordingLayout {
  const dir = join(recordingsDir, id)
  const segmentsDir = join(dir, SEGMENTS_DIR)
  return {
    dir,
    audioPath: join(dir, LIBRARY_AUDIO_FILE),
    captureAudioPath: join(dir, CAPTURE_AUDIO_FILE),
    segmentsDir,
    segmentPatternPath: join(segmentsDir, SEGMENT_PATTERN),
    sessionPath: join(dir, SESSION_JOURNAL_FILE),
    metaPath: join(dir, META_FILE),
    transcriptPath: join(dir, TRANSCRIPT_FILE),
    sttCheckpointPath: join(dir, STT_CHECKPOINT_FILE),
    summaryPath: join(dir, SUMMARY_FILE)
  }
}

/** Protocol allowlist. Anything else, including the encode partial, is not servable. */
export function libraryAudioContentType(fileName: string): 'audio/mpeg' | 'audio/wav' | null {
  if (fileName === LIBRARY_AUDIO_FILE) return 'audio/mpeg'
  if (fileName === CAPTURE_AUDIO_FILE) return 'audio/wav'
  return null
}

export function idFromFlatWav(fileName: string): string | null {
  if (!fileName.endsWith('.wav')) return null
  const id = fileName.slice(0, -'.wav'.length)
  if (!id || id.includes('/') || id.includes('\\')) return null
  return id
}

export function startedAtFromRecordingId(id: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/.exec(id)
  if (!match) return null
  const stamp = match[1]
  if (!stamp) return null
  const iso = `${stamp.slice(0, 10)}T${stamp.slice(11, 13)}:${stamp.slice(14, 16)}:${stamp.slice(17, 19)}.${stamp.slice(20, 23)}Z`
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return null
  return new Date(parsed).toISOString()
}
