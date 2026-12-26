# Folder structure

```
meetrec/
  docs/                 # this set
  electron/
    main/               # app entry, windows, tray, IPC
    preload/            # contextBridge API
    shared/             # IPC contract types (no Electron runtime)
    capture/            # platform backends + types
      types.ts
      index.ts          # pick backend
      windows.ts
      macos.ts
      linux.ts
    domains/            # main-side domain modules (small files)
      recording/        # session status, folder layout, library scan, silence auto-stop
      calendar/         # OAuth, multi-account Google slots, calendar selection, poll, schedule, opt-out
      cloud/            # Drive and OneDrive upload and optional delete
      transcript/       # STT document + diarization segments
      minutes/          # summary markdown
      providers/        # xAI + OpenAI STT/chat, OAuth helpers (main only)
      settings/         # Voice and AI defaults, secret bag, device-code session
      search/           # built-in SQLite FTS5 meeting search (node:sqlite)
      updater/          # GitHub Releases feed policy, 12h periodic checks, update snapshot
  src/                  # renderer (Vue) — electron-vite renderer root
    main.ts
    App.vue
    index.html
    router/
    stores/             # Pinia — one store per UI concern
    views/
    components/         # small, presentational + shadcn-vue ui/
    composables/        # thin wrappers over window.meetrec
    styles/
  scripts/              # guard-file-size, fetch-ffmpeg
  native/
    win-capture/        # standalone Rust WASAPI loopback + mic sidecar (meetrec-capture.exe)
  proxy/                # self-hostable zero-persistence org AI proxy (Node 22 + systemd)
    src/                # OIDC broker, HS256 JWT / rotating refresh tokens, SQLite quotas, OpenAI/xAI relay
    deploy/             # systemd unit, env.example, nginx & Caddy configs, Proxmox LXC guide
  vendor/ffmpeg/        # gitignored BtbN binaries fetched before packaging
  electron-builder.yml  # installer targets (NSIS, portable, AppImage)
  build/                # icon.png, icon.ico, tray-icon.png (+ svg sources)
  dist/                 # installer output, gitignored
  out/                  # electron-vite compile output, gitignored
  package.json
```

Rules:

- Prefer many small files over one large module.
- `capture/*` must not import Vue or Pinia.
- Renderer must not import `electron` or Node `fs` directly.
