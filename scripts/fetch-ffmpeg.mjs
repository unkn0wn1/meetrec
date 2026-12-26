#!/usr/bin/env node
/**
 * Download BtbN LGPL-static ffmpeg into vendor/ffmpeg (gitignored).
 * Defaults to BtbN's permanent `latest` release tag and verifies SHA-256
 * against that release's `checksums.sha256` (or explicit MEETREC_FFMPEG_SHA256 pin).
 * dist scripts call this. npm run build does not.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import {
  buildSourceText,
  resolveChecksumEntry,
  resolveFetchConfig,
  selectedPlatforms
} from './fetch-ffmpeg-lib.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = join(ROOT, 'vendor', 'ffmpeg')

main().catch((error) => {
  console.error('[fetch:ffmpeg]', error instanceof Error ? error.message : error)
  process.exitCode = 1
})

async function main() {
  const platforms = selectedPlatforms(process.argv.slice(2))
  /** @type {Map<string, string>} */
  const checksumCache = new Map()
  for (const platform of platforms) {
    await fetchPlatform(platform, checksumCache)
  }
}

/**
 * @param {'linux' | 'win'} platform
 * @param {Map<string, string>} checksumCache
 */
async function fetchPlatform(platform, checksumCache) {
  const config = resolveFetchConfig(platform)
  const resolved = await resolveReleaseArtifact(config, checksumCache)
  const outDir = join(VENDOR, config.id)
  if (await isCurrent(outDir, config.binary, resolved.sha256)) {
    console.log(`[fetch:ffmpeg] ${config.id} already matches ${resolved.archive}`)
    return
  }

  const cacheDir = join(VENDOR, '.cache')
  const archivePath = join(cacheDir, resolved.archive)
  await mkdir(cacheDir, { recursive: true })
  if (!(await hashMatches(archivePath, resolved.sha256))) {
    console.log(`[fetch:ffmpeg] downloading ${resolved.url}`)
    await download(resolved.url, archivePath)
  }
  const actual = await sha256File(archivePath)
  if (actual !== resolved.sha256) {
    await rm(archivePath, { force: true })
    throw new Error(
      `SHA-256 mismatch for ${resolved.archive}: expected ${resolved.sha256}, got ${actual}`
    )
  }

  const extractDir = join(cacheDir, `extract-${config.id}`)
  await rm(extractDir, { recursive: true, force: true })
  await mkdir(extractDir, { recursive: true })
  await extract(archivePath, extractDir)

  const packed = await findPackedBinary(extractDir, config.binary)
  const staging = join(VENDOR, `.${config.id}.partial`)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  const stagedBinary = join(staging, config.binary)
  await copyFile(packed.binary, stagedBinary)
  await chmod(stagedBinary, 0o755)
  const licenses = await copyLicenses(packed.root, staging)
  await assertBinary(stagedBinary, config)
  await writeFile(
    join(staging, 'SOURCE.txt'),
    buildSourceText({
      tag: config.tag,
      archive: resolved.archive,
      url: resolved.url,
      sha256: resolved.sha256,
      checksumSource: resolved.checksumSource
    }),
    'utf8'
  )

  await rm(outDir, { recursive: true, force: true })
  await rename(staging, outDir)
  await rm(extractDir, { recursive: true, force: true })

  const info = await stat(join(outDir, config.binary))
  const mib = (info.size / (1024 * 1024)).toFixed(1)
  console.log(`[fetch:ffmpeg] ${config.id} ready (${mib} MiB, ${licenses.join(', ')})`)
}

/**
 * @param {ReturnType<typeof resolveFetchConfig>} config
 * @param {Map<string, string>} checksumCache
 */
async function resolveReleaseArtifact(config, checksumCache) {
  if (config.pinnedSha256) {
    return {
      archive: config.archive,
      url: config.archiveUrl,
      sha256: config.pinnedSha256,
      checksumSource: 'env-pin'
    }
  }
  let checksumsText = checksumCache.get(config.checksumsUrl)
  if (checksumsText === undefined) {
    console.log(`[fetch:ffmpeg] fetching checksums ${config.checksumsUrl}`)
    const response = await fetch(config.checksumsUrl)
    if (!response.ok) {
      throw new Error(`Failed to fetch checksums (${response.status}) from ${config.checksumsUrl}`)
    }
    checksumsText = await response.text()
    checksumCache.set(config.checksumsUrl, checksumsText)
  }
  const entry = resolveChecksumEntry(
    checksumsText,
    config.platform,
    config.archive,
    config.explicitArchive
  )
  return {
    archive: entry.archive,
    url: `${config.baseUrl}/${entry.archive}`,
    sha256: entry.sha256,
    checksumSource: config.checksumsUrl
  }
}

/**
 * @param {string} outDir
 * @param {string} binary
 * @param {string} expectedSha256
 */
async function isCurrent(outDir, binary, expectedSha256) {
  if (!(await isFile(join(outDir, binary)))) return false
  let text = ''
  try {
    text = await readFile(join(outDir, 'SOURCE.txt'), 'utf8')
  } catch {
    return false
  }
  if (!text.includes(`sha256: ${expectedSha256}`)) return false
  const names = await readdir(outDir)
  return names.some((name) => /^(LICENSE|COPYING)/i.test(name))
}

/**
 * @param {string} path
 * @param {string} expected
 */
async function hashMatches(path, expected) {
  if (!(await isFile(path))) return false
  return (await sha256File(path)) === expected
}

/** @param {string} path */
function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * @param {string} url
 * @param {string} dest
 */
async function download(url, dest) {
  const response = await fetch(url)
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status}) for ${url}`)
  }
  const partial = `${dest}.partial`
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial))
  await rename(partial, dest)
}

/**
 * @param {string} archive
 * @param {string} dest
 */
async function extract(archive, dest) {
  if (archive.endsWith('.zip') && process.platform !== 'win32') {
    await run('python3', [
      '-c',
      'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
      archive,
      dest
    ])
    return
  }
  await run('tar', ['-xf', archive, '-C', dest])
}

/**
 * @param {string} root
 * @param {string} binaryName
 * @returns {Promise<{ root: string, binary: string }>}
 */
async function findPackedBinary(root, binaryName) {
  const direct = join(root, 'bin', binaryName)
  if (await isFile(direct)) return { root, binary: direct }
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const nestedRoot = join(root, entry.name)
    const nested = join(nestedRoot, 'bin', binaryName)
    if (await isFile(nested)) return { root: nestedRoot, binary: nested }
  }
  throw new Error(`Archive did not contain bin/${binaryName}`)
}

/**
 * @param {string} root
 * @param {string} dest
 * @returns {Promise<string[]>}
 */
async function copyLicenses(root, dest) {
  /** @type {string[]} */
  const copied = []
  for (const dir of [root, join(root, 'doc')]) {
    let names
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!/^(LICENSE|COPYING)/i.test(name)) continue
      const from = join(dir, name)
      if (!(await isFile(from))) continue
      if (copied.includes(name)) continue
      await copyFile(from, join(dest, name))
      copied.push(name)
    }
  }
  if (copied.length === 0) {
    throw new Error('Archive did not include a LICENSE or COPYING file')
  }
  return copied
}

/**
 * @param {string} binary
 * @param {{ binary: string, pulse: boolean }} build
 */
async function assertBinary(binary, build) {
  const header = Buffer.alloc(4)
  const stream = createReadStream(binary, { start: 0, end: 3 })
  await new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    stream.on('data', (chunk) => chunks.push(/** @type {Buffer} */ (chunk)))
    stream.on('error', reject)
    stream.on('end', () => {
      Buffer.concat(chunks).copy(header)
      resolve(undefined)
    })
  })
  if (build.binary.endsWith('.exe')) {
    if (header.subarray(0, 2).toString('ascii') !== 'MZ') {
      throw new Error('ffmpeg.exe is not a Windows executable')
    }
    return
  }
  if (header.toString('ascii') !== '\u007fELF') {
    throw new Error('ffmpeg is not a Linux ELF executable')
  }
  if (!build.pulse || process.platform !== 'linux') return
  const listed = await commandText(binary, ['-hide_banner', '-demuxers'])
  if (!listsPulseInput(listed)) {
    throw new Error('This ffmpeg build has no pulse demuxer. Linux capture needs it.')
  }
}

/** @param {string} text */
function listsPulseInput(text) {
  return text.split(/\r?\n/).some((line) => {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 2 || !parts[0].startsWith('D')) return false
    const name = parts[1] === 'd' ? parts[2] : parts[1]
    return name === 'pulse'
  })
}

/** @param {string} path */
async function isFile(path) {
  try {
    const info = await stat(path)
    return info.isFile()
  } catch {
    return false
  }
}

/**
 * @param {string} cmd
 * @param {string[]} args
 */
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit' })
    child.once('error', (error) => {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        reject(new Error(`${cmd} is not installed.`))
        return
      }
      reject(error)
    })
    child.once('exit', (code) => {
      if (code === 0) resolve(undefined)
      else reject(new Error(`${cmd} exited ${code ?? 'unknown'}`))
    })
  })
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function commandText(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    /** @type {Buffer[]} */
    const chunks = []
    child.stdout?.on('data', (chunk) => chunks.push(chunk))
    child.stderr?.on('data', (chunk) => chunks.push(chunk))
    child.once('error', reject)
    child.once('exit', (code) => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (code !== 0) {
        reject(new Error(text.trim() || `${cmd} exited ${code ?? 'unknown'}`))
        return
      }
      resolve(text)
    })
  })
}
