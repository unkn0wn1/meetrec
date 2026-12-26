import { describe, expect, it } from 'vitest'
import { parseSpeakerNames, requireProviderId, requireRecordingId } from './ipc-validation'

describe('IPC runtime validation', () => {
  describe('requireRecordingId', () => {
    it('accepts a non-empty string', () => {
      expect(requireRecordingId('2026-09-24T10-00-00-000Z-abcdef')).toBe(
        '2026-09-24T10-00-00-000Z-abcdef'
      )
    })

    it.each(['', '   ', null, undefined, 123, {}, []])('rejects invalid id: %o', (bad) => {
      expect(() => requireRecordingId(bad)).toThrow('Unknown recording.')
    })
  })

  describe('parseSpeakerNames', () => {
    it('accepts a plain record of bounded speaker names', () => {
      expect(parseSpeakerNames({ spk_0: 'Ada', spk_1: 'Grace' })).toEqual({
        spk_0: 'Ada',
        spk_1: 'Grace'
      })
    })

    it('rejects null, arrays, primitives, and non-plain objects', () => {
      for (const bad of [null, undefined, 'str', 42, ['Ada'], new Date(), new Map()]) {
        expect(() => parseSpeakerNames(bad)).toThrow('Invalid speaker names.')
      }
    })

    it('rejects non-string values, empty keys, prototype pollution keys, and oversized values', () => {
      expect(() => parseSpeakerNames({ spk_0: 123 })).toThrow('Invalid speaker names.')
      expect(() => parseSpeakerNames({ '': 'Ada' })).toThrow('Invalid speaker names.')
      expect(() => parseSpeakerNames({ constructor: 'evil' })).toThrow('Invalid speaker names.')
      expect(() => parseSpeakerNames({ prototype: 'evil' })).toThrow('Invalid speaker names.')
      expect(() => parseSpeakerNames({ spk_0: 'a'.repeat(201) })).toThrow('Invalid speaker names.')
      const huge: Record<string, string> = {}
      for (let i = 0; i < 201; i += 1) huge[`spk_${i}`] = 'name'
      expect(() => parseSpeakerNames(huge)).toThrow('Too many speaker names.')
    })
  })

  describe('requireProviderId', () => {
    it('accepts known provider ids', () => {
      expect(requireProviderId('openai')).toBe('openai')
      expect(requireProviderId('xai-key')).toBe('xai-key')
      expect(requireProviderId('xai-oauth')).toBe('xai-oauth')
    })

    it.each(['', 'anthropic', null, undefined, 123, {}])('rejects invalid provider: %o', (bad) => {
      expect(() => requireProviderId(bad)).toThrow('Unknown provider.')
    })
  })
})
