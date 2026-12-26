import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { resolveFfmpegBinary } from '../../capture/ffmpeg-binary'
import { runFfmpeg as runCapturedFfmpeg } from '../../capture/ffmpeg-run'

/** Speech models prefer 16 kHz mono; 48 kbps MP3 keeps 3-hour uploads ~65 MB and uniform. */
export const STT_SAMPLE_RATE = 16_000
export const STT_BITRATE = '48k'
export const STT_MIME = 'audio/mpeg'
export const STT_EXT = 'mp3'

const COMPRESS_FAILURE = 'Could not compress the recording for speech-to-text.'

export interface PreparedSttAudio {
  path: string
  mimeType: string
  fileName: string
  bitrate: string
  cleanup: () => Promise<void>
}

export function sttPrepareArgs(inputPath: string, outputPath: string): string[] {
  return [
    '-hide_banner',
    '-y',
    '-i',
    inputPath,
    '-ac',
    '1',
    '-ar',
    String(STT_SAMPLE_RATE),
    '-c:a',
    'libmp3lame',
    '-b:a',
    STT_BITRATE,
    outputPath
  ]
}

/**
 * Re-encode any recording (WAV or library MP3) into a uniform 16 kHz mono 48 kbps MP3
 * inside a temporary directory so uploads stay compact and never mutate library audio.
 */
export async function prepareSttUpload(
  audioPath: string,
  options?: {
    resolveFfmpeg?: () => Promise<string>
    runFfmpeg?: (ffmpeg: string, args: string[]) => Promise<void>
  }
): Promise<PreparedSttAudio> {
  const resolveFfmpeg = options?.resolveFfmpeg ?? (() => resolveFfmpegBinary())
  const runFfmpeg = options?.runFfmpeg ?? spawnFfmpeg
  const dir = await mkdtemp(join(tmpdir(), 'meetrec-stt-'))
  const ext = extname(audioPath)
  const stem = (ext ? basename(audioPath, ext) : basename(audioPath)) || 'audio'
  const fileName = `${stem}.${STT_EXT}`
  const path = join(dir, fileName)
  const cleanup = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true })
  }
  try {
    const ffmpeg = await resolveFfmpeg()
    await runFfmpeg(ffmpeg, sttPrepareArgs(audioPath, path))
  } catch (error) {
    await cleanup()
    throw error instanceof Error ? error : new Error(COMPRESS_FAILURE)
  }
  return { path, mimeType: STT_MIME, fileName, bitrate: STT_BITRATE, cleanup }
}

function spawnFfmpeg(ffmpeg: string, args: string[]): Promise<void> {
  return runSttFfmpeg(ffmpeg, args, COMPRESS_FAILURE)
}

export function runSttFfmpeg(ffmpeg: string, args: string[], failure: string): Promise<void> {
  return runCapturedFfmpeg(ffmpeg, args, failure)
}
