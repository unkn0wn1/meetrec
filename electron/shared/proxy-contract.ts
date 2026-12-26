export interface ProxyCapabilities {
  diarize: boolean
  maxUploadBytes: number
  maxChunkSeconds: number
}

export interface ProxyDiscoveryInfo {
  version: 1
  orgName: string
  logoUrl: string | null
  authMethod: 'pkce'
  authorizationEndpoint: string
  tokenEndpoint: string
  revokeEndpoint: string | null
  apiBaseUrl: string
  models: {
    voice: string[]
    ai: string[]
  }
  capabilities: ProxyCapabilities
}

export interface ManagedProxyInfo {
  proxyUrl: string
  orgName: string | null
  lockProvider: boolean
}

export interface ProxySettingsView {
  baseUrl: string | null
  orgName: string | null
  logoUrl: string | null
  capabilities: ProxyCapabilities | null
  accountEmail: string | null
  accountName: string | null
  connectPending: boolean
  connectError: string | null
  managed: ManagedProxyInfo | null
}
