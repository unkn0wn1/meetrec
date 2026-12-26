import { pollDeviceCode, requestDeviceCode, type DeviceCodeStart } from '../providers/xai-oauth'
import type { SecretStore } from './secret-store'

export interface PublicOAuthPending {
  userCode: string
  verificationUrl: string
  intervalSec: number
  expiresAt: number
}

interface PendingFlow extends PublicOAuthPending {
  deviceCode: string
}

export class OAuthSession {
  private pending: PendingFlow | null = null

  start(flow: DeviceCodeStart): PublicOAuthPending {
    this.pending = {
      deviceCode: flow.deviceCode,
      userCode: flow.userCode,
      verificationUrl: flow.verificationUrl,
      intervalSec: flow.intervalSec,
      expiresAt: flow.expiresAt
    }
    return this.publicView()!
  }

  current(now = Date.now()): PublicOAuthPending | null {
    if (!this.pending) return null
    if (now >= this.pending.expiresAt) {
      this.pending = null
      return null
    }
    return this.publicView()
  }

  deviceCode(): string | null {
    return this.pending?.deviceCode ?? null
  }

  intervalSec(): number {
    return this.pending?.intervalSec ?? 5
  }

  slowDown(): void {
    if (!this.pending) return
    this.pending.intervalSec += 5
  }

  clear(): void {
    this.pending = null
  }

  async beginDeviceFlow(input: {
    fetchImpl?: typeof fetch
    now: number
    openExternal?: (url: string) => Promise<void>
  }): Promise<void> {
    const flow = await requestDeviceCode({ fetchImpl: input.fetchImpl, now: input.now })
    const pending = this.start(flow)
    if (input.openExternal) {
      await input.openExternal(pending.verificationUrl).catch(() => undefined)
    }
  }

  async pollDeviceFlow(input: {
    secrets: SecretStore
    fetchImpl?: typeof fetch
    now: number
  }): Promise<
    | { kind: 'pending' }
    | { kind: 'signed-in' }
    | { kind: 'error'; message: string; clearCard: boolean }
  > {
    const deviceCode = this.deviceCode()
    if (!deviceCode) {
      return { kind: 'error', message: 'Start xAI sign-in again.', clearCard: false }
    }
    const result = await pollDeviceCode({
      deviceCode,
      intervalSec: this.intervalSec(),
      fetchImpl: input.fetchImpl,
      now: input.now
    })
    if (result.kind === 'pending') return { kind: 'pending' }
    if (result.kind === 'slow_down') {
      this.slowDown()
      return { kind: 'pending' }
    }
    if (result.kind === 'tokens') {
      await input.secrets.writeXaiOAuth(result.tokens)
      this.clear()
      return { kind: 'signed-in' }
    }
    this.clear()
    return { kind: 'error', message: result.message, clearCard: true }
  }

  private publicView(): PublicOAuthPending | null {
    if (!this.pending) return null
    return {
      userCode: this.pending.userCode,
      verificationUrl: this.pending.verificationUrl,
      intervalSec: this.pending.intervalSec,
      expiresAt: this.pending.expiresAt
    }
  }
}
