export interface AuthRequestRow {
  idpState: string
  idpNonce: string
  idpCodeVerifier: string
  clientRedirectUri: string
  clientState: string
  clientCodeChallenge: string
  expiresAt: number
}

export interface AuthCodeRow {
  codeHash: string
  clientRedirectUri: string
  clientCodeChallenge: string
  userId: string
  userEmail: string
  userName: string
  expiresAt: number
  consumedAt: number | null
}

export interface SessionRow {
  id: string
  userId: string
  email: string
  name: string
  createdAt: number
  revokedAt: number | null
}

export interface RefreshTokenWithSession {
  tokenHash: string
  sessionId: string
  expiresAt: number
  rotatedAt: number | null
  revokedAt: number | null
  session: SessionRow
}

export interface UsageEventInput {
  userId: string
  route: string
  provider: string
  model: string
  statusCode: number
  latencyMs: number
  requestBytes: number
  estimatedUnits: number
  createdAt: number
}

/**
 * Strictly metadata-only schema: zero columns for audio, transcripts, prompts, or responses.
 */
export const PROXY_SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS auth_requests (
    idp_state TEXT PRIMARY KEY,
    idp_nonce TEXT NOT NULL,
    idp_code_verifier TEXT NOT NULL,
    client_redirect_uri TEXT NOT NULL,
    client_state TEXT NOT NULL,
    client_code_challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auth_codes (
    code_hash TEXT PRIMARY KEY,
    client_redirect_uri TEXT NOT NULL,
    client_code_challenge TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_email TEXT NOT NULL,
    user_name TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session ON refresh_tokens(session_id);

  CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    route TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    request_bytes INTEGER NOT NULL,
    estimated_units REAL NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_usage_events_user_time ON usage_events(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_usage_events_time ON usage_events(created_at);
`
