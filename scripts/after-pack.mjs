/**
 * electron-builder afterPack hook.
 * Verifies the Windows WASAPI capture sidecar is bundled under
 * `resources/capture/meetrec-capture.exe` and signs it with Azure Trusted Signing
 * whenever signing credentials are present and signing is enabled.
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

const SIDECAR_REL_PATH = join('resources', 'capture', 'meetrec-capture.exe')

function hasAzureSigningEnv(env = process.env) {
  return Boolean(
    env.AZURE_TENANT_ID?.trim() && env.AZURE_CLIENT_ID?.trim() && env.AZURE_CLIENT_SECRET?.trim()
  )
}

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return

  const sidecarPath = join(context.appOutDir, SIDECAR_REL_PATH)
  const info = await stat(sidecarPath).catch(() => null)
  if (!info?.isFile()) {
    throw new Error(
      `[after-pack] Missing Windows capture sidecar at ${sidecarPath}. ` +
        'Run `cargo build --release --manifest-path native/win-capture/Cargo.toml` before packaging.'
    )
  }

  const winOptions = context.packager?.platformSpecificBuildOptions ?? {}
  if (winOptions.signAndEditExecutable === false || winOptions.signExecutable === false) {
    console.log('[after-pack] Skipping sidecar signing (Windows signing disabled).')
    return
  }

  if (!hasAzureSigningEnv()) {
    console.log(
      '[after-pack] Skipping sidecar signing (AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET not set).'
    )
    return
  }

  if (typeof context.packager?.signIf !== 'function') {
    throw new Error(
      '[after-pack] electron-builder WinPackager.signIf is unavailable; cannot sign meetrec-capture.exe.'
    )
  }

  console.log(`[after-pack] Signing Windows capture sidecar: ${sidecarPath}`)
  const signed = await context.packager.signIf(sidecarPath)
  if (!signed) {
    throw new Error(`[after-pack] Failed to sign Windows capture sidecar: ${sidecarPath}`)
  }
}
