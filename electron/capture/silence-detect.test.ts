import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ffmpegArgs as linuxFfmpegArgs } from './linux'
import {
  createStderrMonitor,
  hasNonEmptyCaptureOutput,
  parseSilenceDetectLine,
  SILENCE_DETECT_FILTER
} from './silence-detect'
import type { CaptureSilenceEvent } from './types'

describe('Linux segmented MP3 ffmpegArgs', () => {
  it('builds 48 kHz stereo 96 kbps 10s MP3 segment args with silencedetect for mix mode', () => {
    const args = linuxFfmpegArgs(
      { mode: 'mix', mic: 'alsa_input.mic', monitor: 'alsa_output.spk.monitor' },
      '/rec/segments/seg-%05d.mp3',
      48000
    )
    expect(args).toContain('-nostats')
    expect(args[args.indexOf('-loglevel') + 1]).toBe('info')
    expect(args.filter((_, i) => args[i - 1] === '-f')).toEqual(['pulse', 'pulse', 'segment'])
    expect(args).toContain('-filter_complex')
    const filter = args[args.indexOf('-filter_complex') + 1]
    expect(filter).toContain('amix=inputs=2')
    expect(filter).toContain(SILENCE_DETECT_FILTER)
    expect(args[args.indexOf('-c:a') + 1]).toBe('libmp3lame')
    expect(args[args.indexOf('-b:a') + 1]).toBe('96k')
    expect(args[args.lastIndexOf('-ac') + 1]).toBe('2')
    expect(args[args.lastIndexOf('-ar') + 1]).toBe('48000')
    expect(args[args.indexOf('-segment_time') + 1]).toBe('10')
    expect(args[args.indexOf('-reset_timestamps') + 1]).toBe('1')
    expect(args[args.indexOf('-segment_format') + 1]).toBe('mp3')
    expect(args.at(-1)).toBe('/rec/segments/seg-%05d.mp3')
  })

  it('builds 48 kHz mono 96 kbps 10s MP3 segment args with -af silencedetect for mic-only', () => {
    const args = linuxFfmpegArgs(
      { mode: 'mic-only', mic: 'alsa_input.mic', monitor: null },
      '/rec/segments/seg-%05d.mp3',
      48000
    )
    expect(args).not.toContain('-filter_complex')
    const af = args[args.indexOf('-af') + 1]
    expect(af).toContain('ametadata@mic=mode=print')
    expect(af).toContain(SILENCE_DETECT_FILTER)
    expect(args[args.indexOf('-c:a') + 1]).toBe('libmp3lame')
    expect(args[args.indexOf('-b:a') + 1]).toBe('96k')
    expect(args[args.lastIndexOf('-ac') + 1]).toBe('1')
    expect(args[args.indexOf('-segment_format') + 1]).toBe('mp3')
  })
})

describe('parseSilenceDetectLine', () => {
  it('parses silence_start and silence_end lines', () => {
    expect(parseSilenceDetectLine('[silencedetect @ 0x55a1] silence_start: 12.345')).toEqual({
      type: 'silence-start',
      atSec: 12.345,
      durationSec: null
    })
    expect(
      parseSilenceDetectLine(
        '[silencedetect @ 0x55a1] silence_end: 18.901 | silence_duration: 6.556'
      )
    ).toEqual({
      type: 'silence-end',
      atSec: 18.901,
      durationSec: 6.556
    })
  })

  it('clamps slight negative timestamps and ignores unrelated lines', () => {
    expect(parseSilenceDetectLine('[silencedetect @ 0x0] silence_start: -0.002')).toEqual({
      type: 'silence-start',
      atSec: 0,
      durationSec: null
    })
    expect(parseSilenceDetectLine('[pulse @ 0x1] device disconnected')).toBeNull()
  })
})

describe('createStderrMonitor', () => {
  it('emits chunked silencedetect events without polluting error tail', () => {
    const events: CaptureSilenceEvent[] = []
    const monitor = createStderrMonitor((event) => events.push(event))

    monitor.push(Buffer.from('[silencedetect @ 0x1] silen'))
    monitor.push(Buffer.from('ce_start: 4.5\r\nPulseAudio warning\n'))
    monitor.push(Buffer.from('[silencedetect @ 0x1] silence_end: 10.25 | silence_duration: 5.75\r'))
    monitor.push(Buffer.from('fatal device error'))

    expect(events).toEqual([
      { type: 'silence-start', atSec: 4.5, durationSec: null },
      { type: 'silence-end', atSec: 10.25, durationSec: 5.75 }
    ])
    expect(monitor.readTail()).toBe('PulseAudio warning\nfatal device error')
  })
})

describe('hasNonEmptyCaptureOutput', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  it('checks segment directories for non-empty seg-*.mp3 files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meetrec-seg-check-'))
    dirs.push(dir)
    const pattern = join(dir, 'seg-%05d.mp3')

    expect(await hasNonEmptyCaptureOutput(pattern)).toBe(false)
    writeFileSync(join(dir, 'seg-00000.mp3'), '')
    expect(await hasNonEmptyCaptureOutput(pattern)).toBe(false)
    writeFileSync(join(dir, 'seg-00001.mp3'), Buffer.from([0xff, 0xfb, 0x90, 0x00]))
    expect(await hasNonEmptyCaptureOutput(pattern)).toBe(true)
  })
})
