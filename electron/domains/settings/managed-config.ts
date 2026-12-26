import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ManagedProxyInfo } from '../../shared/proxy-contract'
import { validateProxyUrl } from '../providers/proxy-url'

export interface ManagedConfigOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  isPackaged?: boolean
  warn?: (message: string) => void
}

export function managedConfigPath(options?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): string {
  const env = options?.env ?? process.env
  const override = env.MEETREC_MANAGED_CONFIG_PATH?.trim()
  if (override) return override
  const platform = options?.platform ?? process.platform
  if (platform === 'win32') {
    const programData = env.PROGRAMDATA?.trim() || 'C:\\ProgramData'
    return join(programData, 'meetrec', 'managed.json')
  }
  if (platform === 'darwin') {
    return '/Library/Application Support/meetrec/managed.json'
  }
  return '/etc/meetrec/managed.json'
}

export function parseManagedConfig(
  raw: string,
  options?: Pick<ManagedConfigOptions, 'isPackaged' | 'env' | 'warn'>
): ManagedProxyInfo | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    options?.warn?.('Ignoring invalid managed.json (malformed JSON).')
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    options?.warn?.('Ignoring invalid managed.json (expected a JSON object).')
    return null
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.proxyUrl !== 'string' || !record.proxyUrl.trim()) {
    options?.warn?.('Ignoring managed.json without a valid proxyUrl.')
    return null
  }
  let proxyUrl: string
  try {
    proxyUrl = validateProxyUrl(record.proxyUrl, {
      isPackaged: options?.isPackaged,
      env: options?.env
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid URL'
    options?.warn?.(`Ignoring managed.json with unsafe proxyUrl: ${reason}`)
    return null
  }

  const orgNameRaw = typeof record.orgName === 'string' ? record.orgName.trim() : ''
  const orgName = orgNameRaw && orgNameRaw.length <= 200 ? orgNameRaw : null
  const lockProvider = record.lockProvider === true

  return {
    proxyUrl,
    orgName,
    lockProvider
  }
}

export async function loadManagedConfig(
  options?: ManagedConfigOptions
): Promise<ManagedProxyInfo | null> {
  const path = managedConfigPath(options)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return null
  }
  return parseManagedConfig(raw, {
    isPackaged: options?.isPackaged,
    env: options?.env,
    warn: options?.warn
  })
}
