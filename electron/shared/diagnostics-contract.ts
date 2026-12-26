export const DIAGNOSTICS_IPC = {
  export: 'diagnostics:export',
  showInFolder: 'diagnostics:showInFolder'
} as const

export interface DiagnosticsExportResult {
  savedPath: string | null
  canceled: boolean
}

export interface LibraryExportSummaryResult {
  savedPath: string | null
  canceled: boolean
}
