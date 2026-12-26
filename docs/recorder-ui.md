# Recorder UI

## Shell

- The app opens on **Library** (the list of past recordings).
- Top-level modes: **Library**, **Record**, **Calendar**, and **Settings**. Calendar stays disabled until Google or Microsoft calendar is connected. The tooltip is "Connect a calendar in Settings".
- The header also has a search control on Library, Record, Calendar, Settings, and Recording detail. It stays disabled until Meeting search is on and the models are ready. While it is off, the tooltip is "Turn on Meeting search in Settings". While models download, the control shows a spinner and the file name and size. A ready click opens a search dialog. A hit closes the dialog and opens that recording. The calendar prompt does not show the control.
- Library, Record, Calendar, Settings, and Recording detail share one centered column, `max-w-3xl` (48rem), with horizontal padding `px-6`, through `AppShell`.
- Record’s 56px single-row **Recording Bar** sits in a `max-w-2xl` block under the header: red recording dot + `HH:MM:SS` tabular timer (`01:12:45`), stacked **`You`** and **`Meeting`** VU meters (`120px × 6px`, green fill on grey track, no dB/peak numbers), a device picker button (mic icon + chevron) opening a popover with **`Microphone`** and **`Meeting sound from`** selects (defaulting to `Same as Windows (<device>)` / `Same as Linux (<device>)`, persisted in `settings.json`), and **Start / Stop** on the right. An inline non-blocking blue-grey consent reminder strip (`"Recording. Let everyone know, and stop if anyone objects."` + **Got it**) is tracked globally per recording ID in `recordingSession` and rendered via `AppShell` (or directly under the Recording Bar on Record) so it appears on every recording start (Record button, Tray, Calendar prompt, or auto-record) regardless of active route, auto-dismisses after 20 s, and stays dismissed across navigation for that same recording (toggled only in **Settings → General**, default on). Inline non-blocking silence warnings appear under the bar if the mic stays near zero for 15 s (turning `"You"` amber with a **Choose microphone** link) or meeting audio stays near zero for 60 s in mix/dual-track mode, clearing immediately on signal.
  On macOS, Start stays disabled and the panel shows that capture is not available in this build (Linux / Windows only until ScreenCaptureKit ships). The calendar prompt disables Start recording and Auto-arm the same way.
- The main window opens at 960×720. Navigation does not resize it. There is no minimum width; below 48rem the column shrinks with the window.
- The calendar prompt (`#/calendar-prompt`, 420×400) is not in this shell. It also does not show the update banner. When a calendar start records microphone only, that window stays open and shows the capture note. Close does not stop the recording. A manual Record start does not open the prompt; the Record tab shows the note there.
- When an update is ready, AppShell shows a banner above the page. During a recording the banner says to restart after recording and does not offer quit. While idle it offers Restart and install.
- **Calendar** (`#/calendar`) lists timed events for the next 14 days from every checked Google or Microsoft calendar. Each row shows title, time, provider, the account email when meetrec has one, and **Record with meetrec** (on by default). Unchecking a repeating event asks for this occurrence or the entire series.
- The AppShell header shows the mic-on-gradient tile plus a Meet**Rec** wordmark (Rec uses the marketing cyan→violet→pink gradient).
- Theme is always dark: ink-800 page shell (`#111527`), glass panels (`rounded-2xl border-white/10 bg-white/[0.03] backdrop-blur-xl` via `.glass`), solid cyan primary buttons (no purple), cyan-tinted accent/hover, white/10 borders — aligned with [meetrec.dev](https://meetrec.dev). Tokens and `.glass` live in `src/styles/globals.css`. Prefer `bg-background`, `text-muted-foreground`, `.glass`, etc. over one-off hex. Wordmark Rec may keep cyan→violet→pink; buttons must not.
- A tray icon is available (same gradient tile, filled mic for 16×16 readability). Opening the app focuses Library. The very first time the user closes the window (`X`) to hide to tray, meetrec posts a one-time OS notification (`"MeetRec is still running. Find it in the system tray by the clock."`) and persists `trayNoticeShown` in `settings.json`.
- About 10 minutes before a timed event that is still set to record, the tray adds **Start: {title}**, **Auto-arm (T−1 min)**, and **Dismiss**. While one is armed, it shows **Armed: {title}** and **Cancel auto-arm**. While recording, it shows **Stop recording**.
- The same Start, Dismiss, and Auto-arm actions appear in a small always-on-top prompt window (`#/calendar-prompt`). Auto-arm’s label says it starts one minute before. That route is not in the mode nav.
- **General → Enable auto-record for selected meetings** replaces that prompt with a notification ("recording will start 1 minute before") and starts the recording at T−1. Opted-out events stay quiet. If that start is microphone only, the prompt opens with the capture note.

## Library

- Rows show title or date, duration, and whether Transcript and Summary are missing or ready. A **Drive** or **OneDrive** badge appears when that recording’s `meta.json` has an upload file id. Local files stay the copy of record. A recording started from a calendar event uses the event title.
- When startup crash recovery salvages one or more interrupted recordings from a previous session, Library shows a dismissible notice above the list.
- Click a row to open **Recording detail** in the same window.
- When meeting search is on, a row can show a search icon beside delete: a spinner while indexing, a check when the transcript is in the index, or an alert that retries that row. The icon is hidden when search is off.

## Recording detail

**Header (always visible):**

- Title and started-at
- Duration (from the file or `meta.json`)
- Speakers: count plus editable names (empty until diarization or you type them). A calendar-linked meeting also lists its invitees; choosing one fills that speaker’s name, and Save writes it.
- Topic: filled after the summary; placeholder before
- Capture: "Mic + system audio" or "Microphone only". A microphone-only take keeps its note here after Stop.

**Delete:**

- Detail view and each library row confirm before anything is removed. The checkbox **Also remove uploaded Drive / OneDrive copies** starts off.
- Unchecked, delete removes the local `recordings/<id>/` folder (audio, transcript, summary, meta) and leaves uploaded copies. Checked, meetrec trashes the stored Drive file ids and recycles the stored OneDrive item ids first. If that fails, the local folder stays and the error names what failed. An in-progress recording cannot be deleted until Stop. There is no local recycle bin.

**Left rail:**

1. **Playback** — play, pause, stop, and a scrubber. The clocks follow the playhead while playing and while dragging. Dragging the scrubber seeks without starting playback. A transcript bubble switches to this pane, seeks to that segment’s start, and plays. A search hit uses that same seek. A recording with no audio file opens on the transcript instead.
2. **Transcript** — virtualized list for long (2–3 h) meetings with speaker name and clickable `HH:MM:SS` timestamp buttons that seek Playback, plus an in-meeting search bar (`"Search this meeting"`, focused via `Ctrl+F`/`Cmd+F`) with match counter (`"3 of 41"` / `"0 matches"`), Up/Down & Enter/Shift+Enter navigation, and safe yellow substring highlights (zero `v-html`). Full text sits under a collapsed **Full text** disclosure. A missing transcript shows **Transcribe**.
3. **Summary** — sticky 40px action bar (**Copy summary**, **Copy transcript**, **Save as file**, **Show in folder**) above a safe structured Markdown renderer (zero `v-html`) with `68ch` measure, `15px/1.6` body copy, muted uppercase `H2` headings, and action-item checklists (task, bold owner, muted due date), or **Generate summary** when it is missing (requires a transcript)

While Transcribe or Generate summary runs, the detail view shows a spinner, the current stage, and elapsed time (`mm:ss`). The button stays disabled. The row clears when the call finishes or fails. The error line is unchanged.

Order of work: record, optionally rename speakers, transcribe, then summarize. **Upload to Google Drive** and **Upload to OneDrive** copy the files that exist. They stay disabled until that provider's upload consent is granted under **Settings → Calendars**. Auto-upload after Stop, Transcribe, and Generate summary follows **Settings → General → Default destination**, and only if that provider’s upload checkbox and scope are on.

## Settings

Left rail: **General**, **Providers**, **Calendars**, **Help**.

- **General** shows the app version, Check for updates, an update status line, and Restart and install when an update is ready and recording is idle. A shell banner stays up while a recording is in progress and an update is ready. General also shows the default destination (local, or an enabled Drive / OneDrive), auto-record for selected meetings, **Stop recording after sustained silence** (off by default, with **Silence threshold** in seconds disabled until checked), **Show recording consent reminder** (on by default), and **Meeting search (local)** (off until the person confirms the download). The confirm step states the about 2 GB download, CPU use, and about 16 GB of RAM. After it is on, General shows index-after-transcript, index-after-summary, and idle catch-up, plus Index all and Rebuild. Rebuild asks first. The markdown export and the models live under userData, outside `recordings/<id>/`.
- **Providers** is the Voice and AI cards.
- **Calendars** is Connect / Disconnect and the upload checkboxes.
- **Help** shows **"Something not working?"** with **Save diagnostics file** (exports a redacted diagnostics report containing app/OS metadata, redacted settings, and tail of `main.log`, with zero recordings, transcripts, or secrets) and **Show in folder** after saving.

## Per-recording folder

Under Electron `userData` (on Linux, `~/.config/meetrec`):

```
recordings/<id>/
  meta.json          # id, startedAt, endedAt, durationMs, speakers[], topic?, audioChannels?, recovered?, paths
  audio.mp3          # durable audio after Stop (stream-copied from segments)
  segments/          # rolling 10s MP3 segments (removed after audio.mp3 + meta.json commit)
  session.json       # atomic active-session journal (removed after audio.mp3 + meta.json commit)
  transcript.json    # STT result and diarization segments
  summary.md         # minutes and actions
  search.json        # optional; pending, indexed, or error after meeting search
```

Legacy `audio.wav` files and older flat `*.wav` files migrate to `audio.mp3` in a deduplicated background job that skips the active recording and any folder containing an active `session.json`. A failed legacy encode leaves the WAV, and the recording still lists.

## Providers (main process only)

One Voice default and one AI default (see [providers.md](providers.md)):

- **Transcribe** uses the Voice default and its speech model, after that card’s Live check.
- **Generate summary** uses the AI default and its chat model, after that card’s Live check.
- **xAI sign-in** or **xAI API key** — before a catalog is stored, speech uses xAI Voice Transcribe 2.0 (`diarize=true`) and summary uses Grok chat. Settings pickers fill after Test (see [providers.md](providers.md)).
- **OpenAI API key** — before a catalog is stored, speech uses `gpt-4o-transcribe-diarize` and summary uses `gpt-4.1-mini`.

Keys and OAuth tokens come from Settings (`safeStorage` in userData). `XAI_API_KEY` and `OPENAI_API_KEY` apply to that provider when Settings has no saved key. The renderer never holds them.
