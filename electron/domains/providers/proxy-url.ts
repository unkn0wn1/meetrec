import { isIP } from 'node:net'

// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i
const DOT_SEGMENT_RE = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i

export interface ProxyUrlValidationOptions {
  /** Must be explicitly `false` to allow dev-only local proxy overrides. Defaults to `true` (fail-closed). */
  isPackaged?: boolean
  env?: NodeJS.ProcessEnv
  /** Allow a non-root clean path (for discovery endpoints). Defaults to `false` (origin-only). */
  allowPath?: boolean
  /** Allow query parameters (only for built authorization URLs). Defaults to `false`. */
  allowQuery?: boolean
}

export function allowInsecureLocalProxy(options?: ProxyUrlValidationOptions): boolean {
  if (options?.isPackaged !== false) return false
  const env = options.env ?? process.env
  return env.MEETREC_ALLOW_INSECURE_LOCAL_PROXY === '1'
}

export function isLocalDevProxyHost(hostname: string): boolean {
  const normalized = stripBrackets(hostname).toLowerCase().replace(/\.+$/, '')
  return normalized === '127.0.0.1' || normalized === 'localhost'
}

/**
 * Strictly validates an organization proxy URL against SSRF and URL smuggling.
 * Enforces `https://` origin-only by default; dev override requires BOTH
 * `isPackaged === false` AND `MEETREC_ALLOW_INSECURE_LOCAL_PROXY === '1'`.
 */
export function validateProxyUrl(rawUrl: string, options?: ProxyUrlValidationOptions): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new Error('Enter a valid organization proxy URL.')
  }
  if (CONTROL_OR_SPACE_RE.test(rawUrl)) {
    throw new Error('Proxy URL must not contain whitespace or control characters.')
  }
  if (rawUrl.includes('\\')) {
    throw new Error('Proxy URL contains an invalid backslash.')
  }
  if (rawUrl.includes('@')) {
    throw new Error('Proxy URL must not contain credentials (userinfo).')
  }
  if (rawUrl.includes('#')) {
    throw new Error('Proxy URL must not contain a fragment.')
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Proxy URL is not a valid URL.')
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Proxy URL must not contain credentials (userinfo).')
  }
  if (parsed.hash !== '') {
    throw new Error('Proxy URL must not contain a fragment.')
  }

  const allowQuery = options?.allowQuery === true
  if (!allowQuery && (parsed.search !== '' || rawUrl.includes('?'))) {
    throw new Error('Proxy URL must not contain a query string.')
  }

  const allowPath = options?.allowPath === true
  const rawAfterOrigin = extractRawPathAfterAuthority(rawUrl)
  if (rawAfterOrigin === null) {
    throw new Error('Proxy URL is not a valid URL.')
  }
  if (!allowPath) {
    if (rawAfterOrigin !== '' && rawAfterOrigin !== '/') {
      throw new Error('Proxy URL must be an origin only (https://host[:port]).')
    }
    if (parsed.pathname !== '/') {
      throw new Error('Proxy URL must be an origin only (https://host[:port]).')
    }
  } else {
    const rawPathOnly = rawAfterOrigin.split('?')[0] ?? ''
    if (DOT_SEGMENT_RE.test(rawPathOnly) || rawPathOnly.includes('//')) {
      throw new Error('Proxy URL must not contain path traversal segments.')
    }
  }

  const rawHost = stripBrackets(parsed.hostname)
  if (!rawHost || rawHost.includes('%')) {
    throw new Error('Proxy URL must specify a valid host.')
  }

  const insecureLocalAllowed = allowInsecureLocalProxy(options) && isLocalDevProxyHost(rawHost)
  if (parsed.protocol !== 'https:') {
    if (!(insecureLocalAllowed && parsed.protocol === 'http:')) {
      throw new Error('Proxy URL must use https://.')
    }
  }

  if (!insecureLocalAllowed) {
    assertPublicProxyHost(rawHost)
  }

  if (!allowPath) return parsed.origin
  return allowQuery ? parsed.toString() : `${parsed.origin}${parsed.pathname}`
}

/**
 * Validates a proxy endpoint URL (from discovery or constructed requests) through
 * `validateProxyUrl` and verifies it shares the exact same origin as `expectedOrigin`.
 */
export function validateProxyEndpointUrl(
  rawUrl: string,
  expectedOrigin: string,
  options?: Omit<ProxyUrlValidationOptions, 'allowPath'>
): string {
  const normalizedOrigin = validateProxyUrl(expectedOrigin, {
    isPackaged: options?.isPackaged,
    env: options?.env
  })
  const validated = validateProxyUrl(rawUrl, {
    isPackaged: options?.isPackaged,
    env: options?.env,
    allowPath: true,
    allowQuery: options?.allowQuery
  })
  if (new URL(validated).origin !== normalizedOrigin) {
    throw new Error('Proxy endpoint URL must match the proxy origin.')
  }
  return validated
}

export function assertPublicProxyHost(rawHost: string): void {
  const host = stripBrackets(rawHost).toLowerCase()
  const cleanName = host.replace(/\.+$/, '')
  if (!cleanName) {
    throw new Error('Proxy URL must specify a valid host.')
  }
  if (
    cleanName === 'localhost' ||
    cleanName.endsWith('.localhost') ||
    cleanName.endsWith('.local') ||
    cleanName.endsWith('.internal')
  ) {
    throw new Error('Proxy host cannot target localhost or internal domains.')
  }
  if (isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    throw new Error('Proxy host cannot target private, loopback, or reserved IP addresses.')
  }
}

export function isLoopbackIp(ip: string): boolean {
  const clean = stripBrackets(ip).trim().toLowerCase()
  const v4 = parseIpv4(clean)
  if (v4) return v4[0] === 127
  const v6 = parseIpv6(clean)
  if (!v6) return false
  if (
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 1
  ) {
    return true
  }
  const mapped =
    v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff
      ? ipv4FromPair(v6[6] ?? 0, v6[7] ?? 0)
      : null
  return mapped !== null && mapped[0] === 127
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = stripBrackets(ip).trim().toLowerCase()
  if (!clean || clean.includes('%')) return true
  const v4 = parseIpv4(clean)
  if (v4) return isPrivateOrReservedIpv4(v4)
  const v6 = parseIpv6(clean)
  if (v6) return isPrivateOrReservedIpv6(v6)
  return true
}

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false
}

function isPrivateOrReservedIpv6(g: number[]): boolean {
  const allZero = g.every((part) => part === 0)
  if (allZero) return true // :: unspecified
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 1
  ) {
    return true // ::1 loopback
  }
  const g0 = g[0] ?? 0
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (g0 === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true // 64:ff9b:1::/48 RFC 8215 local-use NAT64
  if (g0 === 0x2001 && g[1] === 0x0000) return true // 2001:0000::/32 Teredo tunneling

  const embedded = extractEmbeddedIpv4(g)
  if (embedded) return isPrivateOrReservedIpv4(embedded)
  return false
}

function extractEmbeddedIpv4(g: number[]): [number, number, number, number] | null {
  if (g[0] === 0x2002) {
    // 2002::/16 6to4 embeds IPv4 in groups 1 and 2 (2002:AABB:CCDD::).
    return ipv4FromPair(g[1] ?? 0, g[2] ?? 0)
  }
  const isMapped =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff
  const isTranslated =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0
  const isCompat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  const isNat64 =
    g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  if (!isMapped && !isTranslated && !isCompat && !isNat64) return null
  return ipv4FromPair(g[6] ?? 0, g[7] ?? 0)
}

function ipv4FromPair(hi: number, lo: number): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
}

function parseIpv4(input: string): [number, number, number, number] | null {
  const parts = input.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function parseIpv6(input: string): number[] | null {
  if (!input.includes(':')) return null
  let work = input
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups.
  const lastColon = work.lastIndexOf(':')
  const tail = work.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail)
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = work.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  if (halves.length === 1 && left.length !== 8) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 0 || (halves.length === 2 && missing === 0)) return null

  const groups: number[] = []
  for (const token of left) {
    if (!HEX_GROUP_RE.test(token)) return null
    groups.push(parseInt(token, 16))
  }
  for (let i = 0; i < missing; i += 1) groups.push(0)
  for (const token of right) {
    if (!HEX_GROUP_RE.test(token)) return null
    groups.push(parseInt(token, 16))
  }
  return groups.length === 8 ? groups : null
}

function stripBrackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1)
  }
  return hostname
}

function extractRawPathAfterAuthority(rawUrl: string): string | null {
  const schemeSep = rawUrl.indexOf('://')
  if (schemeSep <= 0) return null
  const rest = rawUrl.slice(schemeSep + 3)
  const slashIdx = rest.indexOf('/')
  const queryIdx = rest.indexOf('?')
  let cut = -1
  if (slashIdx >= 0 && queryIdx >= 0) cut = Math.min(slashIdx, queryIdx)
  else if (slashIdx >= 0) cut = slashIdx
  else if (queryIdx >= 0) cut = queryIdx
  if (cut < 0) return ''
  return rest.slice(cut)
}
