import type {
  ProxyDiscoveryInfo,
  ProxySettingsView,
  SettingsStatus
} from '../../electron/shared/ipc-contract'

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const NON_PORT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$))/
const IPC_PREFIX_RE = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i
const LEADING_ERROR_RE = /^Error:\s*/i
const FORBIDDEN_STAFF_JARGON_RE = /\b(oidc|oauth|endpoint|model|models|loopback|pkce)\b/i

/**
 * Normalizes a staff-entered organisation address for proxy discovery.
 * Bare hostnames like `ai.animalaidunlimited.org` automatically get `https://`
 * prefixed and trailing slashes trimmed.
 */
export function normalizeOrgAddress(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let candidate = trimmed
  if (!EXPLICIT_SCHEME_RE.test(candidate) && !NON_PORT_SCHEME_RE.test(candidate)) {
    candidate = `https://${candidate}`
  }
  const withoutTrailingSlash = candidate.replace(/\/+$/, '')
  try {
    const parsed = new URL(withoutTrailingSlash)
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      parsed.username === '' &&
      parsed.password === ''
    ) {
      return parsed.origin
    }
  } catch {
    // Return candidate as-is so main-process validation returns a clear error.
  }
  return withoutTrailingSlash
}

/**
 * Formats a stored proxy URL for quiet display (e.g. `ai.animalaidunlimited.org`).
 */
export function displayOrgHost(baseUrl: string | null | undefined): string {
  if (!baseUrl) return ''
  try {
    return new URL(baseUrl).host
  } catch {
    return baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  }
}

/**
 * Validates that an organisation logo URL is a safe `https://` URL without embedded credentials.
 */
export function safeOrgLogoUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Strips Electron's `Error invoking remote method '<channel>': Error:` wrapper.
 */
export function stripElectronIpcPrefix(message: string): string {
  return message.replace(IPC_PREFIX_RE, '').replace(LEADING_ERROR_RE, '').trim()
}

export function cleanIpcError(caught: unknown): string {
  const raw = caught instanceof Error ? caught.message : typeof caught === 'string' ? caught : ''
  const cleaned = stripElectronIpcPrefix(raw)
  return cleaned || 'Something went wrong.'
}

export const GENERIC_ORG_CONNECT_ERROR =
  'Could not connect right now. Check the address and try again.'

export const GENERIC_CALENDAR_CONNECT_ERROR =
  'Could not connect your calendar right now. Please try again.'

export function containsStaffJargon(text: string): boolean {
  return FORBIDDEN_STAFF_JARGON_RE.test(text)
}

export function formatCalendarConnectError(caught: unknown): string {
  const raw = caught instanceof Error ? caught.message : typeof caught === 'string' ? caught : ''
  const cleaned = stripElectronIpcPrefix(raw)
  if (!cleaned) return GENERIC_CALENDAR_CONNECT_ERROR
  if (/cancelled|canceled/i.test(cleaned)) {
    return 'Calendar sign-in was cancelled.'
  }
  if (/timed out|timeout/i.test(cleaned)) {
    return 'Calendar sign-in timed out. Please try again.'
  }
  return GENERIC_CALENDAR_CONNECT_ERROR
}

/**
 * Turns proxy discovery or sign-in errors into plain English suitable for charity staff,
 * stripping Electron IPC prefixes and mapping unmatched technical errors to a safe
 * plain-English fallback with zero technical jargon.
 */
export function formatOrgSignInError(caught: unknown): string {
  const raw = caught instanceof Error ? caught.message : typeof caught === 'string' ? caught : ''
  const cleaned = stripElectronIpcPrefix(raw)
  if (!cleaned) return GENERIC_ORG_CONNECT_ERROR

  if (/cancelled|canceled/i.test(cleaned)) {
    return 'Sign-in was cancelled.'
  }
  if (/timed out|timeout/i.test(cleaned)) {
    return 'Sign-in timed out. Please try again.'
  }
  if (/manages the proxy url|requires using the organization proxy/i.test(cleaned)) {
    return 'Your IT team manages sign-in on this computer.'
  }
  if (/must use https/i.test(cleaned)) {
    return 'Your organisation’s address must use a secure https:// connection.'
  }
  if (/cannot target|private|loopback|localhost|internal domains/i.test(cleaned)) {
    return 'That address cannot be used. Check the spelling or ask your IT team.'
  }
  if (/must be an origin only|query string|fragment|credentials \(userinfo\)/i.test(cleaned)) {
    return 'Enter just your organisation’s address, such as ai.yourcharity.org.'
  }
  if (
    /enter (?:a valid |an )?organization proxy url|not a valid url|must specify a valid host|invalid backslash|whitespace or control/i.test(
      cleaned
    )
  ) {
    return 'Enter a valid address for your organisation, such as ai.yourcharity.org.'
  }
  if (/session expired/i.test(cleaned)) {
    return 'Your sign-in expired. Please sign in again.'
  }
  return GENERIC_ORG_CONNECT_ERROR
}

export function resolveOrgDisplayName(
  proxy: ProxySettingsView,
  discovered?: ProxyDiscoveryInfo | null
): string | null {
  return discovered?.orgName ?? proxy.orgName ?? proxy.managed?.orgName ?? null
}

export function resolveOrgLogoUrl(
  proxy: ProxySettingsView,
  discovered?: ProxyDiscoveryInfo | null
): string | null {
  return safeOrgLogoUrl(discovered?.logoUrl ?? proxy.logoUrl ?? null)
}

export function isManagedOrg(proxy: ProxySettingsView): boolean {
  return proxy.managed !== null
}

export function isOrgLocked(proxy: ProxySettingsView): boolean {
  return proxy.managed?.lockProvider === true
}

export function signInButtonLabel(orgName: string | null): string {
  return orgName ? `Sign in with ${orgName}` : 'Sign in with your organisation'
}

export function shouldShowOnboarding(
  status: Pick<SettingsStatus, 'onboardingCompleted' | 'cards'>
): boolean {
  return !status.onboardingCompleted && !status.cards.some((card) => card.configured)
}
