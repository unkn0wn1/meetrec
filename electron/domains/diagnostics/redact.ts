const SENSITIVE_META_KEY_RE =
  /^(?:authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|bearer|transcript|summary|audio|pcm|bytes|buffer|segments|prompt|messages|content)$/i

const AUTH_HEADER_RE = /(\bauthorization\b\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s"',;}\]]+/gi
const BEARER_RE = /(\bbearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const API_KEY_PREFIX_RE =
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{10,}|xai-[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9._-]{10,}|AIza[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|mr_rt_[A-Za-z0-9._-]+)\b/g
const GOOGLE_REFRESH_TOKEN_RE = /(?<![A-Za-z0-9_-])1\/\/[A-Za-z0-9._-]+/g
const JSON_SECRET_RE =
  /("(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|secret|password|token|authorization)"\s*:\s*")([^"]*)(")/gi
const KV_SECRET_RE =
  /(\b(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|secret|password|code_verifier)\s*[=:]\s*)([^\s&"',;}\]]+)/gi
const OAUTH_QUERY_RE =
  /([?&](?:code|state|access_token|refresh_token|id_token|token|client_secret|code_verifier|session_state)=)([^&#\s"']+)/gi
const BARE_OAUTH_PARAM_RE = /(\b(?:code|state)=)([^\s&#"',;}\]]+)/gi

export function redactLogText(input: string): string {
  return input
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(API_KEY_PREFIX_RE, '[REDACTED_KEY]')
    .replace(GOOGLE_REFRESH_TOKEN_RE, '[REDACTED_KEY]')
    .replace(JSON_SECRET_RE, '$1[REDACTED]$3')
    .replace(OAUTH_QUERY_RE, '$1[REDACTED]')
    .replace(BARE_OAUTH_PARAM_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(/\r\n|\r|\n/g, ' | ')
}

export function formatSafeMeta(meta?: Record<string, unknown>): string {
  if (!meta) return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(meta)) {
    if (SENSITIVE_META_KEY_RE.test(key)) {
      parts.push(`${key}=[REDACTED]`)
      continue
    }
    if (value === undefined) continue
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${String(value)}`)
      continue
    }
    if (typeof value === 'string') {
      parts.push(`${key}=${redactLogText(value).slice(0, 300)}`)
      continue
    }
    if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
      parts.push(`${key}=[BINARY:${value.byteLength}B]`)
      continue
    }
    parts.push(`${key}=${redactLogText(safeJson(value)).slice(0, 300)}`)
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return '[Unserializable]'
  }
}
