# Security

## Secrets

- Store API keys and xAI OAuth refresh and access tokens with Electron `safeStorage` in `userData/secrets.bin`. If OS encryption is unavailable, the same file holds a marked plaintext fallback and main logs a warning. Still never `localStorage`.
- `userData/settings.json` holds the Voice default, the AI default, each provider’s selected model ids, and the cached model id lists from Test (`modelCache`). Those are not secrets.
- The renderer never receives long-lived provider API keys or OAuth tokens. Settings IPC returns provider ids, model ids, whether credentials exist, Live and Test results, and — only during device sign-in — the user code and verification URL. Credential checks, role probes, and model listing run in the main process. A failed model list does not return the response body.
- Redact secrets in logs. The rolling diagnostics logger (`userData/logs/main.log`, 2 MB × 3 files, `0o600` on POSIX) scrubs `Authorization` headers, `Bearer` tokens, JWTs, API keys, refresh/access tokens, OAuth query params (`code=`, `state=`), and never logs audio bytes, transcripts, or summaries. Diagnostics export (`diagnostics:export`) includes only app/OS metadata, capture backend status, a strict allowlist of non-secret settings, and the redacted log tail; `diagnostics:showInFolder` and `library:showInFolder` never accept raw filesystem paths from the renderer.
- Renderer Markdown summary and transcript search highlights render structured tokens strictly via Vue template interpolation (`{{ }}`) — never `v-html`.

## xAI device-code client

xAI sign-in uses the public device-code client id `b1a00492-073a-47ea-816f-4c329264a828`. There is no client secret, and the id is safe to commit. Refresh tokens and access tokens are still secrets. They live in `secrets.bin`, not in git. See [providers.md](providers.md).

## Electron hardening

- `contextIsolation: true`
- `nodeIntegration: false`
- `sandbox: true` on both the main window and calendar prompt window
- Narrow preload API (`window.meetrec`) with runtime IPC argument validation in main
- Strict `https:` allowlist for `shell.openExternal` (all `setWindowOpenHandler` calls deny popups and filter external URLs; OAuth links use the same helper)
- `will-navigate` locked to the app's own local renderer origin (dev server in dev, packaged `index.html` in production)
- `session.defaultSession.setPermissionRequestHandler` denies all permission requests by default
- Local renderer only with strict production CSP (no `localhost` in packaged builds; Vite HMR localhost allowance is dev-only). Do not load remote scripts.

## Calendar OAuth (Google and Microsoft)

Google Calendar, Microsoft Calendar, and the separate Drive / OneDrive consent use this flow. It is separate from the xAI device-code client. Do not reuse that client id.

Desktop public client: authorization code + PKCE (S256) + loopback. The system browser opens the provider page. That page never loads inside Electron. `state` must match. A mismatch stores nothing.

| Provider  | Redirect                                                         | Token host                                 |
| --------- | ---------------------------------------------------------------- | ------------------------------------------ |
| Google    | `http://127.0.0.1:<port>/callback`                               | `https://oauth2.googleapis.com/token`      |
| Microsoft | `http://localhost:<port>/callback` (socket stays on `127.0.0.1`) | `https://login.microsoftonline.com/common` |

Microsoft authority stays `common`. The tenant id is not stored. Registering the app is in [oauth-clients.md](oauth-clients.md).

Calendar connect scopes:

- Google: `openid`, `email`, `https://www.googleapis.com/auth/calendar.readonly`
- Microsoft: `openid`, `profile`, `email`, `offline_access`, `User.Read`, `Calendars.Read`

Upload is a second consent. It adds `https://www.googleapis.com/auth/drive.file` or `Files.ReadWrite.AppFolder`. It does not request full Drive or `Files.ReadWrite.All`. Deleting those uploaded copies uses the same tokens and the same scopes. The renderer sends a boolean on `library:delete` and never receives a token. Cloud errors use the same redaction as upload (`shortTokenError`).

Publisher client ids (and the optional Google client secret) come only from build/env: `MEETREC_GOOGLE_CLIENT_ID`, `MEETREC_GOOGLE_CLIENT_SECRET`, `MEETREC_MICROSOFT_CLIENT_ID`. Settings has no paste fields. See [oauth-clients.md](oauth-clients.md).

Where secrets live:

- `userData/secrets.bin` (safeStorage): one token set per connected Google account (`googleConnections`) and per connected Microsoft account (`microsoftConnections`, up to two). An older file with a single `googleOAuth` or `microsoftOAuth` object is read as one connection.
- `userData/calendar.json` (not a secret): upload toggles and the calendar ids the user checked. Calendar ids and account emails are not secrets. The renderer still never receives tokens.
- `userData/settings.json` (not a secret): Voice and AI defaults, default destination, the auto-record switch, the silence auto-stop switch and threshold, and `meetingSearch` (enabled, index after transcript, index after summary, idle catch-up). Those search switches are not secrets. `userData/calendar-state.json` stores dismissals and record opt-outs. Neither file holds tokens.
- qmd’s cache and the export markdown stay under userData (`qmd-home`, `qmd-export`). Query text and transcript text go to the local qmd process. After confirm, the model download is the qmd package’s own fetch (its default model host), not a MeetRec server. The renderer never receives a filesystem path to the models.

The renderer never receives tokens or the Google client secret. Status IPC returns account emails, connect errors, calendar ids and names, and upload flags. Token responses are redacted before they reach logs or thrown errors (`access_token`, `refresh_token`, `id_token`, `code`, `client_secret`).

Google Drive upload uses the first connected Google account whose token includes `drive.file`. OneDrive upload uses the first connected Microsoft account whose token includes `Files.ReadWrite.AppFolder`. Calendar connect can add a second Microsoft account. That does not add another OneDrive destination.

While Google’s consent screen is in Testing, refresh tokens expire after about 7 days. This app does not submit that screen for verification.

## Organization AI Proxy (`proxy/`)

The optional self-hostable organization proxy runs directly on Node 22 + `systemd` (Proxmox LXC first-class) with zero runtime npm dependencies:

- **Zero audio/transcript persistence:** Audio uploads, transcript responses, and chat prompts/responses stay strictly in memory (bounded by `MEETREC_PROXY_MAX_STT_BODY_BYTES` / `MEETREC_PROXY_MAX_CHAT_BODY_BYTES`) and are never written to disk, temp files, SQLite, or logs.
- **Server-side upstream credentials:** `MEETREC_PROXY_OPENAI_API_KEY`, `MEETREC_PROXY_XAI_API_KEY`, and `MEETREC_PROXY_OIDC_CLIENT_SECRET` stay strictly on the proxy host. Desktop clients receive only short-lived HS256 JWT access tokens and single-use rotating refresh tokens (stored as SHA-256 hashes in SQLite with replay family revocation).
- **Brokered OAuth 2.0 + PKCE (S256):** `/oauth/authorize` is per-IP rate-limited, caps outstanding `auth_requests`, and accepts only `client_id=meetrec-desktop` with canonical `http://127.0.0.1:<port>/callback` (`1024 <= port <= 65535`) redirect URIs. Callback verifies OIDC discovery issuer, JWKS ID token signatures, `nonce`, `email_verified === true` (or Entra `xms_edov` `true`/`1`), and configured domain (`MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS`, `MEETREC_PROXY_GOOGLE_HD`), tenant (`MEETREC_PROXY_ALLOWED_TENANT_ID`), or email (`MEETREC_PROXY_ALLOWED_EMAILS`) allowlists (fail-closed).
- **Client anti-SSRF & DNS-rebinding defense:** `validateProxyUrl()` requires origin-only `https://`, rejects userinfo, control chars, whitespace, fragments, path traversal, syntactic internal hosts (`localhost`, `*.localhost`, `*.local`, `*.internal`), and all private/loopback/link-local/CGNAT/ULA/multicast/reserved IPv4, IPv6, and IPv4-mapped IPv6 ranges. Every proxy HTTP call resolves via `dns.lookup(host, { all: true })`, verifies every returned IP is public, pins the validated IP onto the socket (`https.request` custom `lookup` + `servername` TLS SNI), rejects `301`/`302`/`303`/`307`/`308` redirects outright, and enforces same-origin on every discovery endpoint. Local `http://127.0.0.1` / `http://localhost` is allowed only when `isPackaged === false` and `MEETREC_ALLOW_INSECURE_LOCAL_PROXY=1` (hard-disabled in packaged builds). Optional read-only `managed.json` IT pre-configuration validates `proxyUrl` through the same gate.

## Consent

- A Recording indicator stays visible while capture is active.
- The person running the app tells other participants.
- There is no silent background recording.

## Reporting a vulnerability

Open a [GitHub issue](https://github.com/unkn0wn1/meetrec/issues). Leave out live API keys, refresh tokens, and recordings. The root [SECURITY.md](../SECURITY.md) points here.
