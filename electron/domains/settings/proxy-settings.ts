import type { ProxyCapabilities, ProxyDiscoveryInfo } from '../../shared/proxy-contract'
import { parseProxyDiscovery } from '../providers/proxy-discovery'
import { validateProxyUrl, type ProxyUrlValidationOptions } from '../providers/proxy-url'

export interface StoredProxySettings {
  baseUrl: string
  orgName: string
  logoUrl: string | null
  discovery: ProxyDiscoveryInfo
  capabilities: ProxyCapabilities
}

export function parseStoredProxySettings(
  value: unknown,
  options?: ProxyUrlValidationOptions
): { proxy: StoredProxySettings | null; legacy: boolean } {
  if (value === undefined || value === null) {
    return { proxy: null, legacy: false }
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { proxy: null, legacy: true }
  }
  const record = value as Record<string, unknown>
  if (typeof record.baseUrl !== 'string') {
    return { proxy: null, legacy: true }
  }
  try {
    const baseUrl = validateProxyUrl(record.baseUrl, options)
    const discovery = parseProxyDiscovery(record.discovery, baseUrl, options)
    const proxy: StoredProxySettings = {
      baseUrl,
      orgName: discovery.orgName,
      logoUrl: discovery.logoUrl,
      discovery,
      capabilities: discovery.capabilities
    }
    const matches =
      record.baseUrl === proxy.baseUrl &&
      record.orgName === proxy.orgName &&
      record.logoUrl === proxy.logoUrl
    return { proxy, legacy: !matches }
  } catch {
    return { proxy: null, legacy: true }
  }
}
