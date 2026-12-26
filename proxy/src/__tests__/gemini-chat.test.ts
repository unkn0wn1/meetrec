import { afterEach, describe, expect, it } from 'vitest'
import type { ProxyServerInstance } from '../server.js'
import { forwardChatCompletion } from '../upstream.js'
import {
  TEST_GEMINI_KEY,
  buildTestConfig,
  completeOAuthLogin,
  startTestProxy
} from './test-helpers.js'

let active: ProxyServerInstance | null = null

afterEach(async () => {
  if (active) {
    await active.close()
    active = null
  }
})

describe('Gemini upstream chat completions (/v1/chat/completions)', () => {
  it('translates OpenAI messages/config, uses x-goog-api-key (no ?key=), filters thought parts, and maps finish_reason & usage', async () => {
    let capturedUrl = ''
    let capturedApiKey = ''
    let capturedBody: Record<string, unknown> = {}

    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER: 'gemini',
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini'
      },
      upstreamHandler: async (url, init) => {
        capturedUrl = url
        capturedApiKey = new Headers(init?.headers).get('x-goog-api-key') ?? ''
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            responseId: 'resp-neon-1',
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { thought: true, text: 'Internal chain of thought: draft JSON carefully...' },
                    { text: '{"title":"Shelter Standup",' },
                    { thought: true, text: 'Verify action items...' },
                    { text: '"summary":"All clear."}' }
                  ]
                },
                finishReason: 'STOP'
              }
            ],
            usageMetadata: {
              promptTokenCount: 120,
              candidatesTokenCount: 45,
              totalTokenCount: 165
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const res = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${login.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        temperature: 0.2,
        max_completion_tokens: 4096,
        max_tokens: 512,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Return meeting minutes JSON.' },
          { role: 'developer', content: 'Keep action items concise.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '[00:00:01] Speaker 1: Morning team.' },
              { type: 'text', text: '[00:00:04] Speaker 2: All rescues stable.' }
            ]
          },
          { role: 'assistant', content: 'Understood.' },
          { role: 'user', content: 'Generate JSON now.' }
        ]
      })
    })

    expect(res.status).toBe(200)
    expect(capturedUrl).toBe(
      'https://generativelanguage.googleapis.test/v1beta/models/gemini-4-neon:generateContent'
    )
    expect(capturedUrl).not.toContain('key=')
    expect(capturedApiKey).toBe(TEST_GEMINI_KEY)

    expect(capturedBody).toEqual({
      systemInstruction: {
        parts: [{ text: 'Return meeting minutes JSON.\n\nKeep action items concise.' }]
      },
      contents: [
        {
          role: 'user',
          parts: [
            { text: '[00:00:01] Speaker 1: Morning team.' },
            { text: '[00:00:04] Speaker 2: All rescues stable.' }
          ]
        },
        { role: 'model', parts: [{ text: 'Understood.' }] },
        { role: 'user', parts: [{ text: 'Generate JSON now.' }] }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2,
        maxOutputTokens: 4096
      }
    })

    const body = (await res.json()) as {
      id: string
      object: string
      model: string
      choices: {
        index: number
        message: { role: string; content: string }
        finish_reason: string
      }[]
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
    }
    expect(body.id).toBe('chatcmpl-resp-neon-1')
    expect(body.object).toBe('chat.completion')
    expect(body.model).toBe('gemini-4-neon')
    expect(body.choices).toEqual([
      {
        index: 0,
        message: {
          role: 'assistant',
          content: '{"title":"Shelter Standup","summary":"All clear."}'
        },
        finish_reason: 'stop'
      }
    ])
    // Ensure valid JSON with zero thought leakage
    expect(JSON.parse(body.choices[0]!.message.content)).toEqual({
      title: 'Shelter Standup',
      summary: 'All clear.'
    })
    expect(body.usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 45,
      total_tokens: 165
    })
  })

  it('maps MAX_TOKENS, SAFETY/RECITATION/BLOCKLIST finishReason, and max_tokens fallback cleanly', async () => {
    const config = buildTestConfig({
      MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini'
    })
    const cases: { geminiReason: string; expected: string }[] = [
      { geminiReason: 'MAX_TOKENS', expected: 'length' },
      { geminiReason: 'SAFETY', expected: 'content_filter' },
      { geminiReason: 'RECITATION', expected: 'content_filter' },
      { geminiReason: 'BLOCKLIST', expected: 'content_filter' },
      { geminiReason: 'OTHER', expected: 'stop' }
    ]

    for (const c of cases) {
      let seenMaxTokens: unknown
      const result = await forwardChatCompletion({
        config,
        payload: {
          model: 'gemini-4-neon',
          max_tokens: 1,
          temperature: 0,
          messages: [{ role: 'user', content: 'ping' }]
        },
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' ? input : input.toString()
          expect(url).not.toContain('key=')
          expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(TEST_GEMINI_KEY)
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            generationConfig?: { maxOutputTokens?: unknown }
          }
          seenMaxTokens = parsed.generationConfig?.maxOutputTokens
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [] }, finishReason: c.geminiReason }]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
      })
      expect(seenMaxTokens).toBe(1)
      expect(result.status).toBe(200)
      const body = result.body as {
        choices: { finish_reason: string; message: { content: string } }[]
      }
      expect(body.choices[0]?.finish_reason).toBe(c.expected)
    }
  })

  it('rejects disallowed or path-injection models and redacts Gemini API keys on upstream errors', async () => {
    let upstreamCalls = 0
    const started = await startTestProxy({
      configOverrides: {
        MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini'
      },
      upstreamHandler: async (url, init) => {
        upstreamCalls += 1
        expect(url).not.toContain('key=')
        expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(TEST_GEMINI_KEY)
        if (upstreamCalls === 1) {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                message: `Invalid request with key ${TEST_GEMINI_KEY}`
              }
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
        if (upstreamCalls === 2) {
          return new Response(
            JSON.stringify({ error: { message: `Denied for ${TEST_GEMINI_KEY}` } }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response('not-json', { status: 200 })
      }
    })
    active = started.instance

    const login = await completeOAuthLogin({ baseUrl: started.baseUrl, idp: started.idp })
    const headers = {
      Authorization: `Bearer ${login.accessToken}`,
      'Content-Type': 'application/json'
    }

    // Disallowed / path-injection model -> 400 without touching upstream
    const badModel = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: '../secret?key=evil',
        messages: [{ role: 'user', content: 'hi' }]
      })
    })
    expect(badModel.status).toBe(400)
    expect(upstreamCalls).toBe(0)

    // Defense-in-depth unit check on direct call with injected model
    const directBad = await forwardChatCompletion({
      config: buildTestConfig({ MEETREC_PROXY_UPSTREAM_AI_PROVIDER: 'gemini' }),
      payload: { model: 'gemini-4-neon/../../evil', messages: [{ role: 'user', content: 'hi' }] },
      fetchImpl: async () => {
        throw new Error('should not fetch')
      }
    })
    expect(directBad.status).toBe(400)

    // Upstream 400 echoing Gemini API key -> redacted
    const r400 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(r400.status).toBe(400)
    const r400Text = await r400.text()
    expect(r400Text).not.toContain(TEST_GEMINI_KEY)
    expect(r400Text).toContain('[REDACTED]')

    // Upstream 403 -> mapped to 502 without leaking key
    const r403 = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(r403.status).toBe(502)
    expect(await r403.text()).not.toContain(TEST_GEMINI_KEY)

    // Upstream invalid JSON -> 502
    const rBadJson = await fetch(`${started.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(rBadJson.status).toBe(502)
  })
})
