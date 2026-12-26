import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export interface AccessTokenClaims {
  iss: string
  sub: string
  email: string
  name: string
  sid: string
  iat: number
  exp: number
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/

export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url')
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url')
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function isValidCodeChallenge(challenge: string): boolean {
  return challenge.length >= 43 && challenge.length <= 128 && BASE64URL_RE.test(challenge)
}

export function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  if (!PKCE_VERIFIER_RE.test(verifier)) return false
  if (!isValidCodeChallenge(expectedChallenge)) return false
  const computed = sha256Base64Url(verifier)
  return constantTimeEqual(computed, expectedChallenge)
}

export function signAccessToken(
  claims: Omit<AccessTokenClaims, 'iat' | 'exp'>,
  secret: string,
  ttlSec: number,
  nowMs = Date.now()
): string {
  const iat = Math.floor(nowMs / 1000)
  const payload: AccessTokenClaims = {
    ...claims,
    iat,
    exp: iat + ttlSec
  }
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString(
    'base64url'
  )
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signingInput = `${headerB64}.${payloadB64}`
  const signature = createHmac('sha256', secret).update(signingInput, 'utf8').digest('base64url')
  return `${signingInput}.${signature}`
}

export function verifyAccessToken(
  token: string,
  secret: string,
  expectedIssuer: string,
  nowMs = Date.now()
): AccessTokenClaims | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [headerB64, payloadB64, signatureB64] = parts
  if (!headerB64 || !payloadB64 || !signatureB64) return null
  if (
    !BASE64URL_RE.test(headerB64) ||
    !BASE64URL_RE.test(payloadB64) ||
    !BASE64URL_RE.test(signatureB64)
  ) {
    return null
  }

  let header: unknown
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!header || typeof header !== 'object') return null
  const headerObj = header as Record<string, unknown>
  if (headerObj.alg !== 'HS256') return null

  const signingInput = `${headerB64}.${payloadB64}`
  const expectedSig = createHmac('sha256', secret).update(signingInput, 'utf8').digest()
  let providedSig: Buffer
  try {
    providedSig = Buffer.from(signatureB64, 'base64url')
  } catch {
    return null
  }
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return null
  }

  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object') return null
  const rec = payload as Record<string, unknown>

  const nowSec = Math.floor(nowMs / 1000)
  if (
    typeof rec.iss !== 'string' ||
    rec.iss !== expectedIssuer ||
    typeof rec.sub !== 'string' ||
    !rec.sub ||
    typeof rec.email !== 'string' ||
    !rec.email ||
    typeof rec.name !== 'string' ||
    typeof rec.sid !== 'string' ||
    !rec.sid ||
    typeof rec.iat !== 'number' ||
    typeof rec.exp !== 'number'
  ) {
    return null
  }
  if (rec.exp <= nowSec) return null

  return {
    iss: rec.iss,
    sub: rec.sub,
    email: rec.email,
    name: rec.name,
    sid: rec.sid,
    iat: rec.iat,
    exp: rec.exp
  }
}
