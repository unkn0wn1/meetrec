import { join } from 'node:path'
import { app } from 'electron'
import { assertCaptureSupported, captureSupport, createCapture } from '../capture'
import { RecordingController as DomainRecordingController } from '../domains/recording/recording-controller'
import { readSilenceAutoStop } from '../domains/settings/settings-file'

export type { UnexpectedStopEvent } from '../domains/recording/recording-controller'

export class RecordingController extends DomainRecordingController {
  constructor() {
    super({
      recordingsDir,
      createCapture: () => createCapture(),
      captureSupport: () => captureSupport(),
      assertCaptureSupported: () => assertCaptureSupported(),
      readSilencePolicy: () => readSilenceAutoStop(app.getPath('userData'))
    })
  }
}

export function recordingsDir(): string {
  return join(app.getPath('userData'), 'recordings')
}
