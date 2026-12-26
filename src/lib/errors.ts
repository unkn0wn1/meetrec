const IPC_PREFIX_RE = /^Error invoking remote method '[^']+':\s*/i
const LEADING_ERROR_RE = /^(?:(?:Type|Range|Reference|Syntax|URI|Eval)?Error:\s*)+/

/**
 * Strips Electron's `Error invoking remote method '<channel>': Error:` prefix
 * so users see plain-English messages instead of IPC stack wrappers.
 */
export function stripElectronIpcPrefix(message: string): string {
  let result = message.trim()
  while (IPC_PREFIX_RE.test(result)) {
    result = result.replace(IPC_PREFIX_RE, '').trim()
  }
  result = result.replace(LEADING_ERROR_RE, '').trim()
  return result
}

/**
 * Extracts a clean user-facing error message from an unknown caught value,
 * stripping any Electron IPC invoke prefix.
 */
export function messageFrom(caught: unknown, fallback = 'Something went wrong.'): string {
  const raw =
    caught instanceof Error
      ? caught.message
      : typeof caught === 'string'
        ? caught
        : caught &&
            typeof caught === 'object' &&
            typeof (caught as { message?: unknown }).message === 'string'
          ? (caught as { message: string }).message
          : ''
  const cleaned = stripElectronIpcPrefix(raw)
  return cleaned || fallback
}
