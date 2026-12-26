# Audio capture

## Interface (main)

```ts
export interface AudioCapture {
  start(opts: {
    outPath: string
    sampleRate?: number
    segmentTimeSec?: number
    onSilenceEvent?: (event: {
      type: 'silence-start' | 'silence-end'
      atSec: number
      durationSec: number | null
    }) => void
    onUnexpectedExit?: (event: CaptureExitEvent) => void
  }): Promise<{
    captureMode: 'mix' | 'mic-only'
    note: string | null
    pid?: number | null
  }>
  stop(): Promise<{
    outPath: string
    durationMs: number
    captureMode: 'mix' | 'mic-only'
    note: string | null
  }>
}
```

Pick implementation once at startup from `process.platform`.

`RecordingStatus.captureSupported` is false on darwin (and unknown platforms). The Record tab and calendar prompt disable Start / Auto-arm and show `unsupportedReason`.

## Backends

| OS      | Approach                                                                                                                                                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Windows | ffmpeg. WASAPI mic + playback loopback when `ffmpeg -devices` lists a `wasapi` demuxer. Otherwise DirectShow mic + Stereo Mix (or another loopback capture name). If that loopback is missing, mic-only with a user-facing note (no TODO). |
| macOS   | Not implemented. Start is disabled in the Record UI and calendar prompt. `MacosCapture` / `assertCaptureSupported` reject with a clear message. Phased plan: [mac-system-audio-plan.md](mac-system-audio-plan.md).                         |
| Linux   | ffmpeg `pulse` input: default mic + `<default sink>.monitor`, encoded live into rolling 10-second 96 kbps MP3 segments (`segments/seg-%05d.mp3`). Mic-only if no sink, with a TODO note.                                                   |

## Mix & Segmented Capture

Encode **live** with `libmp3lame` (`-b:a 96k`, 48000 Hz stereo when mixing mic + system audio, mono when mic-only) into rolling 10-second self-framing MP3 segments (`-f segment -segment_time 10 -reset_timestamps 1 -segment_format mp3`) under `recordings/<id>/segments/seg-%05d.mp3`. Perfect per-speaker hardware separation is out of scope; diarization is software-side via STT.

- While recording, `recordings/<id>/session.json` is written atomically (`session.json.tmp` → `session.json`) and updated on a periodic heartbeat (`lastSeenAt`).
- On Stop, capture sends `q\n` to ffmpeg's stdin so the active segment flushes cleanly. The recording domain then enters the `'finalizing'` phase, concatenates non-empty segments with zero re-encoding (`ffmpeg -f concat -safe 0 -i <list> -c copy audio.mp3.tmp` → atomic rename to `audio.mp3`, or atomic copy + rename for a single segment), probes real audio duration, commits `meta.json`, and only then removes `session.json` and `segments/`.
- On startup, a crash-recovery scanner finalizes any leftover `session.json` or orphaned `segments/` folders without `audio.mp3` using the same atomic stream-copy concat helper, marks `meta.json` with `recovered: true`, cleans up empty broken folders, and notifies the Library UI.

## ffmpeg binary

Packaged Linux and Windows apps use the file at `resources/ffmpeg/ffmpeg` (`ffmpeg.exe` on Windows). `npm run dev` uses `ffmpeg` on `PATH`. If neither is available, start throws. The shipped build is the pinned BtbN LGPL-static binary in [packaging.md](packaging.md).

## Windows (ffmpeg)

Current ffmpeg builds have no WASAPI demuxer ([ticket 9408](https://trac.ffmpeg.org/ticket/9408)). Capture then uses DirectShow:

- List: `ffmpeg -list_devices true -f dshow -i dummy`
- Mix the microphone with a loopback capture device (Stereo Mix, Wave Out Mix, What U Hear, Mixed Output, or a name containing `loopback`).
- If none is listed, record the microphone only. The note says system audio is unavailable and only the microphone is being recorded. It tells the user to enable Stereo Mix under Sound → Recording (show disabled devices), or to use a build with WASAPI loopback. The note does not contain a TODO.

When `ffmpeg -devices` lists `wasapi` and `ffmpeg -h demuxer=wasapi` shows a loopback option, capture uses that demuxer instead: default capture endpoint plus default render loopback (`-loopback 1`, or `loopback_device=` / `loopback_system=true` when that is the option ffmpeg prints). An unrecognized WASAPI device list throws. If that demuxer has no loopback option, or no playback device is listed, capture stays microphone only (one input, no mix) and the note names what is missing in the same plain language.

The Record tab shows the note while recording. A calendar start that is microphone-only leaves the prompt open with the same note. Stop keeps the note on `meta.json`, and Recording detail shows it. This is the existing mic-only fallback, not a new capture graph.

Stop writes `q\n` to ffmpeg's stdin so the active MP3 segment is flushed cleanly. After that, the recording domain (not the capture backend) stream-copy concatenates the segments into `audio.mp3` and cleans up `session.json` and `segments/`.

## Native Windows WASAPI sidecar (`native/win-capture/`)

`native/win-capture/` builds a standalone Rust binary (`meetrec-capture.exe`) using native Windows WASAPI (`IMMDeviceEnumerator`, `IAudioClient`, `AUDCLNT_STREAMFLAGS_LOOPBACK`, and `IMMNotificationClient` default-device hot-swap) with a pure-Rust resampler and synchronized dual-track mixer (`L` = local microphone, `R` = system render loopback, 48,000 Hz `s16le` PCM on `stdout`, JSONL telemetry on `stderr`, graceful stop on `q`/EOF via `stdin`). It also supports `--list-devices` and `--probe-only`. Wiring it into Electron's `WindowsCapture` backend and installers follows in a separate PR.

## Stop helpers (recording domain, not capture)

- Manual Stop (shipped)
- Calendar overtime notice at event end plus 2 minutes, only for a recording started from that event. Instead of silently terminating an active meeting, the app emits an overtime banner and tray actions (**Stop & Save** or **Keep Recording (+15 min)**).
- Near-silence for the Settings threshold when **Stop recording after sustained silence** is on (default off, 30–600 seconds, default 120). Capture attaches FFmpeg's `silencedetect=n=-45dB:d=2` filter and forwards `silence_start` / `silence_end` stderr events to the recording domain's event-driven silence watch (zero disk polling). Capture backends stay start/stop/event only.
- Unexpected mid-meeting capture exit monitoring: if ffmpeg exits unexpectedly while recording, the controller transitions cleanly out of recording, salvages surviving MP3 segments with real probed audio duration, and alerts the UI and tray.
- OS lifecycle stops: `powerMonitor` (`suspend` and `shutdown` with `event.preventDefault()` on Linux/macOS), Windows `query-session-end` / `session-end`, and `before-quit` (including Tray → Quit) flush and save an active recording via the unified stop path before exiting. On interactive Quit, if encoding takes longer than 60s, the app stays alive with a notice so saving finishes cleanly unless the user explicitly clicks Quit a second time.

Capture backend only starts, stops, reports unexpected exit, and reports capture mode plus a note. Policy lives in `recording`.
