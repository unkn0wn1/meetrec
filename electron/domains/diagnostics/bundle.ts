import type { CaptureSupport } from '../../capture/support'
import type { AppSettings } from '../settings/settings-file'
import { redactLogText } from './redact'

export interface DiagnosticsBundleInput {
  appVersion: string
  electronVersion: string
  nodeVersion: string
  isPackaged: boolean
  platform: NodeJS.Platform
  arch: string
  osRelease: string
  captureSupport: CaptureSupport
  settings: AppSettings
  logTail: string
  generatedAt?: string
}

export function defaultDiagnosticsFileName(now = new Date()): string {
  const yyyy = now.getUTCFullYear()
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(now.getUTCDate()).padStart(2, '0')
  return `meetrec-diagnostics-${yyyy}-${mm}-${dd}.txt`
}

export function captureBackendLabel(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'wasapi-sidecar+ffmpeg'
  if (platform === 'linux') return 'pulse-ffmpeg'
  return 'unsupported'
}

function safeProxyHost(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null
  try {
    return new URL(baseUrl).host
  } catch {
    return null
  }
}

/**
 * Produces a strictly redacted plain-text diagnostics report for IT teams.
 * Contains app/OS metadata, non-secret settings summary, capture backend status,
 * and the redacted tail of main.log. Never includes recordings, transcripts,
 * summaries, API keys, or OAuth tokens.
 */
export function buildDiagnosticsBundle(input: DiagnosticsBundleInput): string {
  const generatedAt = input.generatedAt ?? new Date().toISOString()
  const redactedSettings = {
    voiceProviderId: input.settings.voiceProviderId,
    aiProviderId: input.settings.aiProviderId,
    models: input.settings.models,
    destination: input.settings.destination,
    autoRecord: input.settings.autoRecord,
    silenceAutoStop: input.settings.silenceAutoStop,
    silenceAutoStopSeconds: input.settings.silenceAutoStopSeconds,
    showConsentReminder: input.settings.showConsentReminder,
    trayNoticeShown: input.settings.trayNoticeShown,
    onboardingCompleted: input.settings.onboardingCompleted,
    capture: {
      customMicSelected: input.settings.capture.micId !== null,
      customRenderSelected: input.settings.capture.renderId !== null
    },
    meetingSearch: {
      enabled: input.settings.meetingSearch.enabled,
      indexAfterTranscript: input.settings.meetingSearch.indexAfterTranscript,
      indexAfterSummary: input.settings.meetingSearch.indexAfterSummary,
      idleCatchUp: input.settings.meetingSearch.idleCatchUp
    },
    proxy: input.settings.proxy
      ? {
          configured: true,
          host: safeProxyHost(input.settings.proxy.baseUrl),
          orgName: input.settings.proxy.orgName ?? null
        }
      : {
          configured: false,
          host: null,
          orgName: null
        }
  }

  const scrubbedLogs = input.logTail
    .split(/\r?\n/)
    .map((line) => (line ? redactLogText(line) : ''))
    .join('\n')
    .trim()

  const lines = [
    '=== MeetRec Diagnostics ===',
    `Generated: ${generatedAt}`,
    'Notice: Contains operational app logs and redacted settings only. No recordings, transcripts, summaries, or credentials are included.',
    '',
    '--- App & System ---',
    `App Version: ${input.appVersion}`,
    `Packaged: ${input.isPackaged ? 'yes' : 'no'}`,
    `Platform: ${input.platform} (${input.arch})`,
    `OS Release: ${input.osRelease}`,
    `Electron: ${input.electronVersion}`,
    `Node: ${input.nodeVersion}`,
    '',
    '--- Capture Backend ---',
    `Backend: ${captureBackendLabel(input.platform)}`,
    `Supported: ${input.captureSupport.supported ? 'yes' : 'no'}`,
    `Unsupported Reason: ${input.captureSupport.message ?? 'none'}`,
    '',
    '--- Settings (Redacted) ---',
    JSON.stringify(redactedSettings, null, 2),
    '',
    '--- Recent Logs ---',
    scrubbedLogs || '(no log entries recorded yet)',
    ''
  ]

  return lines.join('\n')
}
