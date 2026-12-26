# Agent notes — meetrec

Desktop meeting recorder. Linux capture plus a local library, transcript, and summary. Do not deploy. Do not delete `docs/`.

## Stack (locked)

- Electron via electron-vite. Vue **3.5.x** `<script setup>`. No Vue 3.6, Vapor, Capacitor, or Ionic.
- shadcn-vue + Tailwind. Pinia setup stores. npm.
- Secrets and provider HTTP stay in the main process. The renderer talks through `window.meetrec`.
- Linux first. Windows capture uses the native Rust WASAPI sidecar (`native/win-capture/` → `meetrec-capture.exe`) piped into pinned ffmpeg (`-joint_stereo 0` dual-track MP3). macOS capture is still a stub; the UI disables Start and shows why (`captureSupported` / `unsupportedReason`).
- Artifacts are local files. Optional Google Drive and OneDrive app-folder upload is off by default (uses bounded chunked reads with transient retry and persists upload failure state in `meta.json`). Built-in meeting search uses Node 22 / Electron 35's local `node:sqlite` FTS5 index (`userData/search-index.sqlite`, `0o600` on POSIX).
- Google and Microsoft calendar polling, the pre-meeting prompt, token HTTP, and cloud upload stay in the main process.
- Installers use electron-builder. A `v*` tag release signs the Windows NSIS and portable exes (and `meetrec-capture.exe` via `scripts/after-pack.mjs`) with Azure Trusted Signing (`win.azureSignOptions`) when `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET` are present. Ad-hoc `package.yml` builds and local `dist:win` stay unsigned. The Linux AppImage stays unsigned. SmartScreen reputation still builds over time. Installers ship BtbN LGPL static ffmpeg under `resources/ffmpeg/` (fetched from `latest` + verified against `checksums.sha256` or `MEETREC_FFMPEG_SHA256`). `npm run dev` uses `ffmpeg` on PATH when that file is absent. Packaged NSIS and AppImage update from public GitHub Releases on launch and every 12 hours (deferred while recording, cleared on `will-quit`). The Windows portable exe is a manual download. Dev builds do not check. See `docs/packaging.md` and `docs/charity-rollout.md`.

## Process boundary

- Renderer (`src/`) must not import `electron` or Node `fs`.
- Capture (`electron/capture/`) must not import Vue or Pinia.
- IPC names live in `electron/shared/ipc-contract.ts`. Do not invent ad-hoc channel strings.
- Transcribe uses the Voice default and its speech model. Summary uses the AI default and its chat model.
- Logic placement: main domains for product/IO; Pinia for shared UI session state; composables/`src/lib` for reusable view helpers; thin SFCs. See `docs/coding-guidelines.md`.

## Quality gates

Fix the failure. Do not disable Husky, raise the file-size limit, or skip typecheck to land a change.

| Check                           | When                               |
| ------------------------------- | ---------------------------------- |
| `guard:file-size` (400 lines)   | pre-commit                         |
| lint-staged (Prettier + ESLint) | pre-commit                         |
| `typecheck`                     | pre-commit                         |
| `test` (Vitest)                 | pre-push                           |
| `format:check`, `lint:check`    | before you call the work done      |
| CI (Ubuntu, Node 22)            | pull requests and pushes to `main` |

`.github/workflows/ci.yml` runs `npm ci`, typecheck, `lint:check`, `format:check`, `guard:file-size`, `test`, `proxy/` (`npm --prefix proxy ci`, `typecheck`, `build`, `test`), and `cargo test --manifest-path native/win-capture/Cargo.toml` on Ubuntu, plus a `win-capture` Windows job (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo build --release`). Tag `v*` runs `.github/workflows/release.yml` (GitHub Release with installers). `.github/workflows/package.yml` is manual ad-hoc artifacts only.

Direct commits and pushes to `main` are blocked. Override only for an emergency: `ALLOW_MAIN_COMMIT=1` / `ALLOW_MAIN_PUSH=1`.

## Capture

Linux records with ffmpeg against Pulse (PipeWire). Prefer a mix of the selected/default mic and verified `<default sink>.monitor` (`amix=...:normalize=0`) with `astats` live level metering and `silencedetect`. If the monitor is missing or unverified in Pulse sources, fall back cleanly to mic-only with a user-facing note (no TODO). Capture uses the packaged binary under `process.resourcesPath/ffmpeg` when it is there, and `ffmpeg` on PATH otherwise.

Windows records with the native Rust WASAPI sidecar (`resources/capture/meetrec-capture.exe` in packaged builds, `native/win-capture/target/release/meetrec-capture.exe` or `MEETREC_CAPTURE_PATH` in dev) piped directly into pinned `ffmpeg` (`-f s16le -ar 48000 -ac 2 -i pipe:0 -c:a libmp3lame -b:a 128k -joint_stereo 0` rolling 10s segments, `audioChannels: 'dual-track'`). DirectShow and Stereo Mix are retired. Dual-track recordings split L (`"You"`) and R (diarized remote `Speaker 1`, `Speaker 2`, …) during STT and stitch chronologically. Live Windows smoke is manual.

A recording is not done until Start writes rolling 10-second MP3 segments under `recordings/<id>/segments/seg-%05d.mp3` with an atomic `recordings/<id>/session.json` journal, and Stop leaves a playable `audio.mp3` (via atomic stream-copy concat or single-segment copy), commits `meta.json` with real probed duration, and removes `session.json` and `segments/`. Startup crash recovery finalizes leftover `session.json` or orphaned `segments/` folders and notifies Library. Older flat `*.wav` and unencoded WAV files still migrate in a deduplicated background job that skips the active recording and any folder with an active `session.json` (never synchronously blocking Library IPC). Transcription and summary HTTP stay in main.

## Docs

Before you start a branch, read the relevant files under `docs/` (and this file) so you match locked stack, capture, packaging, and gates.

When you finish a branch — before you open or update the PR — check the docs again and update anything that drifted: architecture, capture, providers, packaging, quality gates, getting started, README, CONTRIBUTING, or this file. Do not leave “we’ll document it later.” Keep files short. Style follows the product docs already in this repo, not an Angular SPA.

## Linux Electron sandbox

`npm run dev` uses `--no-sandbox`. Prefer that for daily work; see README for setuid chrome-sandbox setup.
