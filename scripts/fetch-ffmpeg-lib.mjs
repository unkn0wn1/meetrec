/**
 * Pure URL resolution, config parsing, and BtbN checksums.sha256 parsing helpers
 * for scripts/fetch-ffmpeg.mjs.
 */

export const DEFAULT_FFMPEG_TAG = 'latest'
export const DEFAULT_FFMPEG_RELEASES_BASE =
  'https://github.com/BtbN/FFmpeg-Builds/releases/download'

const SHA256_RE = /^[0-9a-f]{64}$/i

/**
 * @typedef {'linux' | 'win'} FfmpegPlatform
 */

/** @type {Record<FfmpegPlatform, { id: string, binary: string, defaultArchive: string, fallbackPattern: RegExp, pulse: boolean }>} */
export const FFMPEG_PLATFORMS = {
  linux: {
    id: 'linux-x64',
    binary: 'ffmpeg',
    defaultArchive: 'ffmpeg-master-latest-linux64-lgpl.tar.xz',
    fallbackPattern: /^ffmpeg-.*-linux64-lgpl(?:-[\d.]+)?\.tar\.xz$/,
    pulse: true
  },
  win: {
    id: 'win-x64',
    binary: 'ffmpeg.exe',
    defaultArchive: 'ffmpeg-master-latest-win64-lgpl.zip',
    fallbackPattern: /^ffmpeg-.*-win64-lgpl(?:-[\d.]+)?\.zip$/,
    pulse: false
  }
}

/**
 * @param {string[]} argv
 * @param {string} [nodePlatform]
 * @returns {FfmpegPlatform[]}
 */
export function selectedPlatforms(argv, nodePlatform = process.platform) {
  const flag = argv.indexOf('--platform')
  if (flag === -1) {
    if (argv.length > 0) throw new Error(`Unknown argument: ${argv[0]}`)
    return [hostPlatform(nodePlatform)]
  }
  const value = argv[flag + 1]
  const rest = argv.filter((_, index) => index !== flag && index !== flag + 1)
  if (rest.length > 0) throw new Error(`Unknown argument: ${rest[0]}`)
  if (value === 'linux' || value === 'win') return [value]
  if (value === 'all') return ['linux', 'win']
  throw new Error('Use --platform linux, win, or all.')
}

/**
 * @param {string} [nodePlatform]
 * @returns {FfmpegPlatform}
 */
export function hostPlatform(nodePlatform = process.platform) {
  if (nodePlatform === 'linux') return 'linux'
  if (nodePlatform === 'win32') return 'win'
  throw new Error('Pass --platform linux, win, or all.')
}

/**
 * @param {FfmpegPlatform} platform
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveFetchConfig(platform, env = process.env) {
  const spec = FFMPEG_PLATFORMS[platform]
  if (!spec) throw new Error(`Unsupported ffmpeg platform: ${platform}`)

  const tag = (env.MEETREC_FFMPEG_TAG || DEFAULT_FFMPEG_TAG).trim() || DEFAULT_FFMPEG_TAG
  const rawBaseUrl = env.MEETREC_FFMPEG_BASE_URL?.trim()
  const baseUrl = rawBaseUrl
    ? rawBaseUrl.replace(/\/+$/, '')
    : `${DEFAULT_FFMPEG_RELEASES_BASE}/${encodeURIComponent(tag)}`

  const platformArchiveKey =
    platform === 'linux' ? 'MEETREC_FFMPEG_LINUX_ARCHIVE' : 'MEETREC_FFMPEG_WIN_ARCHIVE'
  const rawArchive = env[platformArchiveKey]?.trim() || env.MEETREC_FFMPEG_ARCHIVE?.trim() || ''
  const explicitArchive = rawArchive.length > 0
  const archive = explicitArchive ? rawArchive : spec.defaultArchive

  const platformShaKey =
    platform === 'linux' ? 'MEETREC_FFMPEG_LINUX_SHA256' : 'MEETREC_FFMPEG_WIN_SHA256'
  const rawSha = env[platformShaKey]?.trim() || env.MEETREC_FFMPEG_SHA256?.trim() || ''
  let pinnedSha256 = null
  if (rawSha) {
    if (!SHA256_RE.test(rawSha)) {
      throw new Error(`Invalid SHA-256 override for ${platform}: expected 64 hex characters.`)
    }
    pinnedSha256 = rawSha.toLowerCase()
  }

  return {
    platform,
    id: spec.id,
    binary: spec.binary,
    pulse: spec.pulse,
    tag,
    baseUrl,
    archive,
    explicitArchive,
    pinnedSha256,
    archiveUrl: `${baseUrl}/${archive}`,
    checksumsUrl: `${baseUrl}/checksums.sha256`
  }
}

/**
 * Parses a standard sha256sum file (`<64-hex>  <filename>` or `<64-hex> *<filename>`).
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseChecksumsFile(text) {
  /** @type {Map<string, string>} */
  const map = new Map()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line)
    if (!match) continue
    const hash = match[1].toLowerCase()
    const name = match[2].trim().replace(/^\.\//, '')
    if (!name) continue
    map.set(name, hash)
  }
  return map
}

/**
 * Resolves the target archive name and expected SHA-256 from BtbN's checksums.sha256 text.
 * @param {string} checksumsText
 * @param {FfmpegPlatform} platform
 * @param {string} requestedArchive
 * @param {boolean} [explicitArchive]
 * @returns {{ archive: string, sha256: string }}
 */
export function resolveChecksumEntry(
  checksumsText,
  platform,
  requestedArchive,
  explicitArchive = false
) {
  const entries = parseChecksumsFile(checksumsText)
  const exact = entries.get(requestedArchive)
  if (exact) {
    return { archive: requestedArchive, sha256: exact }
  }
  if (!explicitArchive) {
    const spec = FFMPEG_PLATFORMS[platform]
    const candidates = [...entries.keys()].filter(
      (name) => spec.fallbackPattern.test(name) && !name.includes('-shared')
    )
    const preferred = candidates.find((name) => name.includes('-master-')) ?? candidates[0]
    if (preferred) {
      const sha256 = entries.get(preferred)
      if (sha256) return { archive: preferred, sha256 }
    }
  }
  throw new Error(`Archive ${requestedArchive} was not found in checksums.sha256.`)
}

/**
 * @param {{ tag: string, archive: string, url: string, sha256: string, checksumSource: string }} info
 */
export function buildSourceText(info) {
  return [
    'project: BtbN/FFmpeg-Builds',
    'variant: lgpl-static',
    `tag: ${info.tag}`,
    `archive: ${info.archive}`,
    `url: ${info.url}`,
    `sha256: ${info.sha256}`,
    `checksumSource: ${info.checksumSource}`,
    'license: GNU LGPLv3 (FFmpeg COPYING.LGPLv3, shipped as LICENSE.txt)',
    ''
  ].join('\n')
}
