import type { ProxyConfig } from './config.js'
import type { ProxyStore } from './store.js'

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

export interface QuotaCheckResult {
  allowed: boolean
  retryAfterSec?: number
  reason?: string
}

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

export function checkSttQuota(
  store: ProxyStore,
  config: ProxyConfig,
  userId: string,
  estimatedMinutes: number,
  nowMs: number
): QuotaCheckResult {
  const rateCheck = checkCommonLimits(store, config, userId, nowMs)
  if (!rateCheck.allowed) return rateCheck

  const dayStart = utcDayStartMs(nowMs)
  const usedMinutes = store.getUserDailySttMinutes(userId, dayStart)
  if (usedMinutes + estimatedMinutes > config.quotas.userDailySttMinutes) {
    return {
      allowed: false,
      retryAfterSec: secondsUntilNextUtcDay(nowMs),
      reason: 'Daily speech-to-text quota exceeded for this user.'
    }
  }
  return { allowed: true }
}

export function checkChatQuota(
  store: ProxyStore,
  config: ProxyConfig,
  userId: string,
  nowMs: number
): QuotaCheckResult {
  const rateCheck = checkCommonLimits(store, config, userId, nowMs)
  if (!rateCheck.allowed) return rateCheck

  const dayStart = utcDayStartMs(nowMs)
  const usedChats = store.getUserDailyChatRequests(userId, dayStart)
  if (usedChats >= config.quotas.userDailyChatRequests) {
    return {
      allowed: false,
      retryAfterSec: secondsUntilNextUtcDay(nowMs),
      reason: 'Daily chat request quota exceeded for this user.'
    }
  }
  return { allowed: true }
}

function checkCommonLimits(
  store: ProxyStore,
  config: ProxyConfig,
  userId: string,
  nowMs: number
): QuotaCheckResult {
  const recent = store.getUserRecentRequestCount(userId, nowMs - 60_000)
  if (recent >= config.quotas.userRateLimitPerMin) {
    return {
      allowed: false,
      retryAfterSec: 60,
      reason: 'Per-minute request rate limit exceeded.'
    }
  }

  const dayStart = utcDayStartMs(nowMs)
  const orgCount = store.getOrgDailyRequestCount(dayStart)
  if (orgCount >= config.quotas.orgDailyRequestLimit) {
    return {
      allowed: false,
      retryAfterSec: secondsUntilNextUtcDay(nowMs),
      reason: 'Organization daily request limit exceeded.'
    }
  }

  return { allowed: true }
}
