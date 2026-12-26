# Architecture

## Processes (Electron)

```
┌─────────────────────┐     IPC (typed)      ┌──────────────────────┐
│  Renderer (Vue)      │ ◄──────────────────► │  Main process        │
│  Pinia, views        │                      │  Window, tray, library│
│  No provider secrets │                      │  Secrets store       │
└─────────────────────┘                      │  Provider HTTP       │
                                             │  Audio backend pick  │
                                             └──────────┬───────────┘
                                                        │
                                             ┌──────────▼───────────┐
                                             │  Capture backend     │
                                             │  win / mac / linux   │
                                             └──────────────────────┘
```

- **Renderer:** UI only. Pinia holds view state and calls `window.meetrec`. Provider HTTP stays in main.
- **Preload:** `contextBridge` exposes a narrow typed API (`window.meetrec.*`).
- **Main:** window and tray, start and stop capture, library files, settings and secrets, speech-to-text and summary HTTP (the library file is 96 kbps MP3 and transcribe uploads that file; a legacy WAV is still compressed to mono 16 kHz 48 kbps; a file over 24 MB is still split in a temp directory), Google and Microsoft calendar polls, the pre-meeting prompt, optional chunked Drive / OneDrive upload with bounded retry and persisted failure status, launch + periodic 12-hour update checks for packaged NSIS and AppImage builds, and built-in local SQLite FTS5 meeting search (`node:sqlite`).
- **Library job progress:** transcribe and summarize push `library:job-progress` to the calling window (`id`, `job`, `stage`, `startedAt`). The event may include `message`. `stage: null` clears the row. The renderer shows that text instead of the stage label, plus elapsed time. Multi-piece transcribe uses it for `Uploading chunk i of n` and `Waiting for model (chunk i of n)`; hierarchical long-meeting summarization uses it for `Summarizing section i of n` and `Synthesizing final minutes`. There is still no percent.
- **Capture backends:** one interface, three implementations selected by `process.platform`. The macOS implementation rejects; `RecordingStatus.captureSupported` is false so the UI disables Start.

## Domains (keep separate)

| Domain        | Owns                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `recording`   | Folder layout, library scan, background WAV→MP3 migration, permanent local delete, start/stop lifecycle, optional silence auto-stop |
| `capture`     | OS audio backends only                                                                                                              |
| `transcript`  | STT document, diarization labels, speaker rename                                                                                    |
| `minutes`     | Summary prompt and `summary.md`                                                                                                     |
| `providers`   | xAI, OpenAI, and `org-proxy` speech/chat, SSRF-hardened proxy HTTP/discovery (no UI widgets)                                        |
| `oauth`       | Shared PKCE (S256) and `127.0.0.1` loopback callback server used by Calendar and `org-proxy`                                        |
| `settings`    | Voice default, AI default, secret bag, device-code session, `org-proxy` auth controller, optional read-only `managed.json`          |
| `calendar`    | OAuth, 14-day poll of selected calendars, opt-out, prompt or auto-record, arm, grace stop                                           |
| `cloud`       | Optional chunked upload with bounded retry, persisted status/errors, and optional trash/recycle of stored file ids                  |
| `updater`     | GitHub Releases check (launch + periodic 12h), download snapshot, quit-to-install only while idle                                   |
| `search`      | Built-in SQLite FTS5 index (`node:sqlite`, WAL, `0o600`) across titles, speakers, transcripts, and summaries                        |
| `diagnostics` | Rolling redacted file logger (`userData/logs/main.log`, 2 MB × 3, `0o600`) and zero-secret IT diagnostics export bundle             |

One domain, one folder. Cross-domain calls go through small facades or IPC handlers.

## Data artifacts (local)

One folder per recording (see [recorder-ui.md](recorder-ui.md)), under Electron `userData`:

- `recordings/<id>/audio.mp3` — durable library audio. Start records rolling 10-second 96 kbps MP3 segments under `recordings/<id>/segments/seg-%05d.mp3` alongside an atomic `recordings/<id>/session.json` journal (updated on a periodic heartbeat). Stop waits for ffmpeg `q\n` flush, enters `'finalizing'`, stream-copy concatenates segments atomically (`audio.mp3.tmp` → `audio.mp3`, or atomic copy+rename for a single segment), probes real audio duration, commits `meta.json`, and only then removes `session.json` and `segments/`. Startup crash recovery finalizes any interrupted `session.json` or orphaned `segments/` folders and notifies the Library UI. Legacy flat or unencoded WAVs still migrate in a deduplicated background job that skips the active recording and any folder with an active `session.json`. Every stop path (IPC, tray, calendar, silence auto-stop, `powerMonitor`, and quit guard) runs through the unified `stopRecording` helper so `afterSaved` hooks (cloud upload and migration) always run.
- `recordings/<id>/meta.json`
- `recordings/<id>/transcript.json`
- `recordings/<id>/summary.md`
- `userData/search-index.sqlite` — built-in SQLite FTS5 index (WAL mode, `0o600` on POSIX) indexing `recordingId`, `title`, `createdAt`, speaker names, `summary.md`, and `transcript.json` turns with `startMs` jump metadata. `audio.mp3` is not indexed. Updated automatically on recording save, transcription, summary, speaker rename, and delete.
- `settings.json` and `secrets.bin` beside the recordings directory (see [security.md](security.md)). `settings.json` also stores the default destination, the auto-record switch, the silence auto-stop switch and threshold, capture device preferences, `org-proxy` discovery metadata, `onboardingCompleted`, `showConsentReminder` (default `true`), and `trayNoticeShown` (default `false`).
- `userData/logs/main.log` (+ rotated `main.log.1`, `main.log.2`) — operational diagnostics log written with `0o600` permissions on POSIX and strict secret/content redaction.
- `calendar.json` (upload toggles and selected calendar ids) and `calendar-state.json` (dismiss, notify, occurrence and series opt-out, arm, linked stop). `secrets.bin` stores Google connections (`googleConnections`, up to five) and Microsoft connections (`microsoftConnections`, up to two). A file that still has a single `googleOAuth` or `microsoftOAuth` token is read as one connection.
- Occurrence keys for newly fetched events include the account and calendar (`google:v2:…` or `microsoft:v2:<account>:…`). Older Microsoft keys without an account id still parse. Older keys in `calendar-state.json` are left as they are and will not match those events. The existing time prune drops them once the event is in the past.
- `meta.json` `calendar` field: provider, occurrence, title, times, and invitee names and emails for a recording started from an event. Optional `uploads` records Drive file ids and OneDrive item ids; `cloudStatus` (`uploaded` | `uploading` | `failed`), `cloudError` (sanitized plain-English message), and `cloudProvider` persist upload state so failed uploads display a retry badge in Library and Recording Detail. When delete confirm includes cloud copies, those file ids are trashed on Drive or recycled on OneDrive before the local folder is removed. A failed cloud delete leaves the folder in place.

Playback streams audio through the `meetrec://` protocol with HTTP `206 Partial Content` Range support (`Accept-Ranges: bytes`) and a strict filename allowlist (`audio.mp3` / `audio.wav`). The renderer does not read those files itself.
