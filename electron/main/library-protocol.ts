import { protocol } from 'electron'
import { handleLibraryAudioRequest } from '../domains/recording/audio-stream'

export function registerLibraryProtocol(recordingsDir: () => string): void {
  protocol.handle('meetrec', (request) => handleLibraryAudioRequest(recordingsDir, request))
}
