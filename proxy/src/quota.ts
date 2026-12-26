import type { ProxyConfig } from './config.js'
import type { ProxyStore, UsageEventInput } from './store.js'

export interface OperationalLogRecord {
  ts: string
  level: 'info' | 'warn' | 'error'
  event: string
  userId?: string
  route?: string
  provider?: string
  model?: string
  statusCode?: number
  latencyMs?: number
  requestBytes?: number
  estimatedUnits?: number
  reason?: string
}

export type LoggerFn = (record: OperationalLogRecord) => void

export function defaultLogger(record: OperationalLogRecord): void {
  // Strictly allowlisted metadata fields only — never log bodies, audio, transcripts, or secrets.
  const clean: OperationalLogRecord = {
    ts: record.ts,
    level: record.level,
    event: record.event
  }
  if (record.userId !== undefined) clean.userId = record.userId
  if (record.route !== undefined) clean.route = record.route
  if (record.provider !== undefined) clean.provider = record.provider
  if (record.model !== undefined) clean.model = record.model
  if (record.statusCode !== undefined) clean.statusCode = record.statusCode
  if (record.latencyMs !== undefined) clean.latencyMs = record.latencyMs
  if (record.requestBytes !== undefined) clean.requestBytes = record.requestBytes
  if (record.estimatedUnits !== undefined) clean.estimatedUnits = record.estimatedUnits
  if (record.reason !== undefined) clean.reason = record.reason
  process.stdout.write(`${JSON.stringify(clean)}\n`)
}

export type QuotaRoute = '/v1/audio/transcriptions' | '/v1/chat/completions'

export interface QuotaReservation {
  adjustSttMinutes: (newEstimate: number, nowMs: number) => QuotaCheckResult
  commit: (event: UsageEventInput) => void
  release: () => void
}

export type QuotaReserveOutcome =
  | { allowed: true; reservation: QuotaReservation }
  | { allowed: false; retryAfterSec: number; reason: string }

export interface QuotaCheckResult {
  allowed: boolean
  retryAfterSec?: number
  reason?: string
}

interface PendingUserUsage {
  inFlight: number
  chat: number
  sttMinutes: number
}

export const DEFAULT_MAX_IN_FLIGHT_PER_USER = 3

export function utcDayStartMs(nowMs: number): number {
  const date = new Date(nowMs)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

export function secondsUntilNextUtcDay(nowMs: number): number {
  const nextDay = utcDayStartMs(nowMs) + 86_400_000
  return Math.max(1, Math.ceil((nextDay - nowMs) / 1000))
}

/**
 * Conservative audio duration estimate in minutes from uploaded bytes.
 * MeetRec uploads 48 kbps MP3 (~360 KB/min); capped to maxChunkSeconds/60.
 */
export function estimateSttMinutesFromBytes(bytes: number, maxChunkSeconds = 1200): number {
  const maxMinutes = Math.max(1, maxChunkSeconds / 60)
  const rawMinutes = bytes / (6000 * 60)
  const clamped = Math.max(0.1, Math.min(maxMinutes, rawMinutes))
  return Math.round(clamped * 100) / 100
}

/**
 * Synchronous atomic pre-flight quota & concurrency reservation coordinator.
 * Must be called BEFORE the first `await` so concurrent bursts cannot bypass limits.
 */
export class QuotaCoordinator {
  private readonly store: ProxyStore
  private readonly config: ProxyConfig
  private readonly maxInFlightPerUser: number
  private readonly pendingByUser = new Map<string, PendingUserUsage>()
  private pendingOrgTotal = 0

  constructor(
    store: ProxyStore,
    config: ProxyConfig,
    maxInFlightPerUser = DEFAULT_MAX_IN_FLIGHT_PER_USER
  ) {
    this.store = store
    this.config = config
    this.maxInFlightPerUser = maxInFlightPerUser
  }

  tryReserve(input: {
    route: QuotaRoute
    userId: string
    estimatedSttMinutes?: number
    nowMs: number
  }): QuotaReserveOutcome {
    const { route, userId, nowMs } = input
    const pending = this.pendingByUser.get(userId) ?? { inFlight: 0, chat: 0, sttMinutes: 0 }

    if (pending.inFlight >= this.maxInFlightPerUser) {
      return {
        allowed: false,
        retryAfterSec: 5,
        reason: 'Too many concurrent in-flight requests for this user.'
      }
    }

    const recent = this.store.getUserRecentRequestCount(userId, nowMs - 60_000)
    if (recent + pending.inFlight >= this.config.quotas.userRateLimitPerMin) {
      return {
        allowed: false,
        retryAfterSec: 60,
        reason: 'Per-minute request rate limit exceeded.'
      }
    }

    const dayStart = utcDayStartMs(nowMs)
    const orgCount = this.store.getOrgDailyRequestCount(dayStart)
    if (orgCount + this.pendingOrgTotal >= this.config.quotas.orgDailyRequestLimit) {
      return {
        allowed: false,
        retryAfterSec: secondsUntilNextUtcDay(nowMs),
        reason: 'Organization daily request limit exceeded.'
      }
    }

    let reservedSttMinutes = 0
    if (route === '/v1/chat/completions') {
      const usedChats = this.store.getUserDailyChatRequests(userId, dayStart)
      if (usedChats + pending.chat >= this.config.quotas.userDailyChatRequests) {
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextUtcDay(nowMs),
          reason: 'Daily chat request quota exceeded for this user.'
        }
      }
    } else {
      reservedSttMinutes = Math.max(0.1, input.estimatedSttMinutes ?? 0.1)
      const usedMinutes = this.store.getUserDailySttMinutes(userId, dayStart)
      if (
        usedMinutes + pending.sttMinutes + reservedSttMinutes >
        this.config.quotas.userDailySttMinutes
      ) {
        return {
          allowed: false,
          retryAfterSec: secondsUntilNextUtcDay(nowMs),
          reason: 'Daily speech-to-text quota exceeded for this user.'
        }
      }
    }

    const nextPending: PendingUserUsage = {
      inFlight: pending.inFlight + 1,
      chat: pending.chat + (route === '/v1/chat/completions' ? 1 : 0),
      sttMinutes: pending.sttMinutes + reservedSttMinutes
    }
    this.pendingByUser.set(userId, nextPending)
    this.pendingOrgTotal += 1

    let settled = false

    const release = (): void => {
      if (settled) return
      settled = true
      this.pendingOrgTotal = Math.max(0, this.pendingOrgTotal - 1)
      const cur = this.pendingByUser.get(userId)
      if (!cur) return
      cur.inFlight = Math.max(0, cur.inFlight - 1)
      if (route === '/v1/chat/completions') {
        cur.chat = Math.max(0, cur.chat - 1)
      } else {
        cur.sttMinutes = Math.max(
          0,
          Math.round((cur.sttMinutes - reservedSttMinutes) * 1000) / 1000
        )
      }
      if (cur.inFlight === 0 && cur.chat === 0 && cur.sttMinutes <= 0) {
        this.pendingByUser.delete(userId)
      }
    }

    const adjustSttMinutes = (newEstimate: number, adjustNowMs: number): QuotaCheckResult => {
      if (settled || route !== '/v1/audio/transcriptions') return { allowed: true }
      const target = Math.max(0.1, newEstimate)
      const delta = target - reservedSttMinutes
      if (delta > 0) {
        const cur = this.pendingByUser.get(userId)
        const usedMinutes = this.store.getUserDailySttMinutes(userId, utcDayStartMs(adjustNowMs))
        const currentPendingStt = cur?.sttMinutes ?? reservedSttMinutes
        if (usedMinutes + currentPendingStt + delta > this.config.quotas.userDailySttMinutes) {
          return {
            allowed: false,
            retryAfterSec: secondsUntilNextUtcDay(adjustNowMs),
            reason: 'Daily speech-to-text quota exceeded for this user.'
          }
        }
        if (cur) cur.sttMinutes += delta
        reservedSttMinutes = target
      } else if (delta < 0) {
        const cur = this.pendingByUser.get(userId)
        if (cur) cur.sttMinutes = Math.max(0, cur.sttMinutes + delta)
        reservedSttMinutes = target
      }
      return { allowed: true }
    }

    const commit = (event: UsageEventInput): void => {
      if (settled) return
      try {
        this.store.recordUsage(event)
      } finally {
        release()
      }
    }

    return {
      allowed: true,
      reservation: { adjustSttMinutes, commit, release }
    }
  }
}
