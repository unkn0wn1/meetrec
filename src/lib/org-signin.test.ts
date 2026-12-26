import { describe, expect, it } from 'vitest'
import type { ProxyDiscoveryInfo, ProxySettingsView } from '../../electron/shared/ipc-contract'
import {
  GENERIC_CALENDAR_CONNECT_ERROR,
  GENERIC_ORG_CONNECT_ERROR,
  displayOrgHost,
  formatCalendarConnectError,
  formatOrgSignInError,
  isManagedOrg,
  isOrgLocked,
  normalizeOrgAddress,
  resolveOrgDisplayName,
  resolveOrgLogoUrl,
  safeOrgLogoUrl,
  shouldShowOnboarding,
  signInButtonLabel,
  stripElectronIpcPrefix
} from './org-signin'

const FORBIDDEN_WORDS = /\b(oidc|oauth|endpoint|model|models|loopback)\b/i

function makeProxyView(patch: Partial<ProxySettingsView> = {}): ProxySettingsView {
  return {
    baseUrl: null,
    orgName: null,
    logoUrl: null,
    capabilities: null,
    accountEmail: null,
    accountName: null,
    connectPending: false,
    connectError: null,
    managed: null,
    ...patch
  }
}

describe('normalizeOrgAddress', () => {
  it('auto-prefixes https:// for bare hostnames and trims whitespace and trailing slashes', () => {
    expect(normalizeOrgAddress('ai.animalaidunlimited.org')).toBe(
      'https://ai.animalaidunlimited.org'
    )
    expect(normalizeOrgAddress('  ai.animalaidunlimited.org/  ')).toBe(
      'https://ai.animalaidunlimited.org'
    )
    expect(normalizeOrgAddress('AI.AnimalAidUnlimited.org///')).toBe(
      'https://ai.animalaidunlimited.org'
    )
    expect(normalizeOrgAddress('ai.charity.org:8443/')).toBe('https://ai.charity.org:8443')
  })

  it('preserves explicit schemes without double-prefixing', () => {
    expect(normalizeOrgAddress('https://ai.animalaidunlimited.org/')).toBe(
      'https://ai.animalaidunlimited.org'
    )
    expect(normalizeOrgAddress('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787')
    expect(normalizeOrgAddress('javascript:alert(1)')).toBe('javascript:alert(1)')
    expect(normalizeOrgAddress('   ')).toBe('')
  })
})

describe('safeOrgLogoUrl and display helpers', () => {
  it('only accepts https:// logo URLs without embedded credentials', () => {
    expect(safeOrgLogoUrl('https://ai.animalaidunlimited.org/logo.png')).toBe(
      'https://ai.animalaidunlimited.org/logo.png'
    )
    expect(safeOrgLogoUrl('http://ai.animalaidunlimited.org/logo.png')).toBeNull()
    expect(safeOrgLogoUrl('javascript:alert(1)')).toBeNull()
    expect(safeOrgLogoUrl('data:image/svg+xml,<svg/>')).toBeNull()
    expect(safeOrgLogoUrl('https://user:pass@ai.animalaidunlimited.org/logo.png')).toBeNull()
    expect(safeOrgLogoUrl(null)).toBeNull()
  })

  it('extracts hostnames and resolves managed/discovered org metadata', () => {
    expect(displayOrgHost('https://ai.animalaidunlimited.org')).toBe('ai.animalaidunlimited.org')
    expect(displayOrgHost(null)).toBe('')

    const managed = makeProxyView({
      baseUrl: 'https://ai.animalaidunlimited.org',
      orgName: 'Animal Aid Unlimited',
      managed: {
        proxyUrl: 'https://ai.animalaidunlimited.org',
        orgName: 'Animal Aid Unlimited',
        lockProvider: true
      }
    })
    expect(isManagedOrg(managed)).toBe(true)
    expect(isOrgLocked(managed)).toBe(true)
    expect(resolveOrgDisplayName(managed)).toBe('Animal Aid Unlimited')
    expect(signInButtonLabel(resolveOrgDisplayName(managed))).toBe(
      'Sign in with Animal Aid Unlimited'
    )
    expect(signInButtonLabel(null)).toBe('Sign in with your organisation')

    const discovered: ProxyDiscoveryInfo = {
      version: 1,
      orgName: 'Animal Aid Rescue',
      logoUrl: 'https://ai.animalaidunlimited.org/logo.svg',
      authMethod: 'pkce',
      authorizationEndpoint: 'https://ai.animalaidunlimited.org/oauth/authorize',
      tokenEndpoint: 'https://ai.animalaidunlimited.org/oauth/token',
      revokeEndpoint: null,
      apiBaseUrl: 'https://ai.animalaidunlimited.org',
      models: { voice: ['gpt-4o-transcribe-diarize'], ai: ['gpt-4.1-mini'] },
      capabilities: { diarize: true, maxUploadBytes: 10_000_000, maxChunkSeconds: 600 }
    }
    expect(resolveOrgDisplayName(managed, discovered)).toBe('Animal Aid Rescue')
    expect(resolveOrgLogoUrl(managed, discovered)).toBe(
      'https://ai.animalaidunlimited.org/logo.svg'
    )
  })
})

describe('error sanitization and jargon-free guardrail', () => {
  it('strips Electron IPC wrapper prefixes', () => {
    expect(
      stripElectronIpcPrefix(
        "Error invoking remote method 'settings:discoverProxy': Error: Proxy URL must use https://."
      )
    ).toBe('Proxy URL must use https://.')
  })

  it('formats all backend errors into plain English without forbidden technical jargon', () => {
    const samples = [
      "Error invoking remote method 'settings:discoverProxy': Error: Could not reach the organization proxy discovery endpoint.",
      "Error invoking remote method 'settings:discoverProxy': Error: Proxy host cannot target private, loopback, or reserved IP addresses.",
      "Error invoking remote method 'settings:connectProxy': Error: Organization proxy discovery must advertise at least one model.",
      "Error invoking remote method 'settings:connectProxy': Error: OIDC token exchange failed for OAuth PKCE client.",
      "Error invoking remote method 'settings:connectProxy': Error: Proxy URL must use https://.",
      "Error invoking remote method 'settings:connectProxy': Error: Proxy URL must be an origin only (https://host[:port]).",
      "Error invoking remote method 'settings:connectProxy': Error: Your organization manages the proxy URL.",
      "Error invoking remote method 'settings:connectProxy': Error: Sign-in timed out."
    ]
    for (const sample of samples) {
      const formatted = formatOrgSignInError(new Error(sample))
      expect(formatted).not.toContain('Error invoking remote method')
      expect(formatted).not.toMatch(FORBIDDEN_WORDS)
      expect(formatted.length).toBeGreaterThan(10)
    }

    for (const unmatched of [
      'Invalid organization proxy discovery document.',
      'ECONNREFUSED 10.0.0.1:443',
      'Organization proxy returned an invalid token response.',
      'Unexpected token < in JSON at position 0'
    ]) {
      expect(formatOrgSignInError(new Error(unmatched))).toBe(GENERIC_ORG_CONNECT_ERROR)
    }

    for (const calErr of [
      'Google OAuth callback timed out.',
      "Error invoking remote method 'calendar:connect': Error: invalid_grant",
      'ECONNRESET while connecting Microsoft calendar'
    ]) {
      const formatted = formatCalendarConnectError(new Error(calErr))
      expect(formatted).not.toContain('Check the address')
      expect(formatted).not.toMatch(FORBIDDEN_WORDS)
    }
    expect(formatCalendarConnectError(new Error('invalid_grant'))).toBe(
      GENERIC_CALENDAR_CONNECT_ERROR
    )
  })

  it('decides first-run onboarding only when incomplete and no provider is configured', () => {
    expect(
      shouldShowOnboarding({
        onboardingCompleted: false,
        cards: [{ configured: false } as never]
      })
    ).toBe(true)
    expect(
      shouldShowOnboarding({
        onboardingCompleted: false,
        cards: [{ configured: true } as never]
      })
    ).toBe(false)
    expect(
      shouldShowOnboarding({
        onboardingCompleted: true,
        cards: [{ configured: false } as never]
      })
    ).toBe(false)
  })
})
