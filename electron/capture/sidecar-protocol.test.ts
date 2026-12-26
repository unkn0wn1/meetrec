import { describe, expect, it } from 'vitest'
import {
  buildSidecarArgs,
  createSidecarStderrParser,
  parseSidecarDeviceList,
  parseSidecarTelemetryLine,
  type SidecarTelemetryEvent
} from './sidecar-protocol'

describe('buildSidecarArgs', () => {
  it('builds --list-devices args', () => {
    expect(buildSidecarArgs({ runMode: 'list-devices' })).toEqual(['--list-devices'])
  })

  it('builds --pcm-stdout dual-track args with optional device overrides', () => {
    expect(
      buildSidecarArgs({
        runMode: 'pcm-stdout',
        captureMode: 'dual-track',
        micId: '{mic-1}',
        renderId: '{spk-1}',
        sampleRate: 48000
      })
    ).toEqual([
      '--pcm-stdout',
      '--dual-track',
      '--mic-id',
      '{mic-1}',
      '--render-id',
      '{spk-1}',
      '--sample-rate',
      '48000'
    ])
  })

  it('omits --render-id in --mic-only mode', () => {
    expect(
      buildSidecarArgs({
        runMode: 'probe-only',
        captureMode: 'mic-only',
        micId: '{mic-1}',
        renderId: '{spk-1}'
      })
    ).toEqual(['--probe-only', '--mic-only', '--mic-id', '{mic-1}'])
  })
})

describe('parseSidecarTelemetryLine', () => {
  it('parses all valid JSONL telemetry event variants', () => {
    expect(
      parseSidecarTelemetryLine(
        '{"type":"started","mode":"dual-track","sampleRate":48000,"channels":2,"micName":"Headset","renderName":"Speakers"}'
      )
    ).toEqual({
      type: 'started',
      mode: 'dual-track',
      sampleRate: 48000,
      channels: 2,
      micName: 'Headset',
      renderName: 'Speakers'
    })

    expect(
      parseSidecarTelemetryLine(
        '{"type":"levels","micRms":0.12,"sysRms":0.25,"micPeak":0.5,"sysPeak":1.5,"writtenSec":4.2}'
      )
    ).toEqual({
      type: 'levels',
      micRms: 0.12,
      sysRms: 0.25,
      micPeak: 0.5,
      sysPeak: 1,
      writtenSec: 4.2
    })

    expect(
      parseSidecarTelemetryLine('{"type":"device_changed","role":"render","name":"BT Headphones"}')
    ).toEqual({
      type: 'device_changed',
      role: 'render',
      name: 'BT Headphones'
    })

    expect(parseSidecarTelemetryLine('{"type":"warning","message":"No render device"}')).toEqual({
      type: 'warning',
      message: 'No render device'
    })

    expect(parseSidecarTelemetryLine('{"type":"error","message":"No microphone"}')).toEqual({
      type: 'error',
      message: 'No microphone'
    })

    expect(parseSidecarTelemetryLine('{"type":"stopped","writtenSec":12.5}')).toEqual({
      type: 'stopped',
      writtenSec: 12.5
    })
  })

  it('returns null for malformed, unknown, or non-JSON lines', () => {
    expect(parseSidecarTelemetryLine('')).toBeNull()
    expect(parseSidecarTelemetryLine('plain log text')).toBeNull()
    expect(parseSidecarTelemetryLine('{not-json')).toBeNull()
    expect(parseSidecarTelemetryLine('{"type":"unknown"}')).toBeNull()
    expect(parseSidecarTelemetryLine('{"type":"levels","micRms":"bad"}')).toBeNull()
  })
})

describe('createSidecarStderrParser', () => {
  it('reassembles split chunks and preserves error diagnostics', () => {
    const events: SidecarTelemetryEvent[] = []
    const parser = createSidecarStderrParser((event) => events.push(event))

    parser.push('{"type":"started","mode":"dual-track","sampleRate":48000,')
    parser.push('"channels":2,"micName":"Mic","renderName":"Speakers"}\r\n')
    parser.push(
      '{"type":"levels","micRms":0.1,"sysRms":0.2,"micPeak":0.3,"sysPeak":0.4,"writtenSec":1}\n'
    )
    parser.push('{"type":"error","message":"Mic unplugged"}')
    parser.flush()

    expect(events).toHaveLength(3)
    expect(events[0]?.type).toBe('started')
    expect(events[1]?.type).toBe('levels')
    expect(events[2]).toEqual({ type: 'error', message: 'Mic unplugged' })
    expect(parser.readErrorTail()).toBe('Mic unplugged')
  })
})

describe('parseSidecarDeviceList', () => {
  it('parses valid capture and render arrays', () => {
    const parsed = parseSidecarDeviceList(
      JSON.stringify({
        capture: [{ id: 'm1', name: 'USB Mic', isDefault: true }],
        render: [{ id: 'r1', name: 'Speakers', isDefault: true }]
      })
    )
    expect(parsed).toEqual({
      capture: [{ id: 'm1', name: 'USB Mic', isDefault: true }],
      render: [{ id: 'r1', name: 'Speakers', isDefault: true }]
    })
  })

  it('throws on invalid JSON or missing arrays', () => {
    expect(() => parseSidecarDeviceList('bad')).toThrow()
    expect(() => parseSidecarDeviceList('{}')).toThrow()
  })
})
