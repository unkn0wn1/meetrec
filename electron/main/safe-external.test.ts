import { describe, expect, it, vi } from 'vitest'
import {
  isAllowedRendererNavigation,
  openSafeExternalUrl,
  parseSafeExternalUrl
} from './safe-external'

describe('parseSafeExternalUrl & openSafeExternalUrl', () => {
  it('allows valid https URLs including OAuth authorization links', async () => {
    const openImpl = vi.fn(async () => undefined)
    const googleAuth = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&scope=openid'
    expect(parseSafeExternalUrl(googleAuth)).toBe(googleAuth)
    await expect(openSafeExternalUrl(googleAuth, openImpl)).resolves.toBe(true)
    expect(openImpl).toHaveBeenCalledWith(googleAuth)
  })

  it.each([
    'http://example.com',
    'file:///etc/passwd',
    'file://server/share/evil.exe',
    'javascript:alert(1)',
    'ms-msdt:/id PCWDiagnostic',
    'smb://fileserver/share',
    '\\\\server\\share\\file.exe',
    'data:text/html,<script>alert(1)</script>',
    'https://example.com/\r\nSet-Cookie: a=b',
    'https://example.com/\u0000evil',
    'not a url',
    ''
  ])('rejects unsafe external URL: %s', async (badUrl) => {
    const openImpl = vi.fn(async () => undefined)
    expect(parseSafeExternalUrl(badUrl)).toBeNull()
    await expect(openSafeExternalUrl(badUrl, openImpl)).resolves.toBe(false)
    expect(openImpl).not.toHaveBeenCalled()
  })
})

describe('isAllowedRendererNavigation', () => {
  it('permits only the packaged renderer index.html in production', () => {
    const target = {
      devOrigin: null,
      rendererHtmlUrl: 'file:///opt/meetrec/resources/app.asar/out/renderer/index.html'
    }
    expect(
      isAllowedRendererNavigation(
        'file:///opt/meetrec/resources/app.asar/out/renderer/index.html#/library',
        target
      )
    ).toBe(true)
    expect(isAllowedRendererNavigation('file:///etc/passwd', target)).toBe(false)
    expect(isAllowedRendererNavigation('https://evil.example.com/', target)).toBe(false)
    expect(isAllowedRendererNavigation('javascript:alert(1)', target)).toBe(false)
  })

  it('permits only the local dev server origin in dev mode', () => {
    const target = {
      devOrigin: 'http://localhost:5173',
      rendererHtmlUrl: 'file:///app/out/renderer/index.html'
    }
    expect(isAllowedRendererNavigation('http://localhost:5173/#/settings', target)).toBe(true)
    expect(isAllowedRendererNavigation('http://localhost:5174/', target)).toBe(false)
    expect(isAllowedRendererNavigation('https://evil.example.com/', target)).toBe(false)
    expect(isAllowedRendererNavigation('file:///app/out/renderer/index.html', target)).toBe(false)
  })
})
