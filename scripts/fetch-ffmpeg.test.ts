import { describe, expect, it } from 'vitest'
import {
  buildSourceText,
  DEFAULT_FFMPEG_TAG,
  parseChecksumsFile,
  resolveChecksumEntry,
  resolveFetchConfig,
  selectedPlatforms
} from './fetch-ffmpeg-lib.mjs'

const SAMPLE_CHECKSUMS = [
  '# BtbN FFmpeg-Builds SHA-256 checksums',
  '1f07c2fc7919692370272e71a98f357d9eee44182d3d653b3c0c2e76961e5555  ffmpeg-master-latest-linux64-lgpl.tar.xz',
  'f2cd5d87791ac08aef465b20c90825b685eb4ae49f2e582f69ec0fde5a2dfc62  ffmpeg-master-latest-linux64-lgpl-shared.tar.xz',
  'FD79458E1FB371365BC80DF1A7638A14F8E20FCC88D48EE8A0BD330036B6D6A5 *./ffmpeg-master-latest-win64-lgpl.zip',
  '07b49236d3823934603db0e3eb04b0b02467daad0b1894b3e1d9e689844bea95  ffmpeg-n9.1-latest-win64-lgpl-9.1.zip'
].join('\n')

describe('fetch-ffmpeg URL and env resolution', () => {
  it('defaults to BtbN permanent latest release tag and LGPL static archives', () => {
    expect(DEFAULT_FFMPEG_TAG).toBe('latest')
    const linux = resolveFetchConfig('linux', {})
    expect(linux.tag).toBe('latest')
    expect(linux.archive).toBe('ffmpeg-master-latest-linux64-lgpl.tar.xz')
    expect(linux.archiveUrl).toBe(
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-lgpl.tar.xz'
    )
    expect(linux.checksumsUrl).toBe(
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256'
    )
    expect(linux.pinnedSha256).toBeNull()

    const win = resolveFetchConfig('win', {})
    expect(win.archive).toBe('ffmpeg-master-latest-win64-lgpl.zip')
    expect(win.archiveUrl).toBe(
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip'
    )
  })

  it('supports MEETREC_FFMPEG_TAG, MEETREC_FFMPEG_BASE_URL, and MEETREC_FFMPEG_SHA256 overrides', () => {
    const customTag = resolveFetchConfig('linux', {
      MEETREC_FFMPEG_TAG: 'autobuild-2026-12-20-12-00'
    })
    expect(customTag.baseUrl).toBe(
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-20-12-00'
    )

    const pin = 'A'.repeat(64)
    const customBase = resolveFetchConfig('win', {
      MEETREC_FFMPEG_BASE_URL: 'https://mirror.internal/ffmpeg///',
      MEETREC_FFMPEG_SHA256: pin
    })
    expect(customBase.baseUrl).toBe('https://mirror.internal/ffmpeg')
    expect(customBase.checksumsUrl).toBe('https://mirror.internal/ffmpeg/checksums.sha256')
    expect(customBase.pinnedSha256).toBe('a'.repeat(64))

    expect(() =>
      resolveFetchConfig('linux', { MEETREC_FFMPEG_SHA256: 'not-a-valid-hash' })
    ).toThrow(/expected 64 hex characters/i)
  })

  it('parses CLI platform flags cleanly', () => {
    expect(selectedPlatforms(['--platform', 'linux'])).toEqual(['linux'])
    expect(selectedPlatforms(['--platform', 'win'])).toEqual(['win'])
    expect(selectedPlatforms(['--platform', 'all'])).toEqual(['linux', 'win'])
    expect(selectedPlatforms([], 'linux')).toEqual(['linux'])
    expect(selectedPlatforms([], 'win32')).toEqual(['win'])
    expect(() => selectedPlatforms(['--platform', 'macos'])).toThrow(/Use --platform/)
  })
})

describe('fetch-ffmpeg checksums.sha256 parsing', () => {
  it('parses standard and binary-mode sha256sum lines and strips leading ./', () => {
    const map = parseChecksumsFile(SAMPLE_CHECKSUMS)
    expect(map.get('ffmpeg-master-latest-linux64-lgpl.tar.xz')).toBe(
      '1f07c2fc7919692370272e71a98f357d9eee44182d3d653b3c0c2e76961e5555'
    )
    expect(map.get('ffmpeg-master-latest-win64-lgpl.zip')).toBe(
      'fd79458e1fb371365bc80df1a7638a14f8e20fcc88d48ee8a0bd330036b6d6a5'
    )
  })

  it('resolves exact archive matches and falls back to non-shared LGPL static archives on custom tags', () => {
    const exact = resolveChecksumEntry(
      SAMPLE_CHECKSUMS,
      'linux',
      'ffmpeg-master-latest-linux64-lgpl.tar.xz'
    )
    expect(exact).toEqual({
      archive: 'ffmpeg-master-latest-linux64-lgpl.tar.xz',
      sha256: '1f07c2fc7919692370272e71a98f357d9eee44182d3d653b3c0c2e76961e5555'
    })

    const datedAutobuild = [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  ffmpeg-n9.1-3-g123456-linux64-lgpl-shared-9.1.tar.xz',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  ffmpeg-n9.1-3-g123456-linux64-lgpl-9.1.tar.xz'
    ].join('\n')
    const fallback = resolveChecksumEntry(
      datedAutobuild,
      'linux',
      'ffmpeg-master-latest-linux64-lgpl.tar.xz',
      false
    )
    expect(fallback).toEqual({
      archive: 'ffmpeg-n9.1-3-g123456-linux64-lgpl-9.1.tar.xz',
      sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    })

    expect(() => resolveChecksumEntry(SAMPLE_CHECKSUMS, 'linux', 'missing.tar.xz', true)).toThrow(
      /was not found in checksums\.sha256/
    )
  })

  it('writes reproducible SOURCE.txt metadata', () => {
    const text = buildSourceText({
      tag: 'latest',
      archive: 'ffmpeg-master-latest-linux64-lgpl.tar.xz',
      url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-lgpl.tar.xz',
      sha256: '1f07c2fc7919692370272e71a98f357d9eee44182d3d653b3c0c2e76961e5555',
      checksumSource:
        'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256'
    })
    expect(text).toContain('tag: latest')
    expect(text).toContain(
      'sha256: 1f07c2fc7919692370272e71a98f357d9eee44182d3d653b3c0c2e76961e5555'
    )
    expect(text).toContain('checksumSource:')
  })
})
