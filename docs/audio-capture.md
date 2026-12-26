# Audio capture

## Interface (main)

```ts
export interface AudioCapture {
  start(opts: { outPath: string; sampleRate?: number }): Promise<{
    captureMode: 'mix' | 'mic-only'
    note: string | null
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
| Linux   | ffmpeg `pulse` input: default mic + `<default sink>.monitor`, mixed to one PCM WAV. Mic-only if no sink, with a TODO note.                                                                                                                 |

## Mix

Produce **one** interleaved stereo `pcm_s16le` WAV (default 48000 Hz) the user can play back. Perfect per-speaker hardware separation is out of scope; diarization is software-side via STT.

## ffmpeg binary

Packaged Linux and Windows apps use the file at `resources/ffmpeg/ffmpeg` (`ffmpeg.exe` on Windows). `npm run dev` uses `ffmpeg` on `PATH`. If neither is available, start throws. The shipped build is the pinned BtbN LGPL-static binary in [packaging.md](packaging.md).

## Windows (ffmpeg)

Current ffmpeg builds have no WASAPI demuxer ([ticket 9408](https://trac.ffmpeg.org/ticket/9408)). Capture then uses DirectShow:

- List: `ffmpeg -list_devices true -f dshow -i dummy`
- Mix the microphone with a loopback capture device (Stereo Mix, Wave Out Mix, What U Hear, Mixed Output, or a name containing `loopback`).
- If none is listed, record the microphone only. The note says system audio is unavailable and only the microphone is being recorded. It tells the user to enable Stereo Mix under Sound → Recording (show disabled devices), or to use a build with WASAPI loopback. The note does not contain a TODO.

When `ffmpeg -devices` lists `wasapi` and `ffmpeg -h demuxer=wasapi` shows a loopback option, capture uses that demuxer instead: default capture endpoint plus default render loopback (`-loopback 1`, or `loopback_device=` / `loopback_system=true` when that is the option ffmpeg prints). An unrecognized WASAPI device list throws. If that demuxer has no loopback option, or no playback device is listed, capture stays microphone only (one input, no mix) and the note names what is missing in the same plain language.

The Record tab shows the note while recording. A calendar start that is microphone-only leaves the prompt open with the same note. Stop keeps the note on `meta.json`, and Recording detail shows it. This is the existing mic-only fallback, not a new capture graph.

Stop writes `q` to ffmpeg's stdin so the WAV header is flushed. After that, the recording domain (not the capture backend) encodes 96 kbps MP3 and deletes the WAV.

## Stop helpers (recording domain, not capture)

- Manual Stop (shipped)
- Calendar overtime notice at event end plus 2 minutes, only for a recording started from that event. Instead of silently terminating an active meeting, the app emits an overtime banner and tray actions (**Stop & Save** or **Keep Recording (+15 min)**).
- Near-silence for the Settings threshold when **Stop recording after sustained silence** is on (default off, 30–600 seconds, default 120). Recording tails the live WAV (`pcm_s16le`, 48 kHz) and stops through the normal stop path. It does not tail the MP3. Capture backends stay start/stop only.
- Unexpected mid-meeting capture exit monitoring: if ffmpeg exits unexpectedly while recording, the controller transitions cleanly out of recording, salvages written audio using its actual WAV PCM duration, and alerts the UI and tray.
- OS lifecycle stops: `powerMonitor` (`suspend` and `shutdown` with `event.preventDefault()` on Linux/macOS), Windows `query-session-end` / `session-end`, and `before-quit` (including Tray → Quit) flush and save an active recording via the unified stop path before exiting. On interactive Quit, if encoding takes longer than 60s, the app stays alive with a notice so saving finishes cleanly unless the user explicitly clicks Quit a second time.

Capture backend only starts, stops, reports unexpected exit, and reports capture mode plus a note. Policy lives in `recording`.
