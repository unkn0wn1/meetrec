import { loadConfig } from './config.js'
import { defaultLogger } from './quota.js'
import { createProxyServer } from './server.js'

async function main(): Promise<void> {
  const config = loadConfig(process.env)
  const instance = createProxyServer({ config })
  const addr = await instance.start()

  defaultLogger({
    ts: new Date().toISOString(),
    level: 'info',
    event: 'proxy_started',
    route: `${addr.host}:${addr.port}`,
    provider: `${config.voice.provider}/${config.ai.provider}`
  })

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    defaultLogger({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'proxy_stopping',
      reason: signal
    })
    void instance.close().finally(() => {
      process.exit(0)
    })
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : 'Fatal startup error'
  process.stderr.write(`[meetrec-proxy] Startup failed: ${message}\n`)
  process.exit(1)
})
