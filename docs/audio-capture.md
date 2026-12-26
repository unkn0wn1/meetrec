# Audio capture

## Interface (main)

```ts
export interface AudioCapture {
  start(opts: {
    outPath: string
    sampleRate?: number
    segmentTimeSec?: number
    micOnly?: boolean
    micId?: string | null
    renderId?: string | null
    onSilenceEvent?: (event: CaptureSilenceEvent) => void
    onLevels?: (event: CaptureLevelsEvent) => void
    onWarning?: (message: string) => void
    onDeviceChanged?: (event: { role: 'mic' | 'render'; name: string }) => void
    onUnexpectedExit?: (event: CaptureExitEvent) => void
  }): Promise<{
    captureMode: 'mix' | 'mic-only'
    audioChannels?: 'dual-track' | 'mix' | 'mic-only'
    silenceSource?: 'silencedetect' | 'levels'
    note: string | null
    pid?: number | null
  }>
  stop(): Promise<{
    outPath: string
    durationMs: number
    captureMode: 'mix' | 'mic-only'
    audioChannels?: 'dual-track' | 'mix' | 'mic-only'
    note: string | null
  }>
}
```

Pick implementation once at startup from `process.platform`. Device listing (`listCaptureDevices`) and live level probing (`startAudioProbe` / `stopAudioProbe`) follow the same platform split.

`RecordingStatus.captureSupported` is false on darwin (and unknown platforms). The Record tab and calendar prompt disable Start / Auto-arm and show `unsupportedReason`.

## Backends

| OS      | Approach                                                                                                                                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows | Native Rust WASAPI sidecar (`meetrec-capture.exe`) piped into pinned `ffmpeg` (`-f s16le -ar 48000 -ac 2 -i pipe:0 -c:a libmp3lame -b:a 128k -joint_stereo 0` rolling 10s MP3 segments). DirectShow and Stereo Mix are retired.           |
| macOS   | Not implemented. Start is disabled in the Record UI and calendar prompt. `MacosCapture` / `assertCaptureSupported` reject with a clear message. Phased plan: [mac-system-audio-plan.md](mac-system-audio-plan.md).                        |
| Linux   | ffmpeg `pulse` input: verified mic + `<default sink>.monitor` (`amix=...:normalize=0`), `astats` live level metering, and rolling 10-second 96 kbps MP3 segments (`segments/seg-%05d.mp3`). Falls back cleanly to mic-only if no monitor. |

## Mix, Dual-Track & Segmented Capture

Encode **live** with `libmp3lame` into rolling 10-second self-framing MP3 segments (`-f segment -segment_time 10 -reset_timestamps 1 -segment_format mp3`) under `recordings/<id>/segments/seg-%05d.mp3`:

- **Windows (`audioChannels: 'dual-track'`):** `meetrec-capture.exe --pcm-stdout --dual-track` streams 48 kHz `s16le` stereo PCM (`L` = local microphone, `R` = system render loopback) into `ffmpeg` with `-b:a 128k -joint_stereo 0` so left and right channels stay strictly separated with zero mid/side crosstalk. When `meta.json` records `audioChannels: 'dual-track'`, STT splits L and R into two 16 kHz mono 48 kbps MP3 streams (`channelsplit`), skips any track with near-zero energy, transcribes Left as canonical speaker `"You"` and Right with remote diarization (`Speaker 1`, `Speaker 2`, …), and stitches both tracks chronologically.
- **Linux (`audioChannels: 'mix'` or `'mic-only'`):** ffmpeg records verified Pulse sources with `amix=inputs=2:duration=longest:dropout_transition=0:normalize=0` (preventing -6 dB volume halving) plus `astats` / `ametadata@mic` & `ametadata@sys` live level reporting at ~10 Hz and `silencedetect=n=-45dB:d=2`.
- While recording, `recordings/<id>/session.json` is written atomically (`session.json.tmp` → `session.json`) with `audioChannels` and updated on a periodic heartbeat (`lastSeenAt`).
- On Stop, Windows writes `q\n` to sidecar stdin (closing PCM stdout cleanly so ffmpeg flushes its active MP3 segment naturally), and Linux writes `q\n` to ffmpeg stdin. Both enforce bounded kill fallbacks so no child processes leak. The recording domain then enters `'finalizing'`, concatenates non-empty segments with zero re-encoding (`audio.mp3.tmp` → atomic rename to `audio.mp3`), probes real duration, commits `meta.json`, and removes `session.json` and `segments/`.
- On startup, crash recovery finalizes any leftover `session.json` or orphaned `segments/` folders without `audio.mp3`, marks `meta.json` with `recovered: true`, cleans up empty broken folders, and notifies Library.

## Native Windows WASAPI sidecar (`native/win-capture/`)

`native/win-capture/` builds `meetrec-capture.exe` using native Windows WASAPI (`IMMDeviceEnumerator`, `IAudioClient`, `AUDCLNT_STREAMFLAGS_LOOPBACK`, and `IMMNotificationClient` default-device hot-swap) with a pure-Rust resampler and synchronized dual-track mixer.

- Packaged Windows builds ship `resources/capture/meetrec-capture.exe` (signed with Azure Trusted Signing via `scripts/after-pack.mjs` on tag releases).
- Development resolves `MEETREC_CAPTURE_PATH`, then `resources/capture/meetrec-capture.exe`, then `native/win-capture/target/release/meetrec-capture.exe` (or `debug`).
- Emits line-buffered JSONL telemetry on `stderr` (`started`, `levels`, `device_changed`, `warning`, `error`, `stopped`). Both sidecar and ffmpeg child exits are monitored; an unexpected exit of either triggers salvage and alerts the UI.
- Supports `--list-devices` (for the device picker) and `--probe-only` (for idle VU metering and onboarding).

## ffmpeg binary

Packaged Linux and Windows apps use `resources/ffmpeg/ffmpeg` (`ffmpeg.exe` on Windows). `npm run dev` uses `ffmpeg` on `PATH`. If neither is available, start throws. The shipped build is the pinned BtbN LGPL-static binary in [packaging.md](packaging.md).

## Stop helpers & live monitoring (recording domain, not capture)

- Manual Stop (shipped)
- Calendar overtime notice at event end plus 2 minutes, only for a recording started from that event (**Stop & Save** or **Keep Recording (+15 min)**).
- Near-silence auto-stop when **Stop recording after sustained silence** is on (default off, 30–600 seconds, default 120). On Windows, live sidecar RMS telemetry drives the silence watch directly; on Linux, FFmpeg's `silencedetect=n=-45dB:d=2` remains active.
- Live throttled (~10 Hz) `IPC.recordingLevels` events power the Recording Bar's `"You"` and `"Meeting"` VU meters and inline silence warnings (15 s mic / 60 s meeting).
- Unexpected mid-meeting exit monitoring: if the sidecar or ffmpeg exits unexpectedly while recording, the controller transitions cleanly out of recording, terminates the surviving process, salvages surviving MP3 segments, and alerts the UI and tray.
- OS lifecycle stops (`suspend`, `shutdown`, `query-session-end` / `session-end`, `before-quit`) flush and save an active recording via the unified stop path before exiting.
