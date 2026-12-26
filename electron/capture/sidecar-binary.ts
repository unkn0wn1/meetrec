import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { join } from 'node:path'

const MISSING =
  'meetrec-capture sidecar was not found. Packaged Windows builds include it under resources/capture/meetrec-capture.exe. For development, build native/win-capture (`cargo build --release --manifest-path native/win-capture/Cargo.toml`) or set MEETREC_CAPTURE_PATH.'

export function sidecarFileName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'meetrec-capture.exe' : 'meetrec-capture'
}

export function bundledSidecarPath(resourcesPath: string, platform: NodeJS.Platform): string {
  return join(resourcesPath, 'capture', sidecarFileName(platform))
}

export function devSidecarCandidates(cwd: string, platform: NodeJS.Platform): string[] {
  const fileName = sidecarFileName(platform)
  return [
    join(cwd, 'native', 'win-capture', 'target', 'release', fileName),
    join(cwd, 'native', 'win-capture', 'target', 'debug', fileName)
  ]
}

export async function resolveSidecarBinary(options?: {
  resourcesPath?: string
  platform?: NodeJS.Platform
  cwd?: string
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => Promise<boolean>
}): Promise<string> {
  const platform = options?.platform ?? process.platform
  const resourcesPath = options?.resourcesPath ?? readResourcesPath()
  const cwd = options?.cwd ?? process.cwd()
  const env = options?.env ?? process.env
  const exists = options?.exists ?? ((path: string) => fileExists(path, platform))

  const override = env.MEETREC_CAPTURE_PATH?.trim()
  if (override && (await exists(override))) {
    return override
  }

  if (resourcesPath) {
    const bundled = bundledSidecarPath(resourcesPath, platform)
    if (await exists(bundled)) return bundled
  }

  for (const candidate of devSidecarCandidates(cwd, platform)) {
    if (await exists(candidate)) return candidate
  }

  throw new Error(MISSING)
}

function readResourcesPath(): string {
  const value = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  return typeof value === 'string' ? value : ''
}

async function fileExists(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return false
    await access(path, platform === 'win32' ? constants.R_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}
