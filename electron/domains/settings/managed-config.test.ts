import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadManagedConfig, managedConfigPath, parseManagedConfig } from './managed-config'
import { SecretStore, type SafeStorageLike } from './secret-store'
import { SettingsService } from './settings-service'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const plainStorage: SafeStorageLike = {
  isEncryptionAvailable: () => false,
  encryptString: (plain: string) => Buffer.from(plain),
  decryptString: (encrypted: Buffer) => encrypted.toString('utf8')
}

describe('managed.json IT pre-configuration', () => {
  it('resolves platform default paths and MEETREC_MANAGED_CONFIG_PATH override', () => {
    expect(managedConfigPath({ platform: 'linux', env: {} })).toBe('/etc/meetrec/managed.json')
    expect(managedConfigPath({ platform: 'win32', env: { PROGRAMDATA: 'D:\\ProgramData' } })).toBe(
      join('D:\\ProgramData', 'meetrec', 'managed.json')
    )
    expect(
      managedConfigPath({
        platform: 'linux',
        env: { MEETREC_MANAGED_CONFIG_PATH: '/custom/managed.json' }
      })
    ).toBe('/custom/managed.json')
  })

  it('validates proxyUrl and rejects unsafe managed.json URLs (including packaged dev-env override)', () => {
    const warnings: string[] = []
    expect(
      parseManagedConfig(
        JSON.stringify({
          proxyUrl: 'https://proxy.animalaid.org/',
          orgName: 'Animal Aid Unlimited',
          lockProvider: true
        }),
        { isPackaged: true, warn: (m) => warnings.push(m) }
      )
    ).toEqual({
      proxyUrl: 'https://proxy.animalaid.org',
      orgName: 'Animal Aid Unlimited',
      lockProvider: true
    })
    expect(warnings).toEqual([])

    for (const unsafeUrl of [
      'http://proxy.animalaid.org',
      'https://169.254.169.254',
      'http://127.0.0.1:8787'
    ]) {
      expect(
        parseManagedConfig(JSON.stringify({ proxyUrl: unsafeUrl }), {
          isPackaged: true,
          env: { MEETREC_ALLOW_INSECURE_LOCAL_PROXY: '1' },
          warn: (m) => warnings.push(m)
        }),
        unsafeUrl
      ).toBeNull()
    }
    expect(warnings.length).toBe(3)
  })

  it('exposes managed status in SettingsStatus and enforces lockProvider in SettingsService', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-managed-'))
    dirs.push(dir)
    const managedPath = join(dir, 'managed.json')
    writeFileSync(
      managedPath,
      JSON.stringify({
        proxyUrl: 'https://proxy.animalaid.org',
        orgName: 'Animal Aid Unlimited',
        lockProvider: true
      }),
      'utf8'
    )

    const env = { MEETREC_MANAGED_CONFIG_PATH: managedPath }
    const loaded = await loadManagedConfig({ env, isPackaged: true })
    expect(loaded).toEqual({
      proxyUrl: 'https://proxy.animalaid.org',
      orgName: 'Animal Aid Unlimited',
      lockProvider: true
    })

    const service = new SettingsService({
      secrets: new SecretStore({
        userDataDir: () => dir,
        safeStorage: plainStorage,
        warn: () => undefined
      }),
      userDataDir: () => dir,
      env,
      isPackaged: true
    })

    const status = await service.status()
    expect(status.proxy.managed).toEqual({
      proxyUrl: 'https://proxy.animalaid.org',
      orgName: 'Animal Aid Unlimited',
      lockProvider: true
    })
    expect(status.proxy.orgName).toBe('Animal Aid Unlimited')
    expect(status.proxy.baseUrl).toBe('https://proxy.animalaid.org')
    expect(status.voiceProviderId).toBe('org-proxy')
    expect(status.aiProviderId).toBe('org-proxy')
    expect(status.cards.find((c) => c.id === 'org-proxy')?.label).toBe('Animal Aid Unlimited')
    expect(status.cards.find((c) => c.id === 'org-proxy')?.statusLabel).toBe(
      'Managed by Animal Aid Unlimited. Sign in to continue.'
    )

    await expect(service.setVoiceDefault('openai')).rejects.toThrow(
      /requires using the organization proxy/
    )
    await expect(service.setAiDefault('xai-key')).rejects.toThrow(
      /requires using the organization proxy/
    )
    await expect(service.connectProxy('https://other.example.org')).rejects.toThrow(
      /manages the proxy URL/
    )
  })
})
