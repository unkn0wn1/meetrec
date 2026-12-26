import { createPublicKey, verify, type JsonWebKey } from 'node:crypto'
import type { OidcConfig } from './config.js'
import { constantTimeEqual } from './tokens.js'

export interface VerifiedOidcIdentity {
  userId: string
  email: string
  name: string
}

export interface JwkKey extends JsonWebKey {
  kid?: string
  kty?: string
  use?: string
  alg?: string
}

export class OidcAccessDeniedError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const CLOCK_SKEW_SEC = 60

export const SUPPORTED_JWS_ALGS: Record<string, { hash: string; kty: string; isEc: boolean }> = {
  RS256: { hash: 'RSA-SHA256', kty: 'RSA', isEc: false },
  RS384: { hash: 'RSA-SHA384', kty: 'RSA', isEc: false },
  RS512: { hash: 'RSA-SHA512', kty: 'RSA', isEc: false },
  ES256: { hash: 'SHA256', kty: 'EC', isEc: true },
  ES384: { hash: 'SHA384', kty: 'EC', isEc: true },
  ES512: { hash: 'SHA512', kty: 'EC', isEc: true }
}

export function parseJsonB64Url(segment: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JWT JSON segment')
  }
  return parsed as Record<string, unknown>
}

export function pickJwk(keys: JwkKey[], kid: string | undefined, kty: string): JwkKey | null {
  const matching = keys.filter((k) => {
    if (k.kty !== kty) return false
    if (k.use && k.use !== 'sig') return false
    return kid ? k.kid === kid : true
  })
  return matching[0] ?? null
}

export function verifyJwsSignature(input: {
  headerB64: string
  payloadB64: string
  sigB64: string
  jwk: JwkKey
  spec: { hash: string; kty: string; isEc: boolean }
}): boolean {
  const publicKey = createPublicKey({ key: input.jwk, format: 'jwk' })
  const signingInput = Buffer.from(`${input.headerB64}.${input.payloadB64}`, 'utf8')
  const signature = Buffer.from(input.sigB64, 'base64url')
  const keyInput = input.spec.isEc
    ? { key: publicKey, dsaEncoding: 'ieee-p1363' as const }
    : publicKey
  return verify(input.spec.hash, signingInput, keyInput, signature)
}

export function validateStandardClaims(
  claims: Record<string, unknown>,
  expectedIssuer: string,
  expectedClientId: string,
  expectedNonce: string,
  nowMs: number
): void {
  const iss = typeof claims.iss === 'string' ? claims.iss : ''
  const tid = typeof claims.tid === 'string' ? claims.tid : ''
  const normalizedExpected =
    expectedIssuer.includes('{tenantid}') && tid
      ? expectedIssuer.replace('{tenantid}', tid)
      : expectedIssuer
  if (iss !== normalizedExpected) {
    throw new Error('id_token issuer mismatch')
  }

  const aud = claims.aud
  const audValid =
    typeof aud === 'string'
      ? aud === expectedClientId
      : Array.isArray(aud) && aud.includes(expectedClientId)
  if (!audValid) {
    throw new Error('id_token audience mismatch')
  }
  if (Array.isArray(aud) && aud.length > 1) {
    if (typeof claims.azp !== 'string' || claims.azp !== expectedClientId) {
      throw new Error('id_token azp mismatch')
    }
  }

  const nowSec = Math.floor(nowMs / 1000)
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SEC <= nowSec) {
    throw new Error('id_token is expired')
  }
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SEC > nowSec) {
    throw new Error('id_token is not yet valid')
  }

  if (typeof claims.nonce !== 'string' || !constantTimeEqual(claims.nonce, expectedNonce)) {
    throw new Error('id_token nonce mismatch')
  }
}

export function isEmailVerifiedClaim(claims: Record<string, unknown>, config: OidcConfig): boolean {
  if (claims.email_verified === true) return true
  if (config.preset === 'entra' && (claims.xms_edov === true || claims.xms_edov === 1)) {
    return true
  }
  return false
}

export function discoveryIssuerMatches(discoveredIssuer: string, config: OidcConfig): boolean {
  const expected = config.issuer.replace(/\/+$/, '')
  const candidate =
    config.allowedTenantId && discoveredIssuer.includes('{tenantid}')
      ? discoveredIssuer.replaceAll('{tenantid}', config.allowedTenantId)
      : discoveredIssuer
  return candidate.replace(/\/+$/, '') === expected
}

export function authorizeOidcIdentity(
  claims: Record<string, unknown>,
  config: OidcConfig
): VerifiedOidcIdentity {
  const iss = typeof claims.iss === 'string' ? claims.iss.trim() : ''
  const sub = typeof claims.sub === 'string' ? claims.sub.trim() : ''
  if (!iss || !sub) {
    throw new OidcAccessDeniedError('missing_subject', 'Identity token is missing subject claims.')
  }

  const rawEmail = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : ''
  const atIndex = rawEmail.lastIndexOf('@')
  if (!rawEmail || atIndex <= 0 || atIndex === rawEmail.length - 1 || rawEmail.includes(' ')) {
    throw new OidcAccessDeniedError('missing_email', 'Account does not provide a valid email.')
  }
  const domain = rawEmail.slice(atIndex + 1)

  if (!isEmailVerifiedClaim(claims, config)) {
    throw new OidcAccessDeniedError(
      'email_not_verified',
      'Email address must be verified by the identity provider.'
    )
  }

  if (config.googleHd) {
    const hd = typeof claims.hd === 'string' ? claims.hd.trim().toLowerCase() : ''
    if (hd !== config.googleHd || domain !== config.googleHd) {
      throw new OidcAccessDeniedError(
        'domain_not_allowed',
        'Account does not belong to the authorized Google Workspace domain.'
      )
    }
  }

  if (config.allowedTenantId) {
    const tid = typeof claims.tid === 'string' ? claims.tid.trim() : ''
    if (tid !== config.allowedTenantId) {
      throw new OidcAccessDeniedError(
        'tenant_not_allowed',
        'Account does not belong to the authorized Microsoft Entra tenant.'
      )
    }
  }

  if (config.allowedEmailDomains.length > 0 && !config.allowedEmailDomains.includes(domain)) {
    throw new OidcAccessDeniedError(
      'domain_not_allowed',
      'Account email domain is not allowed by this organization proxy.'
    )
  }

  if (config.allowedEmails.length > 0 && !config.allowedEmails.includes(rawEmail)) {
    throw new OidcAccessDeniedError(
      'email_not_allowed',
      'Account email is not on the organization allowlist.'
    )
  }

  const name =
    typeof claims.name === 'string' && claims.name.trim()
      ? claims.name.trim()
      : rawEmail.slice(0, atIndex)

  return { userId: `${iss}|${sub}`, email: rawEmail, name }
}
