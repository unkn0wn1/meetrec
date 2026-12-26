import type { OidcConfig } from './config.js'
import {
  SUPPORTED_JWS_ALGS,
  authorizeOidcIdentity,
  discoveryIssuerMatches,
  parseJsonB64Url,
  pickJwk,
  validateStandardClaims,
  verifyJwsSignature,
  type JwkKey,
  type VerifiedOidcIdentity
} from './oidc-verify.js'

export {
  OidcAccessDeniedError,
  authorizeOidcIdentity,
  discoveryIssuerMatches,
  isEmailVerifiedClaim,
  type VerifiedOidcIdentity
} from './oidc-verify.js'

export interface OidcDiscoveryDocument {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  userinfo_endpoint?: string
}

interface CachedEntry<T> {
  value: T
  expiresAt: number
}

const CACHE_TTL_MS = 3_600_000
const OIDC_TIMEOUT_MS = 15_000

export class OidcClient {
  private readonly config: OidcConfig
  private readonly callbackUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private discoveryCache: CachedEntry<OidcDiscoveryDocument> | null = null
  private jwksCache: CachedEntry<JwkKey[]> | null = null

  constructor(input: {
    config: OidcConfig
    publicBaseUrl: string
    fetchImpl?: typeof fetch
    now?: () => number
  }) {
    this.config = input.config
    this.callbackUrl = `${input.publicBaseUrl}/oauth/callback`
    this.fetchImpl = input.fetchImpl ?? fetch
    this.now = input.now ?? (() => Date.now())
  }

  async getDiscovery(): Promise<OidcDiscoveryDocument> {
    const nowMs = this.now()
    if (this.discoveryCache && this.discoveryCache.expiresAt > nowMs) {
      return this.discoveryCache.value
    }

    const url = `${this.config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(OIDC_TIMEOUT_MS)
    })
    if (!response.ok) {
      throw new Error(`OIDC discovery failed with HTTP ${response.status}`)
    }
    const raw = (await response.json()) as Record<string, unknown>
    if (
      typeof raw.issuer !== 'string' ||
      typeof raw.authorization_endpoint !== 'string' ||
      typeof raw.token_endpoint !== 'string' ||
      typeof raw.jwks_uri !== 'string'
    ) {
      throw new Error('OIDC discovery document is missing required endpoints')
    }

    if (!discoveryIssuerMatches(raw.issuer, this.config)) {
      throw new Error('OIDC discovery issuer mismatch')
    }

    const doc: OidcDiscoveryDocument = {
      issuer: raw.issuer,
      authorization_endpoint: raw.authorization_endpoint,
      token_endpoint: raw.token_endpoint,
      jwks_uri: raw.jwks_uri,
      userinfo_endpoint:
        typeof raw.userinfo_endpoint === 'string' ? raw.userinfo_endpoint : undefined
    }
    this.discoveryCache = { value: doc, expiresAt: nowMs + CACHE_TTL_MS }
    return doc
  }

  async buildAuthorizationUrl(input: {
    state: string
    nonce: string
    codeChallenge: string
  }): Promise<string> {
    const discovery = await this.getDiscovery()
    const url = new URL(discovery.authorization_endpoint)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', this.config.clientId)
    url.searchParams.set('redirect_uri', this.callbackUrl)
    url.searchParams.set('scope', this.config.scopes)
    url.searchParams.set('state', input.state)
    url.searchParams.set('nonce', input.nonce)
    url.searchParams.set('code_challenge', input.codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    if (this.config.googleHd) {
      url.searchParams.set('hd', this.config.googleHd)
    }
    return url.toString()
  }

  async exchangeAndVerifyCode(input: {
    code: string
    codeVerifier: string
    expectedNonce: string
  }): Promise<VerifiedOidcIdentity> {
    const discovery = await this.getDiscovery()
    const form = new URLSearchParams()
    form.set('grant_type', 'authorization_code')
    form.set('code', input.code)
    form.set('redirect_uri', this.callbackUrl)
    form.set('client_id', this.config.clientId)
    form.set('client_secret', this.config.clientSecret)
    form.set('code_verifier', input.codeVerifier)

    const tokenResponse = await this.fetchImpl(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form.toString(),
      signal: AbortSignal.timeout(OIDC_TIMEOUT_MS)
    })

    if (!tokenResponse.ok) {
      throw new Error(`IdP token exchange failed with HTTP ${tokenResponse.status}`)
    }

    const tokenPayload = (await tokenResponse.json()) as Record<string, unknown>
    const idToken = typeof tokenPayload.id_token === 'string' ? tokenPayload.id_token : null
    const idpAccessToken =
      typeof tokenPayload.access_token === 'string' ? tokenPayload.access_token : null
    if (!idToken) {
      throw new Error('IdP token response did not include an id_token')
    }

    const claims = await this.verifyIdToken(idToken, discovery, input.expectedNonce)
    let mergedClaims = claims

    const hasEmailVerificationClaim =
      typeof claims.email_verified === 'boolean' ||
      (this.config.preset === 'entra' &&
        (typeof claims.xms_edov === 'boolean' || typeof claims.xms_edov === 'number'))

    if (
      (typeof claims.email !== 'string' || !hasEmailVerificationClaim) &&
      discovery.userinfo_endpoint &&
      idpAccessToken
    ) {
      const userinfo = await this.fetchUserInfo(discovery.userinfo_endpoint, idpAccessToken)
      if (userinfo.sub === claims.sub) {
        mergedClaims = { ...userinfo, ...claims }
        if (claims.email === undefined && userinfo.email !== undefined) {
          mergedClaims.email = userinfo.email
        }
        if (claims.email_verified === undefined && userinfo.email_verified !== undefined) {
          mergedClaims.email_verified = userinfo.email_verified
        }
        if (claims.xms_edov === undefined && userinfo.xms_edov !== undefined) {
          mergedClaims.xms_edov = userinfo.xms_edov
        }
        if (claims.name === undefined && userinfo.name !== undefined) {
          mergedClaims.name = userinfo.name
        }
      }
    }

    return authorizeOidcIdentity(mergedClaims, this.config)
  }

  private async verifyIdToken(
    jwt: string,
    discovery: OidcDiscoveryDocument,
    expectedNonce: string
  ): Promise<Record<string, unknown>> {
    const parts = jwt.split('.')
    if (parts.length !== 3) throw new Error('Malformed id_token')
    const [headerB64, payloadB64, sigB64] = parts

    const header = parseJsonB64Url(headerB64)
    const payload = parseJsonB64Url(payloadB64)
    const alg = typeof header.alg === 'string' ? header.alg : ''
    const spec = SUPPORTED_JWS_ALGS[alg]
    if (!spec) {
      throw new Error(`Unsupported id_token signing algorithm: ${alg}`)
    }

    const kid = typeof header.kid === 'string' ? header.kid : undefined
    const jwk = await this.findSigningKey(discovery.jwks_uri, kid, spec.kty)
    if (!jwk) {
      throw new Error('No matching JWK found to verify id_token signature')
    }

    if (!verifyJwsSignature({ headerB64, payloadB64, sigB64, jwk, spec })) {
      throw new Error('Invalid id_token cryptographic signature')
    }

    validateStandardClaims(
      payload,
      discovery.issuer,
      this.config.clientId,
      expectedNonce,
      this.now()
    )
    return payload
  }

  private async findSigningKey(
    jwksUri: string,
    kid: string | undefined,
    kty: string
  ): Promise<JwkKey | null> {
    const keys = await this.getJwks(jwksUri, false)
    const match = pickJwk(keys, kid, kty)
    if (match) return match
    const refreshed = await this.getJwks(jwksUri, true)
    return pickJwk(refreshed, kid, kty)
  }

  private async getJwks(jwksUri: string, forceRefresh: boolean): Promise<JwkKey[]> {
    const nowMs = this.now()
    if (!forceRefresh && this.jwksCache && this.jwksCache.expiresAt > nowMs) {
      return this.jwksCache.value
    }
    const response = await this.fetchImpl(jwksUri, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(OIDC_TIMEOUT_MS)
    })
    if (!response.ok) {
      throw new Error(`Failed to fetch JWKS (HTTP ${response.status})`)
    }
    const body = (await response.json()) as { keys?: unknown }
    if (!Array.isArray(body.keys)) {
      throw new Error('JWKS response missing keys array')
    }
    const keys = body.keys.filter((k): k is JwkKey => Boolean(k && typeof k === 'object'))
    this.jwksCache = { value: keys, expiresAt: nowMs + CACHE_TTL_MS }
    return keys
  }

  private async fetchUserInfo(
    endpoint: string,
    accessToken: string
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(OIDC_TIMEOUT_MS)
    })
    if (!response.ok) {
      throw new Error(`OIDC userinfo request failed (HTTP ${response.status})`)
    }
    const payload = (await response.json()) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('OIDC userinfo response was not an object')
    }
    return payload as Record<string, unknown>
  }
}
