import { isProviderId } from '../domains/providers/ids'
import type { ProviderId } from '../shared/ipc-contract'

const MAX_SPEAKER_ENTRIES = 200
const MAX_SPEAKER_KEY_LENGTH = 100
const MAX_SPEAKER_NAME_LENGTH = 200
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function requireRecordingId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Unknown recording.')
  }
  return value
}

export function parseSpeakerNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid speaker names.')
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Invalid speaker names.')
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_SPEAKER_ENTRIES) {
    throw new Error('Too many speaker names.')
  }
  const clean: Record<string, string> = {}
  for (const [key, name] of entries) {
    if (
      key.length === 0 ||
      key.length > MAX_SPEAKER_KEY_LENGTH ||
      FORBIDDEN_KEYS.has(key) ||
      typeof name !== 'string' ||
      name.length > MAX_SPEAKER_NAME_LENGTH
    ) {
      throw new Error('Invalid speaker names.')
    }
    clean[key] = name
  }
  return clean
}

export function requireProviderId(value: unknown): ProviderId {
  if (typeof value !== 'string' || !isProviderId(value)) {
    throw new Error('Unknown provider.')
  }
  return value
}
