import { describe, expect, it } from 'vitest'
import {
  bundledSidecarPath,
  devSidecarCandidates,
  resolveSidecarBinary,
  sidecarFileName
} from './sidecar-binary'

describe('sidecar-binary', () => {
  it('picks the platform binary filename and bundled path', () => {
    expect(sidecarFileName('win32')).toBe('meetrec-capture.exe')
    expect(sidecarFileName('linux')).toBe('meetrec-capture')
    expect(bundledSidecarPath('/app/resources', 'win32')).toContain('capture')
    expect(bundledSidecarPath('/app/resources', 'win32')).toContain('meetrec-capture.exe')
  })

  it('prefers MEETREC_CAPTURE_PATH override when present and existing', async () => {
    const resolved = await resolveSidecarBinary({
      platform: 'win32',
      resourcesPath: '/app/resources',
      cwd: '/repo',
      env: { MEETREC_CAPTURE_PATH: 'C:\\dev\\meetrec-capture.exe' },
      exists: async (path) => path === 'C:\\dev\\meetrec-capture.exe'
    })
    expect(resolved).toBe('C:\\dev\\meetrec-capture.exe')
  })

  it('prefers bundled resources/capture/meetrec-capture.exe over dev target', async () => {
    const bundled = bundledSidecarPath('/app/resources', 'win32')
    const [release] = devSidecarCandidates('/repo', 'win32')
    const resolved = await resolveSidecarBinary({
      platform: 'win32',
      resourcesPath: '/app/resources',
      cwd: '/repo',
      env: {},
      exists: async (path) => path === bundled || path === release
    })
    expect(resolved).toBe(bundled)
  })

  it('falls back to native/win-capture/target/release in dev', async () => {
    const [release] = devSidecarCandidates('/repo', 'win32')
    const resolved = await resolveSidecarBinary({
      platform: 'win32',
      resourcesPath: '',
      cwd: '/repo',
      env: {},
      exists: async (path) => path === release
    })
    expect(resolved).toBe(release)
  })

  it('throws a clear message when sidecar is missing', async () => {
    await expect(
      resolveSidecarBinary({
        platform: 'win32',
        resourcesPath: '/app/resources',
        cwd: '/repo',
        env: {},
        exists: async () => false
      })
    ).rejects.toThrow(/meetrec-capture\.exe/)
  })
})
