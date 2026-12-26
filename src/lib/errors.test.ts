import { describe, expect, it } from 'vitest'
import { messageFrom, stripElectronIpcPrefix } from './errors'

describe('Electron IPC error prefix unwrapping', () => {
  it('strips Electron invoke prefix and Error wrapper', () => {
    expect(
      stripElectronIpcPrefix(
        "Error invoking remote method 'library:transcribe': Error: The transcript file is empty."
      )
    ).toBe('The transcript file is empty.')

    expect(
      stripElectronIpcPrefix("Error invoking remote method 'recording:start': TypeError: Bad input")
    ).toBe('Bad input')
  })

  it('strips nested prefixes and bare Error prefixes cleanly', () => {
    expect(
      stripElectronIpcPrefix(
        "Error invoking remote method 'a:b': Error invoking remote method 'c:d': Error: Offline."
      )
    ).toBe('Offline.')
    expect(stripElectronIpcPrefix('Error: Stop the recording before deleting it.')).toBe(
      'Stop the recording before deleting it.'
    )
  })

  it('messageFrom handles Error, string, object, empty, and unknown values', () => {
    expect(
      messageFrom(new Error("Error invoking remote method 'cloud:upload': Error: Token expired."))
    ).toBe('Token expired.')
    expect(messageFrom("Error invoking remote method 'settings:get': Error: Disk full.")).toBe(
      'Disk full.'
    )
    expect(messageFrom({ message: 'Error: Plain object failure.' })).toBe('Plain object failure.')
    expect(messageFrom(new Error("Error invoking remote method 'x:y': Error:   "))).toBe(
      'Something went wrong.'
    )
    expect(messageFrom(null, 'Custom fallback.')).toBe('Custom fallback.')
  })
})
