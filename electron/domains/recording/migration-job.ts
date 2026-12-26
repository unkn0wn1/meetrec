import { migrateFlatWavs, migrateLibraryWavs, type LibraryMp3Encode } from './store'

export interface LibraryMigrationJob {
  schedule(delayMs?: number): void
  trigger(): Promise<void>
  stop(): void
}

const DEFAULT_DELAY_MS = 3000

/**
 * Deduplicated background job that migrates legacy flat WAVs and unencoded
 * folder WAVs to MP3 without blocking library IPC reads or touching the active recording.
 */
export function createLibraryMigrationJob(input: {
  recordingsDir: () => string
  getActiveRecordingId: () => string | null
  encode?: LibraryMp3Encode
  onError?: (error: unknown) => void
}): LibraryMigrationJob {
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null
  let rerunPending = false
  let stopped = false

  const runLoop = async (): Promise<void> => {
    while (!stopped) {
      rerunPending = false
      try {
        const dir = input.recordingsDir()
        await migrateFlatWavs(dir)
        if (stopped) return
        await migrateLibraryWavs(dir, {
          encode: input.encode,
          getActiveRecordingId: input.getActiveRecordingId
        })
      } catch (error) {
        input.onError?.(error)
      }
      if (!rerunPending) break
    }
  }

  const trigger = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inFlight) {
      rerunPending = true
      return inFlight
    }
    inFlight = runLoop().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  const schedule = (delayMs = DEFAULT_DELAY_MS): void => {
    if (stopped || timer) return
    timer = setTimeout(() => {
      timer = null
      void trigger()
    }, delayMs)
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
  }

  const stop = (): void => {
    stopped = true
    rerunPending = false
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return { schedule, trigger, stop }
}
