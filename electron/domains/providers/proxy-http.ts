import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import {
  allowInsecureLocalProxy,
  isLocalDevProxyHost,
  isLoopbackIp,
  isPrivateOrReservedIp,
  validateProxyUrl,
  type ProxyUrlValidationOptions
} from './proxy-url'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const DEFAULT_MAX_RESPONSE_BYTES = 20 * 1024 * 1024

export interface ResolvedProxyAddress {
  address: string
  family: 4 | 6
}

export type ProxyLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>

export interface ProxyHttpOptions extends ProxyUrlValidationOptions {
  lookupImpl?: ProxyLookupFn
  maxResponseBytes?: number
  /** Optional low-level request factory for unit tests inspecting TLS/lookup pinning. */
  requestImpl?: (
    protocol: 'http:' | 'https:',
    options: HttpsRequestOptions,
    callback: (res: IncomingMessage) => void
  ) => ClientRequest
}

/**
 * Resolves `hostname` via `dns.lookup(hostname, { all: true })` and verifies that EVERY
 * returned IP is public (or loopback ONLY under the dev-only non-packaged override).
 * Returns the pinned address to bind on the actual socket so DNS rebinding is impossible.
 */
export async function resolveAndValidateProxyHost(
  rawHostname: string,
  options?: ProxyHttpOptions
): Promise<ResolvedProxyAddress> {
  const hostname = stripBrackets(rawHostname)
  const devLocalAllowed = allowInsecureLocalProxy(options) && isLocalDevProxyHost(hostname)

  const ipFamily = isIP(hostname)
  if (ipFamily === 4 || ipFamily === 6) {
    validateResolvedIp(hostname, devLocalAllowed)
    return { address: hostname, family: ipFamily }
  }

  const lookupFn =
    options?.lookupImpl ??
    ((host: string, opts: { all: true }) => dnsLookup(host, { all: opts.all, verbatim: true }))
  const entries = await lookupFn(hostname, { all: true })
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Could not resolve organization proxy host.')
  }

  const validated: ResolvedProxyAddress[] = []
  for (const entry of entries) {
    const addr = typeof entry.address === 'string' ? entry.address.trim() : ''
    const detected = isIP(addr)
    if (detected !== 4 && detected !== 6) {
      throw new Error('Organization proxy DNS returned an invalid IP address.')
    }
    validateResolvedIp(addr, devLocalAllowed)
    validated.push({ address: addr, family: detected })
  }

  return validated[0]!
}

function validateResolvedIp(address: string, devLocalAllowed: boolean): void {
  if (devLocalAllowed) {
    if (!isLoopbackIp(address)) {
      throw new Error('Local dev proxy override only permits loopback IP addresses.')
    }
    return
  }
  if (isPrivateOrReservedIp(address)) {
    throw new Error('Proxy host resolved to a private, loopback, or reserved IP address.')
  }
}

/**
 * Performs an SSRF-hardened, DNS-pinned HTTP(S) request to a validated proxy URL.
 * Rejects HTTP 301/302/303/307/308 redirects outright to prevent redirect-based SSRF.
 */
export async function proxyRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: ProxyHttpOptions
): Promise<Response> {
  const rawUrl =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const validatedUrl = validateProxyUrl(rawUrl, {
    isPackaged: options?.isPackaged,
    env: options?.env,
    allowPath: true,
    allowQuery: false
  })
  const parsed = new URL(validatedUrl)
  const protocol = parsed.protocol === 'http:' ? 'http:' : 'https:'
  const hostname = stripBrackets(parsed.hostname)
  const pinned = await resolveAndValidateProxyHost(hostname, options)

  const { headers, bodyBuffer } = await serializeRequest(init, parsed.host)
  const method = (init?.method ?? 'GET').toUpperCase()
  const signal = init?.signal ?? undefined
  if (signal?.aborted) {
    throw abortError(signal.reason)
  }

  const pinnedLookup: LookupFunction = (_host, lookupOpts, cb) => {
    if (typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all) {
      cb(null, [{ address: pinned.address, family: pinned.family }])
      return
    }
    cb(null, pinned.address, pinned.family)
  }

  const port = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80
  const reqOptions: HttpsRequestOptions = {
    protocol,
    hostname,
    port,
    path: `${parsed.pathname}${parsed.search}`,
    method,
    headers,
    lookup: pinnedLookup,
    ...(protocol === 'https:'
      ? {
          rejectUnauthorized: true,
          ...(isIP(hostname) === 0 ? { servername: hostname } : {})
        }
      : {})
  }

  const maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const makeRequest =
    options?.requestImpl ??
    ((proto: 'http:' | 'https:', opts: HttpsRequestOptions, cb: (res: IncomingMessage) => void) =>
      proto === 'https:' ? httpsRequest(opts, cb) : httpRequest(opts, cb))

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    const finishError = (err: unknown): void => {
      if (settled) return
      settled = true
      cleanupAbort()
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    const req = makeRequest(protocol, reqOptions, (res) => {
      const status = res.statusCode ?? 0
      if (REDIRECT_STATUSES.has(status)) {
        res.resume()
        req.destroy()
        finishError(new Error(`Proxy requests cannot follow HTTP redirects (status ${status}).`))
        return
      }

      const chunks: Buffer[] = []
      let totalBytes = 0
      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.length
        if (totalBytes > maxResponseBytes) {
          res.destroy()
          finishError(new Error('Organization proxy response exceeded maximum allowed size.'))
          return
        }
        chunks.push(buf)
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        cleanupAbort()
        const responseHeaders = toWebHeaders(res.headers)
        const body = status === 204 || status === 304 ? null : Buffer.concat(chunks)
        resolve(
          new Response(body, {
            status,
            statusText: res.statusMessage ?? '',
            headers: responseHeaders
          })
        )
      })
      res.on('error', finishError)
    })

    const onAbort = (): void => {
      const err = abortError(signal?.reason)
      req.destroy(err)
      finishError(err)
    }
    const cleanupAbort = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('error', finishError)
    if (bodyBuffer && bodyBuffer.length > 0) {
      req.end(bodyBuffer)
    } else {
      req.end()
    }
  })
}

export function createProxyFetch(options?: ProxyHttpOptions): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    proxyRequest(input, init, options)) as typeof fetch
}

async function serializeRequest(
  init: RequestInit | undefined,
  hostHeader: string
): Promise<{ headers: Record<string, string>; bodyBuffer: Buffer | null }> {
  const headers: Record<string, string> = { host: hostHeader }
  if (init?.headers) {
    const webHeaders = new Headers(init.headers)
    webHeaders.forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
  }

  const body = init?.body
  if (body === undefined || body === null) {
    return { headers, bodyBuffer: null }
  }
  if (typeof body === 'string') {
    const buf = Buffer.from(body, 'utf8')
    headers['content-length'] = String(buf.length)
    return { headers, bodyBuffer: buf }
  }
  if (body instanceof URLSearchParams) {
    const buf = Buffer.from(body.toString(), 'utf8')
    if (!headers['content-type']) {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
    }
    headers['content-length'] = String(buf.length)
    return { headers, bodyBuffer: buf }
  }
  if (body instanceof FormData) {
    const serialized = new Response(body)
    const contentType = serialized.headers.get('content-type')
    const buf = Buffer.from(await serialized.arrayBuffer())
    if (contentType) headers['content-type'] = contentType
    headers['content-length'] = String(buf.length)
    return { headers, bodyBuffer: buf }
  }
  if (body instanceof Blob) {
    const buf = Buffer.from(await body.arrayBuffer())
    if (body.type && !headers['content-type']) headers['content-type'] = body.type
    headers['content-length'] = String(buf.length)
    return { headers, bodyBuffer: buf }
  }
  if (body instanceof ArrayBuffer) {
    const buf = Buffer.from(body)
    headers['content-length'] = String(buf.length)
    return { headers, bodyBuffer: buf }
  }
  if (ArrayBuffer.isView(body)) {
    const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    headers['content-length'] = String(buf.length)
    return { headers, bodyBuffer: buf }
  }
  throw new Error('Unsupported proxy request body type.')
}

function toWebHeaders(nodeHeaders: IncomingMessage['headers']): Headers {
  const result = new Headers()
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) result.append(key, item)
    } else {
      result.set(key, value)
    }
  }
  return result
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error('Request aborted.')
  err.name = 'AbortError'
  return err
}
