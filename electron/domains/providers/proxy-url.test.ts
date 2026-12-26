import { describe, expect, it } from 'vitest'
import { isPrivateOrReservedIp, validateProxyEndpointUrl, validateProxyUrl } from './proxy-url'

describe('validateProxyUrl (SSRF & URL smuggling hardening)', () => {
  it('accepts valid public https origins and normalizes trailing slash', () => {
    expect(validateProxyUrl('https://proxy.animalaid.org')).toBe('https://proxy.animalaid.org')
    expect(validateProxyUrl('https://proxy.animalaid.org/')).toBe('https://proxy.animalaid.org')
    expect(validateProxyUrl('https://proxy.animalaid.org:8443')).toBe(
      'https://proxy.animalaid.org:8443'
    )
    expect(validateProxyUrl('https://93.184.216.34')).toBe('https://93.184.216.34')
    expect(validateProxyUrl('https://172.15.0.1')).toBe('https://172.15.0.1')
    expect(validateProxyUrl('https://172.32.0.1')).toBe('https://172.32.0.1')
    expect(validateProxyUrl('https://100.63.255.254')).toBe('https://100.63.255.254')
    expect(validateProxyUrl('https://100.128.0.1')).toBe('https://100.128.0.1')
    expect(validateProxyUrl('https://[2606:2800:220:1:248:1893:25c8:1946]')).toBe(
      'https://[2606:2800:220:1:248:1893:25c8:1946]'
    )
  })

  it('rejects non-https schemes', () => {
    for (const url of [
      'http://proxy.animalaid.org',
      'file:///etc/passwd',
      'data:text/plain,hello',
      'javascript:alert(1)',
      'ftp://proxy.animalaid.org',
      'ws://proxy.animalaid.org'
    ]) {
      expect(() => validateProxyUrl(url), url).toThrow()
    }
  })

  it('rejects userinfo, control chars, whitespace, fragments, queries, and non-root paths', () => {
    for (const url of [
      'https://user:pass@proxy.animalaid.org',
      'https://user@proxy.animalaid.org',
      'https://proxy.animalaid.org\n',
      'https://proxy.animalaid.org\r\nX-Inject: 1',
      'https://proxy.animalaid.org\0',
      ' https://proxy.animalaid.org',
      'https://proxy.animalaid.org ',
      'https://proxy.animalaid.org/v1',
      'https://proxy.animalaid.org/../',
      'https://proxy.animalaid.org/..',
      'https://proxy.animalaid.org//',
      'https://proxy.animalaid.org\\@evil.com',
      'https://proxy.animalaid.org#frag',
      'https://proxy.animalaid.org?a=1'
    ]) {
      expect(() => validateProxyUrl(url), url).toThrow()
    }
  })

  it('rejects syntactic private and internal hostnames', () => {
    for (const url of [
      'https://localhost',
      'https://localhost.',
      'https://foo.localhost',
      'https://api.bar.localhost',
      'https://printer.local',
      'https://metadata.google.internal',
      'https://service.internal.'
    ]) {
      expect(() => validateProxyUrl(url), url).toThrow()
    }
  })

  it('rejects all private, loopback, link-local, CGNAT, multicast, and reserved IPv4 literals', () => {
    for (const host of [
      '0.0.0.0',
      '0.12.34.56',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '127.1',
      '2130706433',
      '0x7f000001',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.255.254',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255'
    ]) {
      expect(() => validateProxyUrl(`https://${host}`), host).toThrow()
    }
  })

  it('rejects private/reserved IPv6 and IPv4-mapped IPv6 literals', () => {
    for (const host of [
      '[::]',
      '[::1]',
      '[fc00::1]',
      '[fd12:3456:789a::1]',
      '[fe80::1]',
      '[febf::1]',
      '[ff02::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::ffff:10.0.0.1]',
      '[::ffff:172.16.0.1]',
      '[::ffff:192.168.1.1]',
      '[::ffff:169.254.169.254]',
      '[::ffff:100.64.0.1]',
      '[::ffff:0.0.0.0]',
      '[64:ff9b::169.254.169.254]',
      '[64:ff9b:1::169.254.169.254]',
      '[64:ff9b:1::7f00:1]',
      '[64:ff9b:1::93.184.216.34]',
      '[2002:7f00:1::]',
      '[2002:a9fe:a9fe::]',
      '[2002:a00:1::]',
      '[2001:0::1]',
      '[2001:0000:4136:e378:8000:63bf:3fff:fdd2]'
    ]) {
      expect(() => validateProxyUrl(`https://${host}`, { isPackaged: true }), host).toThrow()
    }

    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('::ffff:169.254.169.254')).toBe(true)
    expect(isPrivateOrReservedIp('64:ff9b:1::a9fe:a9fe')).toBe(true)
    expect(isPrivateOrReservedIp('2002:a00:1::')).toBe(true)
    expect(isPrivateOrReservedIp('2002:7f00:1::1')).toBe(true)
    expect(isPrivateOrReservedIp('2001:0::1')).toBe(true)
    expect(isPrivateOrReservedIp('2002:5db8:d822::1')).toBe(false)
    expect(isPrivateOrReservedIp('::ffff:93.184.216.34')).toBe(false)
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false)
  })

  it('hard-disables dev local override whenever isPackaged is true (or omitted)', () => {
    const devEnv = { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' }

    // Packaged build ALWAYS rejects http:// and private IPs even with env var set.
    expect(() =>
      validateProxyUrl('http://127.0.0.1:8787', { isPackaged: true, env: devEnv })
    ).toThrow()
    expect(() =>
      validateProxyUrl('http://localhost:8787', { isPackaged: true, env: devEnv })
    ).toThrow()
    expect(() =>
      validateProxyUrl('https://127.0.0.1:8787', { isPackaged: true, env: devEnv })
    ).toThrow()
    expect(() => validateProxyUrl('http://127.0.0.1:8787', { env: devEnv })).toThrow()

    // Non-packaged build WITHOUT env var also rejects.
    expect(() =>
      validateProxyUrl('http://127.0.0.1:8787', { isPackaged: false, env: {} })
    ).toThrow()

    // Non-packaged build WITH env var allows ONLY 127.0.0.1 and localhost, NOT other private/http hosts.
    expect(validateProxyUrl('http://127.0.0.1:8787', { isPackaged: false, env: devEnv })).toBe(
      'http://127.0.0.1:8787'
    )
    expect(validateProxyUrl('http://localhost:8787/', { isPackaged: false, env: devEnv })).toBe(
      'http://localhost:8787'
    )
    expect(() =>
      validateProxyUrl('http://10.0.0.1:8787', { isPackaged: false, env: devEnv })
    ).toThrow()
    expect(() =>
      validateProxyUrl('http://169.254.169.254', { isPackaged: false, env: devEnv })
    ).toThrow()
    expect(() =>
      validateProxyUrl('http://proxy.animalaid.org', { isPackaged: false, env: devEnv })
    ).toThrow()
  })

  it('validates same-origin endpoint URLs and rejects traversal or cross-origin redirects', () => {
    expect(
      validateProxyEndpointUrl(
        'https://proxy.animalaid.org/oauth/token',
        'https://proxy.animalaid.org'
      )
    ).toBe('https://proxy.animalaid.org/oauth/token')
    expect(() =>
      validateProxyEndpointUrl('https://evil.example/oauth/token', 'https://proxy.animalaid.org')
    ).toThrow(/match the proxy origin/)
    expect(() =>
      validateProxyEndpointUrl(
        'https://proxy.animalaid.org/oauth/../admin',
        'https://proxy.animalaid.org'
      )
    ).toThrow(/traversal/)
    expect(() =>
      validateProxyEndpointUrl(
        'https://proxy.animalaid.org/oauth/%2e%2e/admin',
        'https://proxy.animalaid.org'
      )
    ).toThrow(/traversal/)
  })
})
