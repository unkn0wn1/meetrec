import type { IncomingMessage } from 'node:http'

const MAX_TRACKED_IPS = 10_000
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export interface IpRateLimitResult {
  allowed: boolean
  retryAfterSec?: number
}

/**
 * In-memory per-IP sliding-window rate limiter with bounded cardinality.
 */
export class IpRateLimiter {
  private readonly maxRequests: number
  private readonly windowMs: number
  private readonly hits = new Map<string, number[]>()

  constructor(maxRequests = 20, windowMs = 60_000) {
    this.maxRequests = maxRequests
    this.windowMs = windowMs
  }

  consume(ip: string, nowMs: number): IpRateLimitResult {
    const cutoff = nowMs - this.windowMs
    const existing = this.hits.get(ip)
    const recent = existing ? existing.filter((ts) => ts > cutoff) : []

    if (recent.length >= this.maxRequests) {
      this.hits.set(ip, recent)
      const oldest = recent[0] ?? nowMs
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000))
      return { allowed: false, retryAfterSec }
    }

    recent.push(nowMs)
    this.hits.set(ip, recent)

    if (this.hits.size > MAX_TRACKED_IPS) {
      this.prune(cutoff)
    }

    return { allowed: true }
  }

  private prune(cutoff: number): void {
    for (const [key, timestamps] of this.hits.entries()) {
      const kept = timestamps.filter((ts) => ts > cutoff)
      if (kept.length === 0) {
        this.hits.delete(key)
      } else {
        this.hits.set(key, kept)
      }
    }
    while (this.hits.size > MAX_TRACKED_IPS) {
      const oldestKey = this.hits.keys().next().value
      if (oldestKey === undefined) break
      this.hits.delete(oldestKey)
    }
  }
}

/**
 * Extracts client IP safely: trusts the rightmost X-Forwarded-For hop ONLY when
 * the direct TCP peer is loopback (behind local nginx/Caddy reverse proxy).
 */
export function extractClientIp(req: IncomingMessage): string {
  const remoteAddr = req.socket?.remoteAddress?.trim() || 'unknown'
  if (LOOPBACK_ADDRS.has(remoteAddr)) {
    const xff = req.headers['x-forwarded-for']
    const raw = Array.isArray(xff) ? xff.join(',') : xff
    if (typeof raw === 'string' && raw.trim()) {
      const hops = raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
      const rightmost = hops[hops.length - 1]
      if (rightmost) return rightmost
    }
  }
  return remoteAddr
}
