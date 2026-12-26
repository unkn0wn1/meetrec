import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ProxyConfig } from './config.js'
import { OidcClient } from './oidc.js'
import { defaultLogger, type LoggerFn } from './quota.js'
import { routeRequest } from './routes.js'
import { ProxyStore } from './store.js'

export interface ProxyServerOptions {
  config: ProxyConfig
  fetchImpl?: typeof fetch
  logger?: LoggerFn
  now?: () => number
}

export interface ProxyServerInstance {
  server: Server
  store: ProxyStore
  config: ProxyConfig
  start: () => Promise<{ host: string; port: number; baseUrl: string }>
  close: () => Promise<void>
}

export function createProxyServer(options: ProxyServerOptions): ProxyServerInstance {
  const { config } = options
  const now = options.now ?? (() => Date.now())
  const logger = options.logger ?? defaultLogger
  const store = new ProxyStore(config.dataDir)
  const oidc = new OidcClient({
    config: config.oidc,
    publicBaseUrl: config.publicBaseUrl,
    fetchImpl: options.fetchImpl,
    now
  })

  const server = createServer((req, res) => {
    void routeRequest(req, res, {
      config,
      store,
      oidc,
      logger,
      now,
      fetchImpl: options.fetchImpl
    })
  })

  // Keep timeouts generous for long 20-minute STT chunk requests.
  server.requestTimeout = 240_000
  server.headersTimeout = 30_000
  server.keepAliveTimeout = 65_000

  let closed = false

  const start = async (): Promise<{ host: string; port: number; baseUrl: string }> => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.listenPort, config.listenHost, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address() as AddressInfo
    return {
      host: addr.address,
      port: addr.port,
      baseUrl: `http://${addr.address}:${addr.port}`
    }
  }

  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
    })
    store.close()
  }

  return { server, store, config, start, close }
}
