import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProxyServerInstance } from '../server.js'
import {
  TEST_OIDC_SECRET,
  TEST_OPENAI_KEY,
  TEST_SIGNING_SECRET,
  completeOAuthLogin,
  startTestProxy
} from './test-helpers.js'

let active: ProxyServerInstance | null = null
let tempDir: string | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true })
    tempDir = null
  }
})

describe('strict zero-persistence guarantee', () => {
  it('never writes audio, transcripts, prompts, responses, or plaintext secrets to disk, SQLite, or logs', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'meetrec-proxy-zero-persist-'))

    const canaryAudio = 'CANARY_AUDIO_PAYLOAD_DO_NOT_PERSIST_9911'
    const canaryTranscript = 'CANARY_TRANSCRIPT_SECRET_DISCUSSION_8822'
    const canaryPrompt = 'CANARY_CHAT_PROMPT_CONFIDENTIAL_7733'
    const canarySummary = 'CANARY_CHAT_SUMMARY_OUTPUT_6644'

    const started = await startTestProxy({
      configOverrides: { MEETREC_PROXY_DATA_DIR: tempDir },
      upstreamHandler: async (url) => {
        if (url.endsWith('/v1/audio/transcriptions')) {
          return new Response(
            JSON.stringify({
              text: canaryTranscript,
              duration: 5.0,
              segments: [{ speaker: 'A', start: 0, end: 5, text: canaryTranscript }]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: canarySummary } }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })

    // Run STT request with canary audio
    const form = new FormData()
    form.append('model', 'gpt-4o-transcribe-diarize')
    form.append('file', new Blob([Buffer.from(canaryAudio)], { type: 'audio/mpeg' }), 'secret.mp3')
    const sttRes = await fetch(`${started.baseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.accessToken}` },
      body: form
    })
    expect(sttRes.status).toBe(200)
    expect(await sttRes.text()).toContain(canaryTranscript)

    // Run chat request with canary prompt
    const chatRes = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${login.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'gpt-4.1-mini',
        messages: [{ role: 'user', content: canaryPrompt }]
      })
    })
    expect(chatRes.status).toBe(200)
    expect(await chatRes.text()).toContain(canarySummary)

    // Verify usage metadata was recorded in SQLite (2 events)
    const usageRows = started.instance.store.db.prepare('SELECT * FROM usage_events').all()
    expect(usageRows).toHaveLength(2)

    // Close DB cleanly so WAL flushes and inspect every file on disk in DATA_DIR
    await started.instance.close()
    active = null

    const files = readdirSync(tempDir)
    expect(files.every((f) => f.startsWith('meetrec-proxy.sqlite'))).toBe(true)

    const forbidden = [
      canaryAudio,
      canaryTranscript,
      canaryPrompt,
      canarySummary,
      login.refreshToken,
      login.accessToken,
      TEST_OPENAI_KEY,
      TEST_OIDC_SECRET,
      TEST_SIGNING_SECRET,
      'secret.mp3'
    ]

    for (const file of files) {
      const content = readFileSync(join(tempDir, file)).toString('latin1')
      for (const needle of forbidden) {
        expect(content, `File ${file} must not contain ${needle}`).not.toContain(needle)
      }
    }

    const serializedLogs = JSON.stringify(started.logs)
    for (const needle of forbidden) {
      expect(serializedLogs, `Logs must not contain ${needle}`).not.toContain(needle)
    }
  })
})
