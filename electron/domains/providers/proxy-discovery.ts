import type { ProxyDiscoveryInfo } from '../../shared/proxy-contract'
import { createProxyFetch, type ProxyHttpOptions } from './proxy-http'
import { validateProxyEndpointUrl, validateProxyUrl } from './proxy-url'

export const PROXY_DISCOVERY_PATH = '/.well-known/meetrec-proxy.json'
export const PROXY_DISCOVERY_TIMEOUT_MS = 10_000
const MAX_DISCOVERY_BYTES = 256 * 1024

export interface ProxyDiscoveryOptions extends ProxyHttpOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export async function discoverProxy(
  rawProxyUrl: string,
  options?: ProxyDiscoveryOptions
): Promise<{ baseUrl: string; discovery: ProxyDiscoveryInfo }> {
  const baseUrl = validateProxyUrl(rawProxyUrl, {
    isPackaged: options?.isPackaged,
    env: options?.env
  })
  const discoveryUrl = `${baseUrl}${PROXY_DISCOVERY_PATH}`
  const fetchImpl =
    options?.fetchImpl ??
    createProxyFetch({
      isPackaged: options?.isPackaged,
      env: options?.env,
      lookupImpl: options?.lookupImpl,
      requestImpl: options?.requestImpl,
      maxResponseBytes: MAX_DISCOVERY_BYTES
    })

  const timeoutMs = options?.timeoutMs ?? PROXY_DISCOVERY_TIMEOUT_MS
  let response: Response
  try {
    response = await fetchImpl(discoveryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (message.includes('redirect') || message.includes('private') || message.includes('Proxy')) {
      throw err instanceof Error ? err : new Error(message)
    }
    throw new Error('Could not reach the organization proxy discovery endpoint.')
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Organization proxy discovery failed (HTTP ${response.status}).`)
  }

  let payload: unknown
  try {
    payload = JSON.parse(await response.text())
  } catch {
    throw new Error('Organization proxy discovery returned invalid JSON.')
  }

  const discovery = parseProxyDiscovery(payload, baseUrl, {
    isPackaged: options?.isPackaged,
    env: options?.env
  })
  return { baseUrl, discovery }
}

/**
 * Strictly validates the `/.well-known/meetrec-proxy.json` schema and ensures every
 * returned endpoint URL passes `validateProxyUrl()` and shares the exact same origin.
 */
export function parseProxyDiscovery(
  payload: unknown,
  expectedOrigin: string,
  options?: { isPackaged?: boolean; env?: NodeJS.ProcessEnv }
): ProxyDiscoveryInfo {
  const origin = validateProxyUrl(expectedOrigin, options)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid organization proxy discovery document.')
  }
  const rec = payload as Record<string, unknown>
  if (rec.version !== 1) {
    throw new Error('Unsupported organization proxy discovery version.')
  }
  const orgName = nonEmptyString(rec.orgName, 200)
  if (!orgName) {
    throw new Error('Organization proxy discovery is missing orgName.')
  }
  if (rec.authMethod !== 'pkce') {
    throw new Error('Organization proxy must use PKCE authentication.')
  }

  const authorizationEndpoint = requireSameOriginEndpoint(
    rec.authorizationEndpoint,
    origin,
    'authorizationEndpoint',
    options
  )
  const tokenEndpoint = requireSameOriginEndpoint(
    rec.tokenEndpoint,
    origin,
    'tokenEndpoint',
    options
  )
  const revokeEndpoint = optionalSameOriginEndpoint(
    rec.revokeEndpoint,
    origin,
    'revokeEndpoint',
    options
  )
  const logoUrl = optionalSameOriginEndpoint(rec.logoUrl, origin, 'logoUrl', options)

  if (typeof rec.apiBaseUrl !== 'string') {
    throw new Error('Organization proxy discovery is missing apiBaseUrl.')
  }
  const apiBaseUrl = validateProxyUrl(rec.apiBaseUrl, options)
  if (apiBaseUrl !== origin) {
    throw new Error('Organization proxy apiBaseUrl must match the proxy origin.')
  }

  const models = parseDiscoveryModels(rec.models)
  const capabilities = parseDiscoveryCapabilities(rec.capabilities)

  return {
    version: 1,
    orgName,
    logoUrl,
    authMethod: 'pkce',
    authorizationEndpoint,
    tokenEndpoint,
    revokeEndpoint,
    apiBaseUrl,
    models,
    capabilities
  }
}

function requireSameOriginEndpoint(
  value: unknown,
  expectedOrigin: string,
  field: string,
  options?: { isPackaged?: boolean; env?: NodeJS.ProcessEnv }
): string {
  if (typeof value !== 'string' || !value) {
    throw new Error(`Organization proxy discovery is missing ${field}.`)
  }
  try {
    return validateProxyEndpointUrl(value, expectedOrigin, options)
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid URL'
    throw new Error(`Invalid proxy ${field}: ${reason}`)
  }
}

function optionalSameOriginEndpoint(
  value: unknown,
  expectedOrigin: string,
  field: string,
  options?: { isPackaged?: boolean; env?: NodeJS.ProcessEnv }
): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new Error(`Invalid proxy ${field}.`)
  }
  return requireSameOriginEndpoint(value, expectedOrigin, field, options)
}

function parseDiscoveryModels(value: unknown): { voice: string[]; ai: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Organization proxy discovery is missing models.')
  }
  const rec = value as Record<string, unknown>
  const voice = parseModelIdArray(rec.voice, 'models.voice')
  const ai = parseModelIdArray(rec.ai, 'models.ai')
  if (voice.length === 0 && ai.length === 0) {
    throw new Error('Organization proxy discovery must advertise at least one model.')
  }
  return { voice, ai }
}

function parseModelIdArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Organization proxy discovery has invalid ${field}.`)
  }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`Organization proxy discovery has invalid ${field}.`)
    }
    const trimmed = item.trim()
    if (!trimmed) {
      throw new Error(`Organization proxy discovery has invalid ${field}.`)
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    ids.push(trimmed)
  }
  return ids
}

function parseDiscoveryCapabilities(value: unknown): ProxyDiscoveryInfo['capabilities'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Organization proxy discovery is missing capabilities.')
  }
  const rec = value as Record<string, unknown>
  if (typeof rec.diarize !== 'boolean') {
    throw new Error('Organization proxy discovery has invalid capabilities.diarize.')
  }
  const maxUploadBytes = rec.maxUploadBytes
  if (
    typeof maxUploadBytes !== 'number' ||
    !Number.isInteger(maxUploadBytes) ||
    maxUploadBytes < 1024
  ) {
    throw new Error('Organization proxy discovery has invalid capabilities.maxUploadBytes.')
  }
  const maxChunkSeconds = rec.maxChunkSeconds
  if (
    typeof maxChunkSeconds !== 'number' ||
    !Number.isInteger(maxChunkSeconds) ||
    maxChunkSeconds < 10
  ) {
    throw new Error('Organization proxy discovery has invalid capabilities.maxChunkSeconds.')
  }
  return {
    diarize: rec.diarize,
    maxUploadBytes,
    maxChunkSeconds
  }
}

function nonEmptyString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  return trimmed
}
