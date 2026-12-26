import { EventEmitter } from 'node:events'
import { createServer, type ClientRequest, type IncomingMessage, type Server } from 'node:http'
import type { RequestOptions as HttpsRequestOptions } from 'node:https'
import { afterEach, describe, expect, it } from 'vitest'
import { proxyRequest, resolveAndValidateProxyHost } from './proxy-http'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve())
        })
    )
  )
})

describe('proxy-http (DNS validation, IP pinning, and redirect rejection)', () => {
  it('rejects hostnames that resolve to any private, loopback, or mapped-private IP', async () => {
    for (const badIp of [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.9',
      '192.168.1.20',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b:1::a9fe:a9fe',
      '64:ff9b:1::7f00:1',
      '2002:7f00:1::1',
      '2002:a9fe:a9fe::1',
      '2002:a00:1::',
      '2001:0::1'
    ]) {
      const family = badIp.includes(':') ? 6 : 4
      await expect(
        resolveAndValidateProxyHost('proxy.animalaid.org', {
          isPackaged: true,
          lookupImpl: async () => [{ address: badIp, family }]
        }),
        badIp
      ).rejects.toThrow(/private, loopback, or reserved/)
    }

    // Even when mixed with a public IP, ANY private IP in the DNS answer rejects.
    await expect(
      resolveAndValidateProxyHost('proxy.animalaid.org', {
        isPackaged: true,
        lookupImpl: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.8', family: 4 }
        ]
      })
    ).rejects.toThrow(/private, loopback, or reserved/)
  })

  it('rejects non-loopback DNS answers even under dev local proxy override', async () => {
    await expect(
      resolveAndValidateProxyHost('localhost', {
        isPackaged: false,
        env: { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' },
        lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }]
      })
    ).rejects.toThrow(/loopback/)
  })

  it('pins the validated IP on the actual socket lookup and preserves TLS SNI servername', async () => {
    let dnsCalls = 0
    const captured: { opts?: HttpsRequestOptions; protocol?: string } = {}

    const lookupImpl = async () => {
      dnsCalls += 1
      // First lookup returns public IP; a hypothetical second rebinding lookup would return private IP.
      return dnsCalls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }]
    }

    const requestImpl = (
      protocol: 'http:' | 'https:',
      opts: HttpsRequestOptions,
      cb: (res: IncomingMessage) => void
    ): ClientRequest => {
      captured.protocol = protocol
      captured.opts = opts
      const req = new EventEmitter() as ClientRequest
      req.end = (() => {
        const res = new EventEmitter() as IncomingMessage
        res.statusCode = 200
        res.statusMessage = 'OK'
        res.headers = { 'content-type': 'application/json' }
        res.resume = () => res
        cb(res)
        res.emit('data', Buffer.from('{"ok":true}'))
        res.emit('end')
        return req
      }) as ClientRequest['end']
      req.destroy = (() => req) as ClientRequest['destroy']
      return req
    }

    const response = await proxyRequest(
      'https://proxy.animalaid.org/.well-known/meetrec-proxy.json',
      { method: 'GET' },
      { isPackaged: true, lookupImpl, requestImpl }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(dnsCalls).toBe(1)
    expect(captured.protocol).toBe('https:')
    expect(captured.opts?.servername).toBe('proxy.animalaid.org')
    expect(captured.opts?.rejectUnauthorized).toBe(true)

    // Verify the pinned socket lookup ALWAYS returns the validated IP (both single & all: true).
    const lookupFn = captured.opts?.lookup
    expect(typeof lookupFn).toBe('function')
    const singleResult = await new Promise<{ address: string; family: number }>(
      (resolve, reject) => {
        lookupFn!('proxy.animalaid.org', {}, (err, address, family) => {
          if (err) reject(err)
          else resolve({ address: String(address), family: Number(family) })
        })
      }
    )
    expect(singleResult).toEqual({ address: '93.184.216.34', family: 4 })

    const allResult = await new Promise<unknown>((resolve, reject) => {
      lookupFn!('proxy.animalaid.org', { all: true }, (err, addresses) => {
        if (err) reject(err)
        else resolve(addresses)
      })
    })
    expect(allResult).toEqual([{ address: '93.184.216.34', family: 4 }])
    expect(dnsCalls).toBe(1)
  })

  it('rejects HTTP 301/302/303/307/308 redirects outright without following', async () => {
    let currentStatus = 302
    let targetHit = false
    const server = createServer((req, res) => {
      if (req.url === '/secret-target') {
        targetHit = true
        res.statusCode = 200
        res.end('should never reach')
        return
      }
      res.statusCode = currentStatus
      res.setHeader('Location', '/secret-target')
      res.end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    for (const status of [301, 302, 303, 307, 308]) {
      currentStatus = status
      await expect(
        proxyRequest(`${baseUrl}/.well-known/meetrec-proxy.json`, undefined, {
          isPackaged: false,
          env: { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }
        }),
        `status ${status}`
      ).rejects.toThrow(`HTTP redirects (status ${status})`)
    }
    expect(targetHit).toBe(false)
  })
})
