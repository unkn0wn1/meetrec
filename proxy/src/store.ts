import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  PROXY_SCHEMA_SQL,
  type AuthCodeRow,
  type AuthRequestRow,
  type RefreshTokenWithSession,
  type SessionRow,
  type UsageEventInput
} from './store-schema.js'

export type {
  AuthCodeRow,
  AuthRequestRow,
  RefreshTokenWithSession,
  SessionRow,
  UsageEventInput
} from './store-schema.js'

export class ProxyStore {
  readonly db: DatabaseSync
  readonly dbPath: string

  constructor(dataDir: string) {
    if (dataDir === ':memory:') {
      this.dbPath = ':memory:'
    } else {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      this.dbPath = join(dataDir, 'meetrec-proxy.sqlite')
    }
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec(PROXY_SCHEMA_SQL)
  }

  saveAuthRequest(row: AuthRequestRow): void {
    this.db
      .prepare(
        `INSERT INTO auth_requests
         (idp_state, idp_nonce, idp_code_verifier, client_redirect_uri, client_state, client_code_challenge, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.idpState,
        row.idpNonce,
        row.idpCodeVerifier,
        row.clientRedirectUri,
        row.clientState,
        row.clientCodeChallenge,
        row.expiresAt
      )
  }

  saveAuthRequestIfUnderCap(row: AuthRequestRow, nowMs: number, maxPending: number): boolean {
    return this.inTransaction(() => {
      this.db.prepare('DELETE FROM auth_requests WHERE expires_at <= ?').run(nowMs)
      const countRow = this.db.prepare('SELECT COUNT(*) AS total FROM auth_requests').get()
      if (Number(countRow?.total ?? 0) >= maxPending) {
        return false
      }
      this.saveAuthRequest(row)
      return true
    })
  }

  consumeAuthRequest(idpState: string, nowMs: number): AuthRequestRow | null {
    const raw = this.db
      .prepare(
        `SELECT idp_state, idp_nonce, idp_code_verifier, client_redirect_uri, client_state, client_code_challenge, expires_at
         FROM auth_requests WHERE idp_state = ?`
      )
      .get(idpState)
    if (!raw) return null
    const deleted = this.db.prepare('DELETE FROM auth_requests WHERE idp_state = ?').run(idpState)
    if (Number(deleted.changes) !== 1) return null
    const expiresAt = Number(raw.expires_at)
    if (expiresAt <= nowMs) return null
    return {
      idpState: String(raw.idp_state),
      idpNonce: String(raw.idp_nonce),
      idpCodeVerifier: String(raw.idp_code_verifier),
      clientRedirectUri: String(raw.client_redirect_uri),
      clientState: String(raw.client_state),
      clientCodeChallenge: String(raw.client_code_challenge),
      expiresAt
    }
  }

  saveAuthCode(row: Omit<AuthCodeRow, 'consumedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO auth_codes
         (code_hash, client_redirect_uri, client_code_challenge, user_id, user_email, user_name, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(
        row.codeHash,
        row.clientRedirectUri,
        row.clientCodeChallenge,
        row.userId,
        row.userEmail,
        row.userName,
        row.expiresAt
      )
  }

  consumeAuthCode(codeHash: string, nowMs: number): AuthCodeRow | null {
    const raw = this.db
      .prepare(
        `SELECT code_hash, client_redirect_uri, client_code_challenge, user_id, user_email, user_name, expires_at, consumed_at
         FROM auth_codes WHERE code_hash = ?`
      )
      .get(codeHash)
    if (!raw || raw.consumed_at !== null) return null
    const expiresAt = Number(raw.expires_at)
    if (expiresAt <= nowMs) return null

    const updated = this.db
      .prepare('UPDATE auth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL')
      .run(nowMs, codeHash)
    if (Number(updated.changes) !== 1) return null

    return {
      codeHash: String(raw.code_hash),
      clientRedirectUri: String(raw.client_redirect_uri),
      clientCodeChallenge: String(raw.client_code_challenge),
      userId: String(raw.user_id),
      userEmail: String(raw.user_email),
      userName: String(raw.user_name),
      expiresAt,
      consumedAt: nowMs
    }
  }

  createSessionWithRefreshToken(input: {
    sessionId: string
    userId: string
    email: string
    name: string
    refreshTokenHash: string
    createdAt: number
    refreshExpiresAt: number
  }): void {
    this.inTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO sessions (id, user_id, email, name, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, NULL)`
        )
        .run(input.sessionId, input.userId, input.email, input.name, input.createdAt)
      this.db
        .prepare(
          `INSERT INTO refresh_tokens (token_hash, session_id, created_at, expires_at, rotated_at, revoked_at)
           VALUES (?, ?, ?, ?, NULL, NULL)`
        )
        .run(input.refreshTokenHash, input.sessionId, input.createdAt, input.refreshExpiresAt)
    })
  }

  getActiveSession(sessionId: string): SessionRow | null {
    const raw = this.db
      .prepare(
        `SELECT id, user_id, email, name, created_at, revoked_at
         FROM sessions WHERE id = ? AND revoked_at IS NULL`
      )
      .get(sessionId)
    if (!raw) return null
    return {
      id: String(raw.id),
      userId: String(raw.user_id),
      email: String(raw.email),
      name: String(raw.name),
      createdAt: Number(raw.created_at),
      revokedAt: null
    }
  }

  findRefreshToken(tokenHash: string): RefreshTokenWithSession | null {
    const raw = this.db
      .prepare(
        `SELECT
           rt.token_hash, rt.session_id, rt.expires_at, rt.rotated_at, rt.revoked_at,
           s.id AS s_id, s.user_id AS s_user_id, s.email AS s_email, s.name AS s_name,
           s.created_at AS s_created_at, s.revoked_at AS s_revoked_at
         FROM refresh_tokens rt
         INNER JOIN sessions s ON s.id = rt.session_id
         WHERE rt.token_hash = ?`
      )
      .get(tokenHash)
    if (!raw) return null
    return {
      tokenHash: String(raw.token_hash),
      sessionId: String(raw.session_id),
      expiresAt: Number(raw.expires_at),
      rotatedAt: raw.rotated_at === null ? null : Number(raw.rotated_at),
      revokedAt: raw.revoked_at === null ? null : Number(raw.revoked_at),
      session: {
        id: String(raw.s_id),
        userId: String(raw.s_user_id),
        email: String(raw.s_email),
        name: String(raw.s_name),
        createdAt: Number(raw.s_created_at),
        revokedAt: raw.s_revoked_at === null ? null : Number(raw.s_revoked_at)
      }
    }
  }

  rotateRefreshToken(input: {
    oldTokenHash: string
    newTokenHash: string
    sessionId: string
    nowMs: number
    newExpiresAt: number
  }): boolean {
    return this.inTransaction(() => {
      const updated = this.db
        .prepare(
          `UPDATE refresh_tokens
           SET rotated_at = ?
           WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL`
        )
        .run(input.nowMs, input.oldTokenHash)
      if (Number(updated.changes) !== 1) return false

      this.db
        .prepare(
          `INSERT INTO refresh_tokens (token_hash, session_id, created_at, expires_at, rotated_at, revoked_at)
           VALUES (?, ?, ?, ?, NULL, NULL)`
        )
        .run(input.newTokenHash, input.sessionId, input.nowMs, input.newExpiresAt)
      return true
    })
  }

  revokeSessionFamily(sessionId: string, nowMs: number): void {
    this.inTransaction(() => {
      this.db
        .prepare('UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
        .run(nowMs, sessionId)
      this.db
        .prepare(
          'UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE session_id = ?'
        )
        .run(nowMs, sessionId)
    })
  }

  recordUsage(event: UsageEventInput): void {
    this.db
      .prepare(
        `INSERT INTO usage_events
         (user_id, route, provider, model, status_code, latency_ms, request_bytes, estimated_units, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.userId,
        event.route,
        event.provider,
        event.model,
        event.statusCode,
        event.latencyMs,
        event.requestBytes,
        event.estimatedUnits,
        event.createdAt
      )
  }

  getUserDailySttMinutes(userId: string, dayStartMs: number): number {
    const raw = this.db
      .prepare(
        `SELECT COALESCE(SUM(estimated_units), 0) AS total
         FROM usage_events
         WHERE user_id = ? AND route = '/v1/audio/transcriptions' AND created_at >= ?`
      )
      .get(userId, dayStartMs)
    return Number(raw?.total ?? 0)
  }

  getUserDailyChatRequests(userId: string, dayStartMs: number): number {
    const raw = this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM usage_events
         WHERE user_id = ? AND route = '/v1/chat/completions' AND created_at >= ?`
      )
      .get(userId, dayStartMs)
    return Number(raw?.total ?? 0)
  }

  getOrgDailyRequestCount(dayStartMs: number): number {
    const raw = this.db
      .prepare('SELECT COUNT(*) AS total FROM usage_events WHERE created_at >= ?')
      .get(dayStartMs)
    return Number(raw?.total ?? 0)
  }

  getUserRecentRequestCount(userId: string, windowStartMs: number): number {
    const raw = this.db
      .prepare('SELECT COUNT(*) AS total FROM usage_events WHERE user_id = ? AND created_at >= ?')
      .get(userId, windowStartMs)
    return Number(raw?.total ?? 0)
  }

  pruneExpired(nowMs: number): void {
    this.db.prepare('DELETE FROM auth_requests WHERE expires_at <= ?').run(nowMs)
    this.db.prepare('DELETE FROM auth_codes WHERE expires_at <= ?').run(nowMs - 60_000)
  }

  close(): void {
    this.db.close()
  }

  private inTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
}
