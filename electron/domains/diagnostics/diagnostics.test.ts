import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultAppSettings } from '../settings/settings-file'
import { buildDiagnosticsBundle, defaultDiagnosticsFileName } from './bundle'
import { createDiagnosticsLogger } from './logger'
import { redactLogText } from './redact'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meetrec-diag-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('diagnostics redaction', () => {
  it('scrubs Authorization headers, Bearer tokens, JWTs, API keys, and OAuth query strings', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abcdef1234567890',
      'key=sk-proj-abc1234567890xyz and xai-secretkey9876543210',
      'https://127.0.0.1:4321/callback?code=authcode999&state=csrfstate888',
      '{"access_token":"tok_abc","refresh_token":"ref_xyz","client_secret":"shh"}'
    ].join('\n')

    const redacted = redactLogText(raw)
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(redacted).not.toContain('sk-proj-abc1234567890xyz')
    expect(redacted).not.toContain('xai-secretkey9876543210')
    expect(redacted).not.toContain('authcode999')
    expect(redacted).not.toContain('csrfstate888')
    expect(redacted).not.toContain('tok_abc')
    expect(redacted).not.toContain('ref_xyz')
    expect(redacted).not.toContain('shh')
    expect(redacted).toContain('[REDACTED]')
  })
})

describe('diagnostics rolling file logger', () => {
  it('writes redacted logs with 0o600 permissions and rotates across 3 files', async () => {
    const dir = makeTempDir()
    const logger = createDiagnosticsLogger({
      logsDir: () => dir,
      maxFileBytes: 1024,
      maxFiles: 3,
      now: () => new Date('2026-12-26T14:00:00.000Z')
    })

    logger.warn('proxy', 'Failed with Bearer super_secret_token_value', {
      transcript: 'Confidential meeting transcript words',
      summary: 'Confidential summary text',
      audio: Buffer.from([1, 2, 3]),
      statusCode: 502
    })

    const initial = readFileSync(logger.logPath(), 'utf8')
    expect(initial).toContain('[WARN] [proxy]')
    expect(initial).toContain('statusCode=502')
    expect(initial).not.toContain('super_secret_token_value')
    expect(initial).not.toContain('Confidential meeting transcript words')
    expect(initial).not.toContain('Confidential summary text')

    if (process.platform !== 'win32') {
      const mode = statSync(logger.logPath()).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Write enough entries to trigger rotation across main.log, main.log.1, main.log.2
    for (let i = 0; i < 40; i += 1) {
      logger.info('capture', `Operational capture heartbeat event number ${i} ${'x'.repeat(60)}`)
    }

    expect(existsSync(join(dir, 'main.log'))).toBe(true)
    expect(existsSync(join(dir, 'main.log.1'))).toBe(true)
    expect(existsSync(join(dir, 'main.log.2'))).toBe(true)
    expect(existsSync(join(dir, 'main.log.3'))).toBe(false)

    const tail = await logger.readTail(2048)
    expect(tail).toContain('Operational capture heartbeat event number 39')
    expect(tail).not.toContain('super_secret_token_value')
  })
})

describe('diagnostics bundle audit', () => {
  it('contains version/OS/redacted settings/log tail and zero secrets or transcripts', () => {
    const settings = defaultAppSettings()
    const capabilities = { diarize: true, maxUploadBytes: 10_485_760, maxChunkSeconds: 600 }
    settings.proxy = {
      baseUrl: 'https://ai.charity.org',
      orgName: 'Charity Org',
      logoUrl: null,
      capabilities,
      discovery: {
        version: 1,
        orgName: 'Charity Org',
        logoUrl: null,
        authMethod: 'pkce',
        authorizationEndpoint: 'https://ai.charity.org/oauth/authorize',
        tokenEndpoint: 'https://ai.charity.org/oauth/token',
        revokeEndpoint: 'https://ai.charity.org/oauth/revoke',
        apiBaseUrl: 'https://ai.charity.org',
        models: { voice: ['gpt-4o-transcribe-diarize'], ai: ['gpt-4.1-mini'] },
        capabilities
      }
    }
    const bundle = buildDiagnosticsBundle({
      appVersion: '0.2.0',
      electronVersion: '35.7.5',
      nodeVersion: '22.0.0',
      isPackaged: true,
      platform: 'win32',
      arch: 'x64',
      osRelease: '10.0.22631',
      captureSupport: { platform: 'win32', supported: true, message: null },
      settings,
      logTail:
        '2026-12-26T14:00:00.000Z [WARN] [proxy] Auth failed Authorization: Bearer secret123456789\n',
      generatedAt: '2026-12-26T14:05:00.000Z'
    })

    expect(defaultDiagnosticsFileName(new Date('2026-12-26T14:05:00.000Z'))).toBe(
      'meetrec-diagnostics-2026-12-26.txt'
    )
    expect(bundle).toContain('App Version: 0.2.0')
    expect(bundle).toContain('Platform: win32 (x64)')
    expect(bundle).toContain('Backend: wasapi-sidecar+ffmpeg')
    expect(bundle).toContain('"host": "ai.charity.org"')
    expect(bundle).not.toContain('secret123456789')
    expect(bundle).not.toContain('secrets.bin')
    expect(bundle).not.toContain('refresh_token')
  })
})
