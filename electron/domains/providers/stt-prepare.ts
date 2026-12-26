import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { resolveFfmpegBinary } from '../../capture/ffmpeg-binary'
import { runFfmpeg as runCapturedFfmpeg, runFfmpegStderr } from '../../capture/ffmpeg-run'

/** Speech models prefer 16 kHz mono; 48 kbps MP3 keeps 3-hour uploads ~65 MB and uniform. */
export const STT_SAMPLE_RATE = 16_000
export const STT_BITRATE = '48k'
export const STT_MIME = 'audio/mpeg'
export const STT_EXT = 'mp3'
/** Peak volume at or below -60 dBFS indicates a silent/unused track (skip paid STT). */
export const STT_SILENT_TRACK_MAX_DB = -60

const COMPRESS_FAILURE = 'Could not compress the recording for speech-to-text.'
const SPLIT_TRACKS_FAILURE = 'Could not split dual-track audio for speech-to-text.'
const MEAN_VOLUME_RE = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i
const MAX_VOLUME_RE = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i

export interface PreparedSttAudio {
  path: string
  mimeType: string
  fileName: string
  bitrate: string
  cleanup: () => Promise<void>
}

export interface TrackEnergyDb {
  meanVolumeDb: number | null
  maxVolumeDb: number | null
}

export interface PreparedDualTrackStream {
  path: string
  fileName: string
  silent: boolean
  energy: TrackEnergyDb
}

export interface PreparedDualTrackSttAudio {
  local: PreparedDualTrackStream
  remote: PreparedDualTrackStream
  mimeType: string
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
 * Split a stereo dual-track recording (`L`=local mic, `R`=remote loopback) into two
 * independent 16 kHz mono 48 kbps MP3 streams in one ffmpeg pass.
 */
export function sttDualTrackSplitArgs(
  inputPath: string,
  localOutPath: string,
  remoteOutPath: string
): string[] {
  return [
    '-hide_banner',
    '-y',
    '-i',
    inputPath,
    '-filter_complex',
    'channelsplit=channel_layout=stereo[L][R]',
    '-map',
    '[L]',
    '-ac',
    '1',
    '-ar',
    String(STT_SAMPLE_RATE),
    '-c:a',
    'libmp3lame',
    '-b:a',
    STT_BITRATE,
    localOutPath,
    '-map',
    '[R]',
    '-ac',
    '1',
    '-ar',
    String(STT_SAMPLE_RATE),
    '-c:a',
    'libmp3lame',
    '-b:a',
    STT_BITRATE,
    remoteOutPath
  ]
}

export function parseVolumeDetectDb(stderr: string): TrackEnergyDb {
  const meanMatch = MEAN_VOLUME_RE.exec(stderr)
  const maxMatch = MAX_VOLUME_RE.exec(stderr)
  const mean = meanMatch ? Number(meanMatch[1]) : Number.NaN
  const max = maxMatch ? Number(maxMatch[1]) : Number.NaN
  return {
    meanVolumeDb: Number.isFinite(mean) ? mean : null,
    maxVolumeDb: Number.isFinite(max) ? max : null
  }
}

export function isTrackSilent(
  energy: TrackEnergyDb,
  maxDbThreshold = STT_SILENT_TRACK_MAX_DB
): boolean {
  if (energy.maxVolumeDb === null) return false
  return energy.maxVolumeDb <= maxDbThreshold
}

export async function probeTrackEnergyDb(
  trackPath: string,
  options?: {
    resolveFfmpeg?: () => Promise<string>
    runFfmpegStderr?: (ffmpeg: string, args: string[]) => Promise<string>
  }
): Promise<TrackEnergyDb> {
  const resolveFfmpeg = options?.resolveFfmpeg ?? (() => resolveFfmpegBinary())
  const runStderr =
    options?.runFfmpegStderr ??
    ((ffmpeg: string, args: string[]) =>
      runFfmpegStderr(ffmpeg, args, 'Could not measure track audio energy.'))
  try {
    const ffmpeg = await resolveFfmpeg()
    const stderr = await runStderr(ffmpeg, [
      '-hide_banner',
      '-i',
      trackPath,
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-'
    ])
    return parseVolumeDetectDb(stderr)
  } catch {
    return { meanVolumeDb: null, maxVolumeDb: null }
  }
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

/**
 * Split a stereo dual-track recording into two 16 kHz mono 48 kbps MP3 streams
 * (`local.mp3` = Left/mic, `remote.mp3` = Right/loopback) and measure each track's energy.
 */
export async function prepareDualTrackSttUpload(
  audioPath: string,
  options?: {
    resolveFfmpeg?: () => Promise<string>
    runFfmpeg?: (ffmpeg: string, args: string[]) => Promise<void>
    probeEnergy?: (trackPath: string) => Promise<TrackEnergyDb>
    silentThresholdDb?: number
  }
): Promise<PreparedDualTrackSttAudio> {
  const resolveFfmpeg = options?.resolveFfmpeg ?? (() => resolveFfmpegBinary())
  const runFfmpeg =
    options?.runFfmpeg ??
    ((ffmpeg: string, args: string[]) => runSttFfmpeg(ffmpeg, args, SPLIT_TRACKS_FAILURE))
  const dir = await mkdtemp(join(tmpdir(), 'meetrec-stt-dual-'))
  const localFileName = `local.${STT_EXT}`
  const remoteFileName = `remote.${STT_EXT}`
  const localPath = join(dir, localFileName)
  const remotePath = join(dir, remoteFileName)
  const cleanup = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true })
  }
  try {
    const ffmpeg = await resolveFfmpeg()
    await runFfmpeg(ffmpeg, sttDualTrackSplitArgs(audioPath, localPath, remotePath))
    const probe =
      options?.probeEnergy ??
      ((trackPath: string) => probeTrackEnergyDb(trackPath, { resolveFfmpeg: async () => ffmpeg }))
    const [localEnergy, remoteEnergy] = await Promise.all([probe(localPath), probe(remotePath)])
    const threshold = options?.silentThresholdDb ?? STT_SILENT_TRACK_MAX_DB
    return {
      local: {
        path: localPath,
        fileName: localFileName,
        silent: isTrackSilent(localEnergy, threshold),
        energy: localEnergy
      },
      remote: {
        path: remotePath,
        fileName: remoteFileName,
        silent: isTrackSilent(remoteEnergy, threshold),
        energy: remoteEnergy
      },
      mimeType: STT_MIME,
      bitrate: STT_BITRATE,
      cleanup
    }
  } catch (error) {
    await cleanup()
    throw error instanceof Error ? error : new Error(SPLIT_TRACKS_FAILURE)
  }
}

function spawnFfmpeg(ffmpeg: string, args: string[]): Promise<void> {
  return runSttFfmpeg(ffmpeg, args, COMPRESS_FAILURE)
}

export function runSttFfmpeg(ffmpeg: string, args: string[], failure: string): Promise<void> {
  return runCapturedFfmpeg(ffmpeg, args, failure)
}
