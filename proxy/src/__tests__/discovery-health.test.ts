import { afterEach, describe, expect, it } from 'vitest'
import type { ProxyServerInstance } from '../server.js'
import {
  TEST_OIDC_SECRET,
  TEST_OPENAI_KEY,
  TEST_SIGNING_SECRET,
  TEST_XAI_KEY,
  startTestProxy
} from './test-helpers.js'

let active: ProxyServerInstance | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
})

describe('healthz and discovery', () => {
  it('returns /healthz with org identity and zero secrets', async () => {
    const started = await startTestProxy()
    active = started.instance

    const res = await fetch(`${started.baseUrl}/healthz`)
    expect(res.status).toBe(200)
    const raw = await res.text()
    expect(raw).not.toContain(TEST_OPENAI_KEY)
    expect(raw).not.toContain(TEST_XAI_KEY)
    expect(raw).not.toContain(TEST_OIDC_SECRET)
    expect(raw).not.toContain(TEST_SIGNING_SECRET)

    const body = JSON.parse(raw) as Record<string, unknown>
    expect(body).toEqual({
      ok: true,
      orgName: 'Animal Aid Unlimited',
      version: '0.1.0'
    })
  })

  it('returns /.well-known/meetrec-proxy.json matching configured OpenAI models', async () => {
    const started = await startTestProxy()
    active = started.instance

    const res = await fetch(`${started.baseUrl}/.well-known/meetrec-proxy.json`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toEqual({
      version: 1,
      orgName: 'Animal Aid Unlimited',
      logoUrl: null,
      authMethod: 'pkce',
      authorizationEndpoint: 'https://proxy.animalaidunlimited.org/oauth/authorize',
      tokenEndpoint: 'https://proxy.animalaidunlimited.org/oauth/token',
      revokeEndpoint: 'https://proxy.animalaidunlimited.org/oauth/revoke',
      apiBaseUrl: 'https://proxy.animalaidunlimited.org',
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
  })

  it('derives xAI models and capabilities cleanly when xAI is configured', async () => {
    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'xai',
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'xai'
      }
    })
    active = started.instance

    const res = await fetch(`${started.baseUrl}/.well-known/meetrec-proxy.json`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      models: { voice: string[]; ai: string[] }
      capabilities: { diarize: boolean }
    }
    expect(body.models).toEqual({
      voice: ['grok-voice-transcribe-2.0'],
      ai: ['grok-4.5']
    })
    expect(body.capabilities.diarize).toBe(true)
  })
})
