# Charity & Organization Staff Rollout Guide

This guide covers deploying **MeetRec** across a charity or organization (for example, Animal Aid Unlimited — `@animalaidunlimited.org`) so staff get one-click sign-in, reliable Windows dual-track capture, built-in local SQLite search, and automatic updates with zero API keys on staff laptops.

---

## 1. Deploy the Organization AI Proxy (`proxy/`) on Proxmox LXC

Plain **Node 22 LTS + `systemd`** on a Debian 12 / Ubuntu 24.04 Proxmox LXC is the first-class deployment path. The proxy has **zero runtime npm dependencies**, keeps all audio and transcripts strictly in memory (never written to disk), and stores only redacted auth/quota metadata in SQLite.

### 1.1 Provision LXC and install Node 22

- Unprivileged Debian 12 or Ubuntu 24.04 LXC: 1–2 vCPU, 512 MB–1 GB RAM, 4 GB disk.

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git gnupg
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version   # v22.13.0 or newer
```

### 1.2 Create service user, build `proxy/`, and install `systemd` unit

```bash
sudo useradd --system --home /nonexistent --shell /usr/sbin/nologin meetrec-proxy
sudo install -d -m 0755 -o root -g root /opt/meetrec-proxy
sudo install -d -m 0750 -o root -g meetrec-proxy /etc/meetrec-proxy
sudo install -d -m 0700 -o meetrec-proxy -g meetrec-proxy /var/lib/meetrec-proxy

git clone --depth 1 https://github.com/unkn0wn1/meetrec.git /tmp/meetrec-src
sudo cp -R /tmp/meetrec-src/proxy/. /opt/meetrec-proxy/
rm -rf /tmp/meetrec-src

cd /opt/meetrec-proxy
sudo npm ci
sudo npm run build
sudo npm prune --omit=dev

sudo cp /opt/meetrec-proxy/deploy/meetrec-proxy.service /etc/systemd/system/meetrec-proxy.service
```

### 1.3 Configure `/etc/meetrec-proxy/env`

Generate a strong signing secret (`openssl rand -hex 32`) and write `/etc/meetrec-proxy/env` (`chmod 0640`, `root:meetrec-proxy`):

```dotenv
# Public HTTPS URL and local bind address
MEETREC_PROXY_PUBLIC_BASE_URL=https://meetrec-ai.animalaidunlimited.org
MEETREC_PROXY_LISTEN_HOST=127.0.0.1
MEETREC_PROXY_LISTEN_PORT=8787
MEETREC_PROXY_ORG_NAME=Animal Aid Unlimited
MEETREC_PROXY_DATA_DIR=/var/lib/meetrec-proxy

# 32+ random bytes (openssl rand -hex 32)
MEETREC_PROXY_TOKEN_SIGNING_SECRET=<paste-64-hex-chars>
MEETREC_PROXY_ACCESS_TOKEN_TTL_SEC=1800
MEETREC_PROXY_REFRESH_TOKEN_TTL_DAYS=30

# Google Workspace Internal OAuth Web client (see Section 2)
MEETREC_PROXY_IDP_PRESET=google
MEETREC_PROXY_OIDC_CLIENT_ID=<google-web-client-id>.apps.googleusercontent.com
MEETREC_PROXY_OIDC_CLIENT_SECRET=<google-web-client-secret>
MEETREC_PROXY_GOOGLE_HD=animalaidunlimited.org
MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS=animalaidunlimited.org

# Upstream AI providers (openai | xai | gemini; keys never leave the proxy host)
MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER=openai
MEETREC_PROXY_UPSTREAM_AI_PROVIDER=openai
MEETREC_PROXY_OPENAI_API_KEY=sk-...
MEETREC_PROXY_OPENAI_VOICE_MODEL=gpt-4o-transcribe-diarize
MEETREC_PROXY_OPENAI_AI_MODEL=gpt-4.1-mini

# Or use native Google Gemini for diarized STT and/or summaries (no desktop app changes):
# MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER=gemini
# MEETREC_PROXY_UPSTREAM_AI_PROVIDER=gemini
# MEETREC_PROXY_GEMINI_API_KEY=AIza...
# MEETREC_PROXY_GEMINI_BASE_URL=https://generativelanguage.googleapis.com
# MEETREC_PROXY_GEMINI_VOICE_MODEL=gemini-4-neon
# MEETREC_PROXY_GEMINI_AI_MODEL=gemini-4-neon
# MEETREC_PROXY_GEMINI_VOICE_MODELS=gemini-transcribe-1,gemini-3.5-flash
# MEETREC_PROXY_GEMINI_AI_MODELS=gemini-3.5-flash

# Daily safety caps & rate limits
MEETREC_PROXY_USER_DAILY_STT_MINUTES=240
MEETREC_PROXY_USER_DAILY_CHAT_REQUESTS=100
MEETREC_PROXY_ORG_DAILY_REQUEST_LIMIT=2000
MEETREC_PROXY_USER_RATE_LIMIT_PER_MIN=30
MEETREC_PROXY_MAX_STT_BODY_BYTES=26214400
MEETREC_PROXY_MAX_CHAT_BODY_BYTES=4194304
```

Start and verify:

```bash
sudo chmod 0640 /etc/meetrec-proxy/env
sudo chown root:meetrec-proxy /etc/meetrec-proxy/env
sudo systemctl daemon-reload
sudo systemctl enable --now meetrec-proxy
sudo journalctl -u meetrec-proxy -n 50 --no-pager
```

### 1.4 Put nginx or Caddy in front (HTTPS + streaming timeouts)

Ready-to-use templates live in `proxy/deploy/Caddyfile.example` and `proxy/deploy/nginx.conf.example`.

- **Caddy** (automatic Let's Encrypt): set `request_body { max_size 30MB }`, `flush_interval -1`, and `read_timeout` / `response_header_timeout` / `write_timeout` to `240s`.
- **nginx**: set `client_max_body_size 30m;`, `proxy_request_buffering off;`, `proxy_buffering off;`, `proxy_read_timeout 240s;`, and omit `$args` from `access_log` so `/oauth/callback?code=...&state=...` is never logged.

Verify end-to-end discovery:

```bash
curl -fsS https://meetrec-ai.animalaidunlimited.org/.well-known/meetrec-proxy.json
```

---

## 2. Register an Internal Google Workspace OAuth App (No 7-Day Token Expiry)

> **Why Internal matters:** Google OAuth apps set to **External → Testing** expire every staff member's refresh token after **7 days**, forcing weekly re-sign-in. Setting the consent screen to **Internal** inside your Google Workspace organization (`@animalaidunlimited.org`) removes the 7-day Testing expiry completely and skips Google's public verification process — for **both** the AI proxy and Calendar/Drive sync.

1. In [Google Cloud Console](https://console.cloud.google.com/) (signed into a `@animalaidunlimited.org` Workspace admin account), create or open your project (e.g., `meetrec-prod`).
2. Enable **Google Calendar API** and **Google Drive API**.
3. Go to **APIs & Services → OAuth consent screen**:
   - Choose **Internal** (restricts sign-in strictly to `@animalaidunlimited.org` accounts; refresh tokens do not expire after 7 days).
   - App name: `MeetRec`.
   - Scopes: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/calendar.readonly`, `https://www.googleapis.com/auth/drive.file`.
4. Create **two** OAuth 2.0 Client IDs under **APIs & Services → Credentials**:
   - **Client A — Web application** (for the AI proxy on your Proxmox LXC):
     - Authorized redirect URI: `https://meetrec-ai.animalaidunlimited.org/oauth/callback`
     - Put this Client ID and Client Secret in `/etc/meetrec-proxy/env` (`MEETREC_PROXY_OIDC_CLIENT_ID` / `MEETREC_PROXY_OIDC_CLIENT_SECRET`).
   - **Client B — Desktop app** (for built-in Google Calendar & Google Drive upload in the desktop installer):
     - No fixed redirect URI needed; MeetRec uses PKCE + `http://127.0.0.1:<port>/callback`.
     - Put `MEETREC_GOOGLE_CLIENT_ID` (and `MEETREC_GOOGLE_CLIENT_SECRET` if Google requires it) into your release build environment / GitHub Actions secrets.

### Microsoft Entra ID (`xms_edov` verified-email note)

If your organization uses **Microsoft Entra ID** instead of Google Workspace for the AI proxy:

1. Register a single-tenant app with Web redirect URI `https://<proxy-host>/oauth/callback`, set `MEETREC_PROXY_IDP_PRESET=entra`, `MEETREC_PROXY_ALLOWED_TENANT_ID=<tenant-guid>`, and `MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS=<domain>`.
2. Under **App registrations → Token configuration → Add optional claim → ID**, enable **`email`** and **`xms_edov`** (Email Domain Owner Verified). The proxy rejects unverified emails by design (`email_verified === true` or `xms_edov === true` / `1`).

---

## 3. Deploy to Windows Staff Machines

### 3.1 Pre-configure `%PROGRAMDATA%\meetrec\managed.json` (zero-typing onboarding)

Place a read-only `managed.json` on each staff machine before or alongside installing MeetRec:

- **Windows:** `C:\ProgramData\meetrec\managed.json` (`%PROGRAMDATA%\meetrec\managed.json`)
- **Linux:** `/etc/meetrec/managed.json`
- **macOS:** `/Library/Application Support/meetrec/managed.json`

```json
{
  "proxyUrl": "https://meetrec-ai.animalaidunlimited.org",
  "orgName": "Animal Aid Unlimited",
  "lockProvider": true
}
```

- `proxyUrl` — must be an `https://` origin (validated by MeetRec's anti-SSRF rules).
- `orgName` — displayed directly on the onboarding button: **`Sign in with Animal Aid Unlimited`**.
- `lockProvider: true` — hides personal API key forms so staff never accidentally enter personal keys or get confused by provider settings.

PowerShell snippet (Intune, GPO startup script, or PDQ Deploy):

```powershell
$dir = Join-Path $env:PROGRAMDATA 'meetrec'
New-Item -ItemType Directory -Path $dir -Force | Out-Null
@'
{
  "proxyUrl": "https://meetrec-ai.animalaidunlimited.org",
  "orgName": "Animal Aid Unlimited",
  "lockProvider": true
}
'@ | Set-Content -Path (Join-Path $dir 'managed.json') -Encoding UTF8
```

### 3.2 Install the NSIS per-user setup (no admin rights needed)

Distribute `meetrec-<version>-setup.exe` from GitHub Releases (not `-portable.exe`, which cannot auto-update):

- **Per-user install (`perMachine: false`):** installs under `%LOCALAPPDATA%\Programs\meetrec` with **zero UAC / administrator prompt required**.
- **Built-in capture & search:** bundles the signed Rust WASAPI sidecar (`meetrec-capture.exe`), LGPL static `ffmpeg.exe`, and zero-setup SQLite FTS5 meeting search (no Node.js install, no 2 GB model download).
- **Automatic updates:** checks GitHub Releases on launch and every **12 hours** in the background. Active recordings are never interrupted; updates install only when the user clicks **Restart and install** while idle.

### 3.3 First-run Windows SmartScreen guidance for staff

Official `v*` tag releases are code-signed with **Azure Trusted Signing** (`CN=TechGlint, O=TechGlint, L=London, S=Greater London, C=GB`), including `meetrec-<version>-setup.exe` and `resources/capture/meetrec-capture.exe`.

For a new release, Microsoft Defender SmartScreen may still show **"Windows protected your PC"** on the first few installs until download reputation builds:

1. Click **More info**.
2. Verify the publisher reads **TechGlint**.
3. Click **Run anyway**.

Once installed, staff open MeetRec, click **Sign in with Animal Aid Unlimited**, approve Google Workspace sign-in in their browser, run the 5-second mic/speaker sound check, and they are ready to record.

### 3.4 Troubleshooting & IT support

If a staff member hits an issue (audio devices, cloud upload retry, or sign-in):

1. Open **Settings → Help → Save diagnostics file**.
2. Send the exported `.txt` bundle to IT. It contains only app/OS versions, redacted settings, and the redacted `main.log` tail — **never** recordings, transcripts, summaries, or OAuth tokens.
