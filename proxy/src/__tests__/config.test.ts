import { describe, expect, it } from 'vitest'
import { loadConfig } from '../config.js'
import {
  TEST_OIDC_SECRET,
  TEST_OPENAI_KEY,
  TEST_SIGNING_SECRET,
  TEST_XAI_KEY
} from './test-helpers.js'

const BASE_ENV: NodeJS.ProcessEnv = {
  MEETREC_PROXY_PUBLIC_BASE_URL: 'https://proxy.animalaidunlimited.org',
  MEETREC_PROXY_ORG_NAME: 'Animal Aid Unlimited',
  MEETREC_PROXY_TOKEN_SIGNING_SECRET: TEST_SIGNING_SECRET,
  MEETREC_PROXY_IDP_PRESET: 'google',
  MEETREC_PROXY_GOOGLE_HD: 'animalaidunlimited.org',
  MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: 'animalaidunlimited.org',
  MEETREC_PROXY_OIDC_CLIENT_ID: 'google-client-id',
  MEETREC_PROXY_OIDC_CLIENT_SECRET: TEST_OIDC_SECRET,
  MEETREC_PROXY_OPENAI_API_KEY: TEST_OPENAI_KEY
}

describe('loadConfig', () => {
  it('loads valid Google Workspace + OpenAI defaults cleanly', () => {
    const cfg = loadConfig(BASE_ENV)
    expect(cfg.publicBaseUrl).toBe('https://proxy.animalaidunlimited.org')
    expect(cfg.oidc.preset).toBe('google')
    expect(cfg.oidc.issuer).toBe('https://accounts.google.com')
    expect(cfg.oidc.googleHd).toBe('animalaidunlimited.org')
    expect(cfg.voice.provider).toBe('openai')
    expect(cfg.voice.models).toEqual(['gpt-4o-transcribe-diarize'])
    expect(cfg.ai.models).toEqual(['gpt-4.1-mini'])
    expect(cfg.capabilities).toEqual({
      diarize: true,
      maxUploadBytes: 20_971_520,
      maxChunkSeconds: 1200
    })
  })

  it('supports Entra ID preset and mixed xAI/OpenAI upstreams', () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      MEETREC_PROXY_IDP_PRESET: 'entra',
      MEETREC_PROXY_GOOGLE_HD: undefined,
      MEETREC_PROXY_ALLOWED_TENANT_ID: '11111111-2222-3333-4444-555555555555',
      MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'xai',
      MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'xai',
      MEETREC_PROXY_XAI_API_KEY: TEST_XAI_KEY
    })
    expect(cfg.oidc.issuer).toBe(
      'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0'
    )
    expect(cfg.voice.provider).toBe('xai')
    expect(cfg.voice.models).toEqual(['grok-voice-transcribe-2.0'])
    expect(cfg.ai.models).toEqual(['grok-4.5'])
    expect(cfg.capabilities.diarize).toBe(true)
  })

  it('fails fast on missing or weak signing secret', () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, MEETREC_PROXY_TOKEN_SIGNING_SECRET: undefined })
    ).toThrow(/TOKEN_SIGNING_SECRET/i)
    expect(() =>
      loadConfig({ ...BASE_ENV, MEETREC_PROXY_TOKEN_SIGNING_SECRET: 'too-short' })
    ).toThrow(/32 bytes/i)
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MEETREC_PROXY_TOKEN_SIGNING_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      })
    ).toThrow(/placeholder or weak/i)
  })

  it('fails fast on non-HTTPS PUBLIC_BASE_URL unless explicitly allowed', () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, MEETREC_PROXY_PUBLIC_BASE_URL: 'http://proxy.example.org' })
    ).toThrow(/https:\/\//i)
  })

  it('fails closed when no domain, email, hd, or tenant restriction is configured', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MEETREC_PROXY_GOOGLE_HD: undefined,
        MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS: undefined,
        MEETREC_PROXY_ALLOWED_EMAILS: undefined
      })
    ).toThrow(/Fail-closed auth restriction/i)
  })

  it('fails fast when required upstream API key is missing', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'xai',
        MEETREC_PROXY_XAI_API_KEY: undefined
      })
    ).toThrow(/MEETREC_PROXY_XAI_API_KEY/i)
  })
})
