import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { formatSafeMeta, redactLogText } from './redact'

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

export const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_LOG_FILES = 3
export const DEFAULT_TAIL_BYTES = 256 * 1024
const MAIN_LOG_FILE = 'main.log'

export interface DiagnosticsLoggerOptions {
  logsDir: () => string
  maxFileBytes?: number
  maxFiles?: number
  now?: () => Date
  mirrorConsole?: boolean
}

export interface DiagnosticsLogger {
  info: (scope: string, message: string, meta?: Record<string, unknown>) => void
  warn: (scope: string, message: string, meta?: Record<string, unknown>) => void
  error: (scope: string, message: string, meta?: Record<string, unknown>) => void
  logsDir: () => string
  logPath: () => string
  readTail: (maxBytes?: number) => Promise<string>
}

export function createDiagnosticsLogger(options: DiagnosticsLoggerOptions): DiagnosticsLogger {
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_LOG_BYTES)
  const maxFiles = Math.max(2, options.maxFiles ?? DEFAULT_MAX_LOG_FILES)
  const now = options.now ?? (() => new Date())
  const mirrorConsole = options.mirrorConsole ?? false

  const getLogsDir = (): string => options.logsDir()
  const getLogPath = (): string => join(getLogsDir(), MAIN_LOG_FILE)

  function ensureDir(dir: string): void {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      applyPosixMode(dir, 0o700)
    }
  }

  function rotateIfNeeded(dir: string, incomingBytes: number): void {
    const activePath = join(dir, MAIN_LOG_FILE)
    let currentSize = 0
    try {
      currentSize = statSync(activePath).size
    } catch {
      return
    }
    if (currentSize === 0 || currentSize + incomingBytes <= maxFileBytes) return

    const oldest = join(dir, `${MAIN_LOG_FILE}.${maxFiles - 1}`)
    safeUnlink(oldest)
    for (let i = maxFiles - 2; i >= 1; i -= 1) {
      const src = join(dir, `${MAIN_LOG_FILE}.${i}`)
      const dest = join(dir, `${MAIN_LOG_FILE}.${i + 1}`)
      if (existsSync(src)) {
        safeRename(src, dest)
        applyPosixMode(dest, 0o600)
      }
    }
    const firstRotated = join(dir, `${MAIN_LOG_FILE}.1`)
    safeRename(activePath, firstRotated)
    applyPosixMode(firstRotated, 0o600)
  }

  function write(
    level: LogLevel,
    scope: string,
    message: string,
    meta?: Record<string, unknown>
  ): void {
    const cleanScope = redactLogText(scope).slice(0, 48) || 'app'
    const cleanMessage = redactLogText(message)
    const metaSuffix = formatSafeMeta(meta)
    const line = `${now().toISOString()} [${level}] [${cleanScope}] ${cleanMessage}${metaSuffix}\n`
    if (mirrorConsole) {
      if (level === 'ERROR') console.error(line.trimEnd())
      else if (level === 'WARN') console.warn(line.trimEnd())
    }
    try {
      const dir = getLogsDir()
      ensureDir(dir)
      rotateIfNeeded(dir, Buffer.byteLength(line, 'utf8'))
      const filePath = join(dir, MAIN_LOG_FILE)
      const created = !existsSync(filePath)
      appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 })
      if (created) applyPosixMode(filePath, 0o600)
    } catch {
      // Operational logging must never crash the main process.
    }
  }

  async function readTail(maxBytes = DEFAULT_TAIL_BYTES): Promise<string> {
    const dir = getLogsDir()
    const files: string[] = []
    for (let i = maxFiles - 1; i >= 1; i -= 1) {
      files.push(join(dir, `${MAIN_LOG_FILE}.${i}`))
    }
    files.push(join(dir, MAIN_LOG_FILE))

    const chunks: string[] = []
    for (const file of files) {
      try {
        const text = await readFile(file, 'utf8')
        if (text) chunks.push(text)
      } catch {
        // Rotated file may not exist yet.
      }
    }
    if (chunks.length === 0) return ''
    const combined = chunks.join('')
    const buffer = Buffer.from(combined, 'utf8')
    const sliced =
      buffer.byteLength > maxBytes
        ? buffer.subarray(buffer.byteLength - maxBytes).toString('utf8')
        : combined
    return sliced
      .split(/\r?\n/)
      .map((line) => (line ? redactLogText(line) : ''))
      .join('\n')
  }

  return {
    info: (scope, message, meta) => write('INFO', scope, message, meta),
    warn: (scope, message, meta) => write('WARN', scope, message, meta),
    error: (scope, message, meta) => write('ERROR', scope, message, meta),
    logsDir: getLogsDir,
    logPath: getLogPath,
    readTail
  }
}

function applyPosixMode(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return
  try {
    chmodSync(targetPath, mode)
  } catch {
    // Ignore filesystems that do not support POSIX chmod.
  }
}

function safeUnlink(targetPath: string): void {
  try {
    if (existsSync(targetPath)) unlinkSync(targetPath)
  } catch {
    // Ignore rotation cleanup errors.
  }
}

function safeRename(src: string, dest: string): void {
  try {
    renameSync(src, dest)
  } catch {
    // Ignore rotation rename errors.
  }
}
