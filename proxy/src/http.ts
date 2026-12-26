import type { IncomingMessage, ServerResponse } from 'node:http'

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes.`)
  }
}

export class BadRequestError extends Error {
  readonly statusCode = 400
}

export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  setSecurityHeaders(res)
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v)
    }
  }
  const serialized = JSON.stringify(body)
  res.writeHead(statusCode)
  res.end(serialized)
}

export function sendOpenAiError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  type: string,
  extraHeaders?: Record<string, string>
): void {
  sendJson(
    res,
    statusCode,
    {
      error: {
        message,
        type
      }
    },
    extraHeaders
  )
}

export function sendOAuthError(
  res: ServerResponse,
  statusCode: number,
  error: string,
  description: string,
  extraHeaders?: Record<string, string>
): void {
  sendJson(
    res,
    statusCode,
    {
      error,
      error_description: description
    },
    {
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      ...extraHeaders
    }
  )
}

export function sendRedirect(res: ServerResponse, location: string): void {
  setSecurityHeaders(res)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Location', location)
  res.writeHead(302)
  res.end()
}

export async function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length']
  if (typeof contentLengthHeader === 'string' && /^\d+$/.test(contentLengthHeader.trim())) {
    const declared = Number(contentLengthHeader.trim())
    if (declared > maxBytes) {
      req.resume()
      throw new PayloadTooLargeError(maxBytes)
    }
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const fail = (err: Error): void => {
      if (done) return
      done = true
      reject(err)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        req.pause()
        req.removeAllListeners('data')
        fail(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks, total))
    })

    req.on('error', (err) => {
      fail(err instanceof Error ? err : new Error('Failed to read request body'))
    })
  })
}

export async function readFormOrJsonParams(
  req: IncomingMessage,
  maxBytes = 65_536
): Promise<Record<string, string>> {
  const buf = await readBodyBuffer(req, maxBytes)
  const contentType = (req.headers['content-type'] ?? '').toLowerCase()
  const raw = buf.toString('utf8')

  if (contentType.includes('application/json')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new BadRequestError('Invalid JSON request body.')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestError('Expected JSON object body.')
    }
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  }

  const params = new URLSearchParams(raw)
  const out: Record<string, string> = {}
  for (const [key, value] of params.entries()) {
    out[key] = value
  }
  return out
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

export function sanitizeSecretString(input: string, secrets: string[]): string {
  let out = input
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|mr_rt_[A-Za-z0-9_-]{8,})/g,
      '[REDACTED]'
    )
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}
