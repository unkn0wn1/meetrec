// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/**
 * Parse and allowlist external URLs for shell.openExternal.
 * Permits only https: URLs with a non-empty host and no control characters.
 */
export function parseSafeExternalUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null
  if (CONTROL_CHARS.test(rawUrl)) return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  return parsed.toString()
}

export async function openSafeExternalUrl(
  rawUrl: string,
  openImpl: (url: string) => Promise<void>
): Promise<boolean> {
  const safe = parseSafeExternalUrl(rawUrl)
  if (!safe) return false
  await openImpl(safe)
  return true
}

export interface AllowedNavigationTarget {
  devOrigin: string | null
  rendererHtmlUrl: string
}

/**
 * Allow renderer navigation only within the app's own local renderer origin
 * (dev server origin in dev, or the packaged renderer index.html file URL).
 */
export function isAllowedRendererNavigation(
  targetUrl: string,
  target: AllowedNavigationTarget
): boolean {
  if (typeof targetUrl !== 'string' || CONTROL_CHARS.test(targetUrl)) return false
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return false
  }
  if (target.devOrigin) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.origin === target.devOrigin
  }
  if (parsed.protocol !== 'file:') return false
  let expected: URL
  try {
    expected = new URL(target.rendererHtmlUrl)
  } catch {
    return false
  }
  return expected.protocol === 'file:' && parsed.pathname === expected.pathname
}
