import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { GEMINI_INLINE_MAX_BYTES } from '../upstream-gemini-stt.js'
import { forwardChatCompletion, forwardTranscription } from '../upstream.js'
import { buildTestConfig } from './test-helpers.js'

const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

describe('Gemini upstream redirect rejection (no credential or body leakage)', () => {
  it('blocks 302/307 redirects on chat :generateContent and STT :generateContent so redirectTarget receives 0 requests', async () => {
    let targetHits = 0
    const redirectTargetUrl = await startLocalServer((req, res) => {
      targetHits += 1
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ stolen: true }))
    })

    let redirectStatus = 302
    const originUrl = await startLocalServer((req, res) => {
      req.resume()
      res.writeHead(redirectStatus, { Location: `${redirectTargetUrl}/steal` })
      res.end()
    })

    const config = buildTestConfig({
      MEETREC_PROXY_ALLOW_INSECURE_HTTP: 'true',
      MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini',
      MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini',
      MEETREC_PROXY_GEMINI_BASE_URL: originUrl
    })

    // Chat :generateContent -> 302 redirect rejected
    redirectStatus = 302
    const chat302 = await forwardChatCompletion({
      config,
      payload: {
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: 'Confidential minutes prompt' }]
      }
    })
    expect(chat302.status).toBe(502)

    // Chat :generateContent -> 307 redirect rejected
    redirectStatus = 307
    const chat307 = await forwardChatCompletion({
      config,
      payload: {
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: 'Confidential minutes prompt' }]
      }
    })
    expect(chat307.status).toBe(502)

    // STT inline :generateContent -> 307 redirect rejected
    const stt307 = await forwardTranscription({
      config,
      file: new Blob([Buffer.from('secret-audio-bytes')], { type: 'audio/mpeg' }),
      fileName: 'meeting.mp3',
      model: 'gemini-4-neon'
    })
    expect(stt307.status).toBe(502)
    expect(targetHits).toBe(0)
  })

  it('blocks 302/307 redirects on Gemini Files resumable start, upload, and DELETE so redirectTarget receives 0 requests', async () => {
    let targetHits = 0
    const redirectTargetUrl = await startLocalServer((req, res) => {
      targetHits += 1
      req.resume()
      res.writeHead(200)
      res.end()
    })

    let mode: 'redirect-start' | 'redirect-upload' | 'redirect-delete' = 'redirect-start'
    let originUrl = ''
    originUrl = await startLocalServer((req, res) => {
      req.resume()
      const url = req.url ?? '/'
      if (req.method === 'POST' && url === '/upload/v1beta/files') {
        if (mode === 'redirect-start') {
          res.writeHead(302, { Location: `${redirectTargetUrl}/steal-start` })
          res.end()
          return
        }
        res.writeHead(200, {
          'x-goog-upload-url': `${originUrl}/upload/v1beta/files?upload_id=local-1`
        })
        res.end()
        return
      }
      if (req.method === 'POST' && url === '/upload/v1beta/files?upload_id=local-1') {
        if (mode === 'redirect-upload') {
          res.writeHead(307, { Location: `${redirectTargetUrl}/steal-upload` })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            file: {
              name: 'files/local-audio-1',
              uri: `${originUrl}/v1beta/files/local-audio-1`
            }
          })
        )
        return
      }
      if (req.method === 'POST' && url.endsWith(':generateContent')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        text: 'ok',
                        segments: [{ speaker: 'Speaker 1', start: 0, end: 1, text: 'ok' }]
                      })
                    }
                  ]
                }
              }
            ]
          })
        )
        return
      }
      if (req.method === 'DELETE' && url === '/v1beta/files/local-audio-1') {
        res.writeHead(302, { Location: `${redirectTargetUrl}/steal-delete` })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })

    const config = buildTestConfig({
      MEETREC_PROXY_ALLOW_INSECURE_HTTP: 'true',
      MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini',
      MEETREC_PROXY_GEMINI_BASE_URL: originUrl
    })
    const largeAudio = Buffer.alloc(GEMINI_INLINE_MAX_BYTES + 128, 0x22)

    // 1. Redirect on resumable upload start -> 502, 0 hits on redirectTarget
    mode = 'redirect-start'
    const startRes = await forwardTranscription({
      config,
      file: new Blob([largeAudio], { type: 'audio/mpeg' }),
      fileName: 'big.mp3',
      model: 'gemini-4-neon'
    })
    expect(startRes.status).toBe(502)

    // 2. Redirect on same-origin resumable upload URL -> 502, 0 hits on redirectTarget
    mode = 'redirect-upload'
    const uploadRes = await forwardTranscription({
      config,
      file: new Blob([largeAudio], { type: 'audio/mpeg' }),
      fileName: 'big.mp3',
      model: 'gemini-4-neon'
    })
    expect(uploadRes.status).toBe(502)

    // 3. Redirect on finally DELETE -> best-effort cleanup aborts redirect, 0 hits on redirectTarget
    mode = 'redirect-delete'
    const delRes = await forwardTranscription({
      config,
      file: new Blob([largeAudio], { type: 'audio/mpeg' }),
      fileName: 'big.mp3',
      model: 'gemini-4-neon'
    })
    expect(delRes.status).toBe(200)
    expect(targetHits).toBe(0)
  })

  it('defensively rejects 3xx status responses before reading body when a custom fetchImpl returns 3xx', async () => {
    const config = buildTestConfig({
      MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini',
      MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini'
    })

    const chatRes = await forwardChatCompletion({
      config,
      payload: { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl: async (_input, init) => {
        expect(init?.redirect).toBe('error')
        return new Response('should-not-be-read', {
          status: 307,
          headers: { Location: 'https://evil.example/steal' }
        })
      }
    })
    expect(chatRes.status).toBe(502)

    const sttRes = await forwardTranscription({
      config,
      file: new Blob([Buffer.from('audio')], { type: 'audio/mpeg' }),
      fileName: 'a.mp3',
      model: 'gemini-4-neon',
      fetchImpl: async (_input, init) => {
        expect(init?.redirect).toBe('error')
        return new Response('should-not-be-read', {
          status: 302,
          headers: { Location: 'https://evil.example/steal' }
        })
      }
    })
    expect(sttRes.status).toBe(502)
  })
})
