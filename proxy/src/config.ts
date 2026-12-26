import {
  nonEmpty,
  parseBool,
  parseCsv,
  parseCsvLower,
  parseIntRange,
  parsePositiveNumber,
  parseProvider,
  requireNonEmpty,
  requireSigningSecret,
  requireUrl,
  uniqueStrings,
  validateSafeModelIds
} from './config-env.js'

export type UpstreamProvider = 'openai' | 'xai' | 'gemini'
export type IdpPreset = 'google' | 'entra' | 'oidc'

export interface OidcConfig {
  preset: IdpPreset
  issuer: string
  clientId: string
  clientSecret: string
  scopes: string
  allowedEmailDomains: string[]
  allowedEmails: string[]
  googleHd: string | null
  allowedTenantId: string | null
  allowAnyOidcUser: boolean
}

export interface UpstreamRoleConfig {
  provider: UpstreamProvider
  apiKey: string
  baseUrl: string
  primaryModel: string
  models: string[]
}

export interface QuotaConfig {
  userDailySttMinutes: number
  userDailyChatRequests: number
  orgDailyRequestLimit: number
  userRateLimitPerMin: number
  maxSttBodyBytes: number
  maxChatBodyBytes: number
}

export interface ProxyCapabilities {
  diarize: boolean
  maxUploadBytes: number
  maxChunkSeconds: number
}

export interface ProxyConfig {
  version: string
  publicBaseUrl: string
  listenHost: string
  listenPort: number
  orgName: string
  orgLogoUrl: string | null
  oidc: OidcConfig
  voice: UpstreamRoleConfig
  ai: UpstreamRoleConfig
  tokenSigningSecret: string
  accessTokenTtlSec: number
  refreshTokenTtlDays: number
  dataDir: string
  quotas: QuotaConfig
  capabilities: ProxyCapabilities
  allowInsecureHttp: boolean
}

export const PROXY_VERSION = '0.1.0'

const GOOGLE_ISSUER = 'https://accounts.google.com'
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com'
const DEFAULT_XAI_BASE_URL = 'https://api.x.ai'
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'
const DEFAULT_OPENAI_VOICE_MODEL = 'gpt-4o-transcribe-diarize'
const DEFAULT_OPENAI_AI_MODEL = 'gpt-4.1-mini'
const DEFAULT_XAI_VOICE_MODEL = 'grok-voice-transcribe-2.0'
const DEFAULT_XAI_AI_MODEL = 'grok-4.5'
const DEFAULT_GEMINI_VOICE_MODEL = 'gemini-4-neon'
const DEFAULT_GEMINI_AI_MODEL = 'gemini-4-neon'

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const allowInsecureHttp = parseBool(env.MEETREC_PROXY_ALLOW_INSECURE_HTTP, false)
  const publicBaseUrl = requireUrl(
    env.MEETREC_PROXY_PUBLIC_BASE_URL,
    'MEETREC_PROXY_PUBLIC_BASE_URL',
    allowInsecureHttp
  )
  const listenHost = nonEmpty(env.MEETREC_PROXY_LISTEN_HOST) ?? '127.0.0.1'
  const listenPort = parseIntRange(env.MEETREC_PROXY_LISTEN_PORT, 8787, 0, 65535, 'LISTEN_PORT')
  const orgName = nonEmpty(env.MEETREC_PROXY_ORG_NAME) ?? 'MeetRec Organization'
  const orgLogoUrl = env.MEETREC_PROXY_ORG_LOGO_URL?.trim()
    ? requireUrl(env.MEETREC_PROXY_ORG_LOGO_URL, 'MEETREC_PROXY_ORG_LOGO_URL', allowInsecureHttp)
    : null

  const tokenSigningSecret = requireSigningSecret(env.MEETREC_PROXY_TOKEN_SIGNING_SECRET)
  const accessTokenTtlSec = parseIntRange(
    env.MEETREC_PROXY_ACCESS_TOKEN_TTL_SEC,
    1800,
    60,
    86400,
    'ACCESS_TOKEN_TTL_SEC'
  )
  const refreshTokenTtlDays = parseIntRange(
    env.MEETREC_PROXY_REFRESH_TOKEN_TTL_DAYS,
    30,
    1,
    365,
    'REFRESH_TOKEN_TTL_DAYS'
  )
  const dataDir = nonEmpty(env.MEETREC_PROXY_DATA_DIR) ?? '/var/lib/meetrec-proxy'

  const oidc = loadOidcConfig(env, allowInsecureHttp)
  const voiceProvider = parseProvider(
    env.MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER,
    'openai',
    'MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER'
  )
  const aiProvider = parseProvider(
    env.MEETREC_PROXY_UPSTREAM_AI_PROVIDER,
    'openai',
    'MEETREC_PROXY_UPSTREAM_AI_PROVIDER'
  )

  const voice = buildUpstreamRole(env, voiceProvider, 'voice', allowInsecureHttp)
  const ai = buildUpstreamRole(env, aiProvider, 'ai', allowInsecureHttp)

  const quotas: QuotaConfig = {
    userDailySttMinutes: parsePositiveNumber(
      env.MEETREC_PROXY_USER_DAILY_STT_MINUTES,
      240,
      'USER_DAILY_STT_MINUTES'
    ),
    userDailyChatRequests: parseIntRange(
      env.MEETREC_PROXY_USER_DAILY_CHAT_REQUESTS,
      100,
      1,
      100_000,
      'USER_DAILY_CHAT_REQUESTS'
    ),
    orgDailyRequestLimit: parseIntRange(
      env.MEETREC_PROXY_ORG_DAILY_REQUEST_LIMIT,
      2000,
      1,
      1_000_000,
      'ORG_DAILY_REQUEST_LIMIT'
    ),
    userRateLimitPerMin: parseIntRange(
      env.MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN,
      30,
      1,
      10_000,
      'USER_RATE_LIMIT_PER_MIN'
    ),
    maxSttBodyBytes: parseIntRange(
      env.MEETREC_PROXY_MAX_STT_BODY_BYTES,
      26_214_400,
      1024,
      52_428_800,
      'MAX_STT_BODY_BYTES'
    ),
    maxChatBodyBytes: parseIntRange(
      env.MEETREC_PROXY_MAX_CHAT_BODY_BYTES,
      4_194_304,
      1024,
      16_777_216,
      'MAX_CHAT_BODY_BYTES'
    )
  }

  const diarize =
    voice.provider === 'xai' ||
    voice.provider === 'gemini' ||
    voice.models.some((m) => m.toLowerCase().includes('diarize'))

  const capabilities: ProxyCapabilities = {
    diarize,
    maxUploadBytes: Math.min(20_971_520, quotas.maxSttBodyBytes),
    maxChunkSeconds: 1200
  }

  return {
    version: PROXY_VERSION,
    publicBaseUrl,
    listenHost,
    listenPort,
    orgName,
    orgLogoUrl,
    oidc,
    voice,
    ai,
    tokenSigningSecret,
    accessTokenTtlSec,
    refreshTokenTtlDays,
    dataDir,
    quotas,
    capabilities,
    allowInsecureHttp
  }
}

function loadOidcConfig(env: NodeJS.ProcessEnv, allowInsecureHttp: boolean): OidcConfig {
  const rawPreset = nonEmpty(env.MEETREC_PROXY_IDP_PRESET)?.toLowerCase()
  const googleHd = nonEmpty(env.MEETREC_PROXY_GOOGLE_HD)?.toLowerCase() ?? null
  const allowedTenantId = nonEmpty(env.MEETREC_PROXY_ALLOWED_TENANT_ID) ?? null
  const rawIssuer = nonEmpty(env.MEETREC_PROXY_OIDC_ISSUER)

  let preset: IdpPreset
  if (rawPreset === 'google' || rawPreset === 'entra' || rawPreset === 'oidc') {
    preset = rawPreset
  } else if (rawPreset) {
    throw new Error(`Invalid MEETREC_PROXY_IDP_PRESET: "${rawPreset}" (use google, entra, or oidc)`)
  } else if (googleHd || rawIssuer === GOOGLE_ISSUER) {
    preset = 'google'
  } else if (allowedTenantId) {
    preset = 'entra'
  } else {
    preset = 'oidc'
  }

  let issuer: string
  if (rawIssuer) {
    issuer = requireUrl(rawIssuer, 'MEETREC_PROXY_OIDC_ISSUER', allowInsecureHttp)
  } else if (preset === 'google') {
    issuer = GOOGLE_ISSUER
  } else if (preset === 'entra') {
    if (!allowedTenantId) {
      throw new Error('MEETREC_PROXY_ALLOWED_TENANT_ID is required when IDP_PRESET=entra')
    }
    issuer = `https://login.microsoftonline.com/${encodeURIComponent(allowedTenantId)}/v2.0`
  } else {
    throw new Error('MEETREC_PROXY_OIDC_ISSUER is required')
  }

  const clientId = requireNonEmpty(env.MEETREC_PROXY_OIDC_CLIENT_ID, 'MEETREC_PROXY_OIDC_CLIENT_ID')
  const clientSecret = requireNonEmpty(
    env.MEETREC_PROXY_OIDC_CLIENT_SECRET,
    'MEETREC_PROXY_OIDC_CLIENT_SECRET'
  )
  const scopes = nonEmpty(env.MEETREC_PROXY_OIDC_SCOPES) ?? 'openid email profile'
  const allowedEmailDomains = parseCsvLower(env.MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS)
  const allowedEmails = parseCsvLower(env.MEETREC_PROXY_ALLOWED_EMAILS)
  const allowAnyOidcUser = parseBool(env.MEETREC_PROXY_ALLOW_ANY_OIDC_USER, false)

  const hasRestriction =
    allowedEmailDomains.length > 0 ||
    allowedEmails.length > 0 ||
    googleHd !== null ||
    allowedTenantId !== null

  if (!hasRestriction && !allowAnyOidcUser) {
    throw new Error(
      'Fail-closed auth restriction required: set MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS, ' +
        'MEETREC_PROXY_ALLOWED_EMAILS, MEETREC_PROXY_GOOGLE_HD, or MEETREC_PROXY_ALLOWED_TENANT_ID ' +
        '(or explicitly opt into MEETREC_PROXY_ALLOW_ANY_OIDC_USER=true for private IdPs).'
    )
  }

  if (
    issuer === GOOGLE_ISSUER &&
    allowedEmailDomains.length === 0 &&
    allowedEmails.length === 0 &&
    !googleHd
  ) {
    throw new Error(
      'Google OIDC requires MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS, MEETREC_PROXY_GOOGLE_HD, or MEETREC_PROXY_ALLOWED_EMAILS.'
    )
  }

  return {
    preset,
    issuer,
    clientId,
    clientSecret,
    scopes,
    allowedEmailDomains,
    allowedEmails,
    googleHd,
    allowedTenantId,
    allowAnyOidcUser
  }
}

function buildUpstreamRole(
  env: NodeJS.ProcessEnv,
  provider: UpstreamProvider,
  role: 'voice' | 'ai',
  allowInsecureHttp: boolean
): UpstreamRoleConfig {
  if (provider === 'openai') {
    const apiKey = requireNonEmpty(env.MEETREC_PROXY_OPENAI_API_KEY, 'MEETREC_PROXY_OPENAI_API_KEY')
    const baseUrl = requireUrl(
      env.MEETREC_PROXY_OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE_URL,
      'MEETREC_PROXY_OPENAI_BASE_URL',
      allowInsecureHttp
    )
    const primaryModel =
      role === 'voice'
        ? (nonEmpty(env.MEETREC_PROXY_OPENAI_VOICE_MODEL) ?? DEFAULT_OPENAI_VOICE_MODEL)
        : (nonEmpty(env.MEETREC_PROXY_OPENAI_AI_MODEL) ?? DEFAULT_OPENAI_AI_MODEL)
    const extra = parseCsv(
      role === 'voice' ? env.MEETREC_PROXY_OPENAI_VOICE_MODELS : env.MEETREC_PROXY_OPENAI_AI_MODELS
    )
    return {
      provider,
      apiKey,
      baseUrl,
      primaryModel,
      models: uniqueStrings([primaryModel, ...extra])
    }
  }

  if (provider === 'gemini') {
    const apiKey = requireNonEmpty(env.MEETREC_PROXY_GEMINI_API_KEY, 'MEETREC_PROXY_GEMINI_API_KEY')
    const baseUrl = requireUrl(
      env.MEETREC_PROXY_GEMINI_BASE_URL ?? DEFAULT_GEMINI_BASE_URL,
      'MEETREC_PROXY_GEMINI_BASE_URL',
      allowInsecureHttp
    )
    const primaryModel =
      role === 'voice'
        ? (nonEmpty(env.MEETREC_PROXY_GEMINI_VOICE_MODEL) ?? DEFAULT_GEMINI_VOICE_MODEL)
        : (nonEmpty(env.MEETREC_PROXY_GEMINI_AI_MODEL) ?? DEFAULT_GEMINI_AI_MODEL)
    const extra = parseCsv(
      role === 'voice' ? env.MEETREC_PROXY_GEMINI_VOICE_MODELS : env.MEETREC_PROXY_GEMINI_AI_MODELS
    )
    const models = uniqueStrings([primaryModel, ...extra])
    validateSafeModelIds(
      models,
      role === 'voice' ? 'MEETREC_PROXY_GEMINI_VOICE_MODEL' : 'MEETREC_PROXY_GEMINI_AI_MODEL'
    )
    return {
      provider,
      apiKey,
      baseUrl,
      primaryModel,
      models
    }
  }

  const apiKey = requireNonEmpty(env.MEETREC_PROXY_XAI_API_KEY, 'MEETREC_PROXY_XAI_API_KEY')
  const baseUrl = requireUrl(
    env.MEETREC_PROXY_XAI_BASE_URL ?? DEFAULT_XAI_BASE_URL,
    'MEETREC_PROXY_XAI_BASE_URL',
    allowInsecureHttp
  )
  const primaryModel =
    role === 'voice'
      ? (nonEmpty(env.MEETREC_PROXY_XAI_VOICE_MODEL) ?? DEFAULT_XAI_VOICE_MODEL)
      : (nonEmpty(env.MEETREC_PROXY_XAI_AI_MODEL) ?? DEFAULT_XAI_AI_MODEL)
  const extra = parseCsv(
    role === 'voice' ? env.MEETREC_PROXY_XAI_VOICE_MODELS : env.MEETREC_PROXY_XAI_AI_MODELS
  )
  return {
    provider,
    apiKey,
    baseUrl,
    primaryModel,
    models: uniqueStrings([primaryModel, ...extra])
  }
}
