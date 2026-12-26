import type { UpstreamProvider } from './config.js'

const WEAK_SECRET_PATTERNS = [
  /^change[-_ ]?me/i,
  /^replace[-_ ]?me/i,
  /^secret/i,
  /^password/i,
  /^example/i,
  /^(.)\1+$/
]

export function requireSigningSecret(raw: string | undefined): string {
  const value = nonEmpty(raw)
  if (!value) {
    throw new Error('MEETREC_PROXY_TOKEN_SIGNING_SECRET is required (at least 32 random bytes)')
  }
  if (Buffer.byteLength(value, 'utf8') < 32) {
    throw new Error('MEETREC_PROXY_TOKEN_SIGNING_SECRET must be at least 32 bytes long')
  }
  if (WEAK_SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new Error('MEETREC_PROXY_TOKEN_SIGNING_SECRET appears to be a placeholder or weak value')
  }
  return value
}

export const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._-]+$/

export function isSafeModelId(model: string): boolean {
  return SAFE_MODEL_ID_RE.test(model)
}

export function validateSafeModelIds(models: string[], name: string): void {
  for (const model of models) {
    if (!isSafeModelId(model)) {
      throw new Error(
        `Invalid ${name} model identifier "${model}" (only letters, digits, ".", "_", "-" allowed)`
      )
    }
  }
}

export function parseProvider(
  raw: string | undefined,
  fallback: UpstreamProvider,
  name: string
): UpstreamProvider {
  const value = nonEmpty(raw)?.toLowerCase() ?? fallback
  if (value === 'openai' || value === 'xai' || value === 'gemini') return value
  throw new Error(`Invalid ${name}: "${value}" (expected "openai", "xai", or "gemini")`)
}

export function requireUrl(
  raw: string | undefined,
  name: string,
  allowInsecureHttp: boolean
): string {
  const value = requireNonEmpty(raw, name)
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${name} must be a valid URL`)
  }
  const allowedProtocol =
    parsed.protocol === 'https:' || (allowInsecureHttp && parsed.protocol === 'http:')
  if (!allowedProtocol) {
    throw new Error(`${name} must use https:// (got ${parsed.protocol})`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not contain credentials`)
  }
  if (parsed.search || parsed.hash || value.includes('?') || value.includes('#')) {
    throw new Error(`${name} must not contain query parameters or fragments`)
  }
  return value.replace(/\/+$/, '')
}

export function requireNonEmpty(raw: string | undefined, name: string): string {
  const value = nonEmpty(raw)
  if (!value) throw new Error(`${name} is required`)
  return value
}

export function nonEmpty(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : null
}

export function parseCsv(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function parseCsvLower(raw: string | undefined): string[] {
  return uniqueStrings(parseCsv(raw).map((item) => item.toLowerCase()))
}

export function uniqueStrings(items: string[]): string[] {
  return [...new Set(items)]
}

export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw?.trim()) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  return fallback
}

export function parseIntRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string
): number {
  if (!raw?.trim()) return fallback
  const num = Number(raw.trim())
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`MEETREC_PROXY_${name} must be an integer between ${min} and ${max}`)
  }
  return num
}

export function parsePositiveNumber(
  raw: string | undefined,
  fallback: number,
  name: string
): number {
  if (!raw?.trim()) return fallback
  const num = Number(raw.trim())
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`MEETREC_PROXY_${name} must be a positive number`)
  }
  return num
}
