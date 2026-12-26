import { describe, expect, it } from 'vitest'
import { discoverProxy, parseProxyDiscovery } from './proxy-discovery'

const ORIGIN = 'https://proxy.animalaid.org'

function validDiscovery(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    orgName: 'Animal Aid Unlimited',
    logoUrl: `${ORIGIN}/logo.png`,
    authMethod: 'pkce',
    authorizationEndpoint: `${ORIGIN}/oauth/authorize`,
    tokenEndpoint: `${ORIGIN}/oauth/token`,
    revokeEndpoint: `${ORIGIN}/oauth/revoke`,
    apiBaseUrl: ORIGIN,
    models: {
      voice: ['gpt-4o-transcribe-diarize'],
      ai: ['gpt-4.1-mini']
    },
    capabilities: {
      diarize: true,
      maxUploadBytes: 20_971_520,
      maxChunkSeconds: 1200
    },
    ...overrides
  }
}

describe('proxy-discovery', () => {
  it('parses a valid same-origin discovery document', () => {
    const parsed = parseProxyDiscovery(validDiscovery(), ORIGIN)
    expect(parsed).toEqual({
      version: 1,
      orgName: 'Animal Aid Unlimited',
      logoUrl: `${ORIGIN}/logo.png`,
      authMethod: 'pkce',
      authorizationEndpoint: `${ORIGIN}/oauth/authorize`,
      tokenEndpoint: `${ORIGIN}/oauth/token`,
      revokeEndpoint: `${ORIGIN}/oauth/revoke`,
      apiBaseUrl: ORIGIN,
      models: {
        voice: ['gpt-4o-transcribe-diarize'],
        ai: ['gpt-4.1-mini']
      },
      capabilities: {
        diarize: true,
        maxUploadBytes: 20_971_520,
        maxChunkSeconds: 1200
      }
    })

    const minimal = parseProxyDiscovery(
      validDiscovery({ logoUrl: null, revokeEndpoint: undefined }),
      ORIGIN
    )
    expect(minimal.logoUrl).toBeNull()
    expect(minimal.revokeEndpoint).toBeNull()
  })

  it('rejects cross-origin or private-IP endpoint URLs in the discovery document', () => {
    expect(() =>
      parseProxyDiscovery(
        validDiscovery({ authorizationEndpoint: 'https://evil.example/oauth/authorize' }),
        ORIGIN
      )
    ).toThrow(/authorizationEndpoint/)

    expect(() =>
      parseProxyDiscovery(
        validDiscovery({ tokenEndpoint: 'https://169.254.169.254/oauth/token' }),
        ORIGIN
      )
    ).toThrow(/tokenEndpoint/)

    expect(() =>
      parseProxyDiscovery(
        validDiscovery({ revokeEndpoint: 'https://other.animalaid.org/oauth/revoke' }),
        ORIGIN
      )
    ).toThrow(/revokeEndpoint/)

    expect(() =>
      parseProxyDiscovery(validDiscovery({ apiBaseUrl: 'https://other.animalaid.org' }), ORIGIN)
    ).toThrow(/apiBaseUrl/)

    expect(() =>
      parseProxyDiscovery(validDiscovery({ logoUrl: 'https://cdn.evil.example/logo.png' }), ORIGIN)
    ).toThrow(/logoUrl/)

    expect(() =>
      parseProxyDiscovery(
        validDiscovery({ tokenEndpoint: `http://proxy.animalaid.org/oauth/token` }),
        ORIGIN
      )
    ).toThrow(/tokenEndpoint/)
  })

  it('rejects invalid discovery schema fields', () => {
    expect(() => parseProxyDiscovery(validDiscovery({ version: 2 }), ORIGIN)).toThrow(/version/)
    expect(() => parseProxyDiscovery(validDiscovery({ orgName: '   ' }), ORIGIN)).toThrow(/orgName/)
    expect(() => parseProxyDiscovery(validDiscovery({ authMethod: 'implicit' }), ORIGIN)).toThrow(
      /PKCE/
    )
    expect(() =>
      parseProxyDiscovery(validDiscovery({ models: { voice: [], ai: [] } }), ORIGIN)
    ).toThrow(/at least one model/)
    expect(() =>
      parseProxyDiscovery(
        validDiscovery({
          capabilities: { diarize: 'yes', maxUploadBytes: 20_000_000, maxChunkSeconds: 1200 }
        }),
        ORIGIN
      )
    ).toThrow(/diarize/)
    expect(() =>
      parseProxyDiscovery(
        validDiscovery({
          capabilities: { diarize: true, maxUploadBytes: 100, maxChunkSeconds: 1200 }
        }),
        ORIGIN
      )
    ).toThrow(/maxUploadBytes/)
    expect(() =>
      parseProxyDiscovery(
        validDiscovery({
          capabilities: { diarize: true, maxUploadBytes: 20_000_000, maxChunkSeconds: 5 }
        }),
        ORIGIN
      )
    ).toThrow(/maxChunkSeconds/)
  })

  it('fetches /.well-known/meetrec-proxy.json with timeout and validates URL before fetch', async () => {
    let called = false
    await expect(
      discoverProxy('http://127.0.0.1:8787', {
        isPackaged: true,
        env: { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' },
        fetchImpl: (async () => {
          called = true
          return new Response('{}', { status: 200 })
        }) as typeof fetch
      })
    ).rejects.toThrow(/https:\/\//)
    expect(called).toBe(false)

    const result = await discoverProxy(`${ORIGIN}/`, {
      isPackaged: true,
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe(`${ORIGIN}/.well-known/meetrec-proxy.json`)
        expect(init?.signal).toBeInstanceOf(AbortSignal)
        return new Response(JSON.stringify(validDiscovery()), { status: 200 })
      }) as typeof fetch
    })
    expect(result.baseUrl).toBe(ORIGIN)
    expect(result.discovery.orgName).toBe('Animal Aid Unlimited')
  })
})
