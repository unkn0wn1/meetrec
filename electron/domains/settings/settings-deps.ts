import type { ProxyLookupFn } from '../providers/proxy-http'
import type { OAuthSession } from './oauth-session'
import type { SecretStore } from './secret-store'

export interface SettingsServiceDeps {
  secrets: SecretStore
  userDataDir: () => string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  openExternal?: (url: string) => Promise<void>
  openProxyExternal?: (url: string) => Promise<void>
  now?: () => number
  session?: OAuthSession
  isPackaged?: boolean
  platform?: NodeJS.Platform
  warn?: (message: string) => void
  lookupImpl?: ProxyLookupFn
  proxyOauthTimeoutMs?: number
}
