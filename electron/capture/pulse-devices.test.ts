import { describe, expect, it } from 'vitest'
import {
  mergePulseSources,
  monitorNameForSink,
  parseDefaultSink,
  parseFfmpegPulseSources,
  parsePactlShortSources,
  resolveMixInputs,
  toLinuxDeviceList
} from './pulse-devices'
import { ffmpegArgs, planCapture } from './linux'
import { parseAstatsMetadataLine } from './silence-detect'

const FFMPEG_SAMPLE = `
Auto-detected sources for pulse:
  alsa_output.Speaker.monitor [Monitor of Speaker] (none)
* alsa_input.Mic [Built-in Mic] (none)
  bluez_output.JBL.monitor [Monitor of JBL] (none)
Auto-detected sources for avfoundation:
  ignored
`

describe('parseFfmpegPulseSources', () => {
  it('reads the starred default source and listed monitors', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    expect(parsed.defaultSource).toBe('alsa_input.Mic')
    expect(parsed.sources.map((source) => source.name)).toEqual([
      'alsa_output.Speaker.monitor',
      'alsa_input.Mic',
      'bluez_output.JBL.monitor'
    ])
  })
})

describe('parsePactlShortSources & mergePulseSources', () => {
  it('parses pactl list short sources and merges missing sources', () => {
    const names = parsePactlShortSources(
      '42\talsa_output.Speaker.monitor\tPipeWire\ts32le 2ch 48000Hz\tIDLE\n' +
        '43\talsa_input.USB.mono\tPipeWire\ts16le 1ch 48000Hz\tRUNNING\n'
    )
    expect(names).toEqual(['alsa_output.Speaker.monitor', 'alsa_input.USB.mono'])

    const merged = mergePulseSources(
      [{ name: 'alsa_output.Speaker.monitor', description: 'Monitor of Speaker' }],
      names
    )
    expect(merged).toEqual([
      { name: 'alsa_output.Speaker.monitor', description: 'Monitor of Speaker' },
      { name: 'alsa_input.USB.mono', description: 'alsa_input.USB.mono' }
    ])
  })
})

describe('parseDefaultSink', () => {
  it('accepts pactl get-default-sink output', () => {
    expect(parseDefaultSink('bluez_output.JBL\n')).toBe('bluez_output.JBL')
  })

  it('accepts a pactl info line', () => {
    expect(parseDefaultSink('Default Sink: alsa_output.Speaker\n')).toBe('alsa_output.Speaker')
  })
})

describe('planCapture', () => {
  it('plans a mix when the default sink monitor is verified in sources', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const plan = planCapture({
      ...parsed,
      defaultSink: 'bluez_output.JBL'
    })
    expect(plan.mode).toBe('mix')
    expect(plan.monitor).toBe(monitorNameForSink('bluez_output.JBL'))
    expect(plan.note).toBeNull()
  })

  it('falls back gracefully to mic-only with a clean user-facing note when no sink is reported', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const plan = planCapture({ ...parsed, defaultSink: null })
    expect(plan.mode).toBe('mic-only')
    expect(plan.monitor).toBeNull()
    expect(plan.note).toMatch(/microphone/i)
    expect(plan.note).not.toMatch(/TODO/i)
  })

  it('falls back gracefully to mic-only when <defaultSink>.monitor is not listed in Pulse sources', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const plan = planCapture({
      ...parsed,
      defaultSink: 'alsa_output.MissingSink'
    })
    expect(plan.mode).toBe('mic-only')
    expect(plan.monitor).toBeNull()
    expect(plan.note).toMatch(/microphone/i)
    expect(plan.note).not.toMatch(/TODO/i)
  })

  it('respects pinned micId and renderId when present in listed sources', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const plan = planCapture(
      { ...parsed, defaultSink: 'bluez_output.JBL' },
      { micId: 'alsa_input.Mic', renderId: 'alsa_output.Speaker.monitor' }
    )
    expect(plan.mode).toBe('mix')
    expect(plan.mic).toBe('alsa_input.Mic')
    expect(plan.monitor).toBe('alsa_output.Speaker.monitor')
    expect(plan.note).toBeNull()
  })

  it('falls back to mic-only with a clear note when a pinned renderId is missing (does not substitute default sink)', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const plan = planCapture(
      { ...parsed, defaultSink: 'bluez_output.JBL' },
      { renderId: 'alsa_output.UnpluggedHeadset.monitor' }
    )
    expect(plan.mode).toBe('mic-only')
    expect(plan.monitor).toBeNull()
    expect(plan.note).toContain('Selected meeting audio device is unavailable')
  })

  it('adds a clear user-facing note when a pinned micId is missing and falls back to default mic', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const plan = planCapture(
      { ...parsed, defaultSink: 'bluez_output.JBL' },
      { micId: 'alsa_input.UnpluggedUSB' }
    )
    expect(plan.mode).toBe('mix')
    expect(plan.mic).toBe('alsa_input.Mic')
    expect(plan.monitor).toBe('bluez_output.JBL.monitor')
    expect(plan.note).toContain('Selected microphone is unavailable')
  })
})

describe('ffmpegArgs (Linux)', () => {
  it('sets amix normalize=0 and attaches astats metering for mic and system tracks', () => {
    const args = ffmpegArgs(
      { mode: 'mix', mic: 'alsa_input.Mic', monitor: 'bluez_output.JBL.monitor' },
      '/tmp/segments/seg-%05d.mp3',
      48000,
      10
    )
    const filterIndex = args.indexOf('-filter_complex')
    expect(filterIndex).toBeGreaterThan(-1)
    const filter = args[filterIndex + 1] ?? ''
    expect(filter).toContain('amix=inputs=2:duration=longest:dropout_transition=0:normalize=0')
    expect(filter).toContain('ametadata@mic=mode=print')
    expect(filter).toContain('ametadata@sys=mode=print')
    expect(filter).toContain('silencedetect=n=-45dB:d=2')
  })
})

describe('toLinuxDeviceList & parseAstatsMetadataLine', () => {
  it('separates microphones and monitors with clean names and default flags', () => {
    const parsed = parseFfmpegPulseSources(FFMPEG_SAMPLE)
    const list = toLinuxDeviceList({ ...parsed, defaultSink: 'bluez_output.JBL' })
    expect(list.platform).toBe('linux')
    expect(list.capture).toEqual([{ id: 'alsa_input.Mic', name: 'Built-in Mic', isDefault: true }])
    expect(list.render).toEqual([
      { id: 'alsa_output.Speaker.monitor', name: 'Speaker', isDefault: false },
      { id: 'bluez_output.JBL.monitor', name: 'JBL', isDefault: true }
    ])
  })

  it('parses astats dB RMS lines into linear 0..1 values', () => {
    expect(
      parseAstatsMetadataLine('[ametadata@mic @ 0x1234] lavfi.astats.Overall.RMS_level=-20.000000')
    ).toEqual({ channel: 'mic', kind: 'rms', rms: 0.1 })

    expect(
      parseAstatsMetadataLine('[ametadata@sys @ 0x5678] lavfi.astats.Overall.RMS_level=-inf')
    ).toEqual({ channel: 'sys', kind: 'rms', rms: 0 })
  })
})

describe('resolveMixInputs', () => {
  it('pairs the default mic with a verified sink monitor and returns null if unverified', () => {
    expect(
      resolveMixInputs({
        defaultSource: 'alsa_input.Mic',
        defaultSink: 'bluez_output.JBL',
        sources: [{ name: 'bluez_output.JBL.monitor', description: 'Monitor' }]
      })
    ).toEqual({
      mic: 'alsa_input.Mic',
      monitor: 'bluez_output.JBL.monitor'
    })

    expect(
      resolveMixInputs({
        defaultSource: 'alsa_input.Mic',
        defaultSink: 'bluez_output.Missing',
        sources: [{ name: 'bluez_output.JBL.monitor', description: 'Monitor' }]
      })
    ).toEqual({
      mic: 'alsa_input.Mic',
      monitor: null
    })
  })
})
