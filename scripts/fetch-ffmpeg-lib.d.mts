export type FfmpegPlatform = 'linux' | 'win'

export const DEFAULT_FFMPEG_TAG: string
export const DEFAULT_FFMPEG_RELEASES_BASE: string

export interface FfmpegPlatformSpec {
  id: string
  binary: string
  defaultArchive: string
  fallbackPattern: RegExp
  pulse: boolean
}

export const FFMPEG_PLATFORMS: Record<FfmpegPlatform, FfmpegPlatformSpec>

export interface ResolvedFetchConfig {
  platform: FfmpegPlatform
  id: string
  binary: string
  pulse: boolean
  tag: string
  baseUrl: string
  archive: string
  explicitArchive: boolean
  pinnedSha256: string | null
  archiveUrl: string
  checksumsUrl: string
}

export function selectedPlatforms(argv: string[], nodePlatform?: string): FfmpegPlatform[]
export function hostPlatform(nodePlatform?: string): FfmpegPlatform
export function resolveFetchConfig(
  platform: FfmpegPlatform,
  env?: Record<string, string | undefined>
): ResolvedFetchConfig
export function parseChecksumsFile(text: string): Map<string, string>
export function resolveChecksumEntry(
  checksumsText: string,
  platform: FfmpegPlatform,
  requestedArchive: string,
  explicitArchive?: boolean
): { archive: string; sha256: string }
export function buildSourceText(info: {
  tag: string
  archive: string
  url: string
  sha256: string
  checksumSource: string
}): string
