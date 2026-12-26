# MeetRec Organization AI Proxy — Deployment Guide

Plain **Node 22 LTS + `systemd`** on a Debian/Ubuntu **Proxmox LXC** (or any Linux VM) is the **first-class supported deployment path**. No Docker daemon, Python, or C++ compiler toolchain is required.

The proxy has **zero runtime npm dependencies** and uses Node 22's built-in `node:sqlite` (`DatabaseSync`), `node:crypto`, and `fetch`/`FormData` APIs.

## Security & Zero-Persistence Guarantees

- **Zero audio or transcript persistence:** Uploaded audio, multipart payloads, transcript responses, and chat prompts/responses are handled strictly in memory and forwarded directly to OpenAI, xAI, or Google Gemini. For Gemini uploads larger than 14 MiB that use the temporary resumable Files API, the remote file is unconditionally deleted in a `finally` block right after transcription. Nothing is written to local disk, temp files, SQLite, or logs.
- **Metadata-only SQLite:** `/var/lib/meetrec-proxy/meetrec-proxy.sqlite` stores only transient OAuth PKCE states, short-lived hashed auth codes, active sessions, SHA-256 hashed rotating refresh tokens, and redacted usage counters (`userId`, `route`, `provider`, `model`, `statusCode`, `latencyMs`, `requestBytes`, `estimatedUnits`).
- **Server-side upstream keys:** `MEETREC_PROXY_OPENAI_API_KEY`, `MEETREC_PROXY_XAI_API_KEY`, `MEETREC_PROXY_GEMINI_API_KEY`, and `MEETREC_PROXY_OIDC_CLIENT_SECRET` never leave the server. Gemini requests authenticate exclusively with the `x-goog-api-key` header (never `?key=` query strings). Desktop clients receive only short-lived HS256 JWT access tokens and rotating single-use refresh tokens.
- **Strict loopback redirect allowlist:** `/oauth/authorize` accepts only `http://127.0.0.1:<port>/callback` (unprivileged port `1024..65535`) for `client_id=meetrec-desktop` with PKCE `S256`.

---

## First-Class Path: Proxmox LXC (Debian 12 / Ubuntu 24.04) + Node 22 + `systemd`

### 1. Provision an LXC container

- Debian 12 (Bookworm) or Ubuntu 24.04 LTS unprivileged LXC
- 1–2 vCPU, 512 MB–1 GB RAM, 4 GB disk is plenty

### 2. Install Node 22 LTS and git

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git gnupg
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version   # must be v22.13.0 or newer
```

### 3. Create dedicated service user and directories

```bash
sudo useradd --system --home /nonexistent --shell /usr/sbin/nologin meetrec-proxy
sudo install -d -m 0755 -o root -g root /opt/meetrec-proxy
sudo install -d -m 0750 -o root -g meetrec-proxy /etc/meetrec-proxy
sudo install -d -m 0700 -o meetrec-proxy -g meetrec-proxy /var/lib/meetrec-proxy
```

### 4. Clone and build `proxy/`

```bash
git clone --depth 1 https://github.com/unkn0wn1/meetrec.git /tmp/meetrec-src
sudo cp -R /tmp/meetrec-src/proxy/. /opt/meetrec-proxy/
rm -rf /tmp/meetrec-src

cd /opt/meetrec-proxy
sudo npm ci
sudo npm run build
sudo npm prune --omit=dev
```

### 5. Configure your Identity Provider (Google Workspace, Entra ID, or OIDC)

Register a **Web application** (confidential client) with your IdP using this exact callback URL:

```
https://meetrec-ai.example.org/oauth/callback
```

- **Google Workspace (recommended for Workspace orgs like `@animalaidunlimited.org`):**
  1. In Google Cloud Console -> **APIs & Services -> OAuth consent screen**, choose **Internal** (restricts consent to your Google Workspace org).
  2. Under **Credentials -> Create Credentials -> OAuth client ID -> Web application**, add `https://meetrec-ai.animalaidunlimited.org/oauth/callback`.
  3. Set `MEETREC_PROXY_IDP_PRESET=google`, `MEETREC_PROXY_GOOGLE_HD=animalaidunlimited.org`, and `MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS=animalaidunlimited.org`.
  4. The proxy enforces `hd`, `email_verified === true`, and the email domain suffix on every sign-in.
- **Microsoft Entra ID:**
  1. Register a single-tenant app with Web redirect URI `https://<host>/oauth/callback` and a client secret.
  2. Under **App registrations -> Token configuration -> Add optional claim -> ID**, enable both `email` and `xms_edov` (email domain owner verified) so Entra ID emits a verified-email claim in the ID token.
  3. Set `MEETREC_PROXY_IDP_PRESET=entra`, `MEETREC_PROXY_ALLOWED_TENANT_ID=<tenant-guid>`, and `MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS=<your-domain>`.
  4. The proxy requires `email_verified === true` or Entra's `xms_edov` (`true` / `1`) and fails closed if both are absent or false.
- **Generic OIDC (Authentik, Keycloak, Okta, etc.):**
  1. Set `MEETREC_PROXY_IDP_PRESET=oidc` and `MEETREC_PROXY_OIDC_ISSUER=https://...`.
  2. Set `MEETREC_PROXY_ALLOWED_EMAIL_DOMAINS` or `MEETREC_PROXY_ALLOWED_EMAILS`.

### 6. Create `/etc/meetrec-proxy/env`

```bash
sudo cp /opt/meetrec-proxy/deploy/env.example /etc/meetrec-proxy/env
sudo chown root:meetrec-proxy /etc/meetrec-proxy/env
sudo chmod 0640 /etc/meetrec-proxy/env
openssl rand -hex 32   # paste into MEETREC_PROXY_TOKEN_SIGNING_SECRET
sudo $EDITOR /etc/meetrec-proxy/env
```

#### Upstream provider options (`openai`, `xai`, `gemini`)

`MEETREC_PROXY_UPSTREAM_VOICE_PROVIDER` and `MEETREC_PROXY_UPSTREAM_AI_PROVIDER` can be set independently to `openai`, `xai`, or `gemini`:

- **Google Gemini (native diarized STT + chat, zero MeetRec desktop changes):**
  - `MEETREC_PROXY_GEMINI_API_KEY`: required when voice or AI uses `gemini` (sent via `x-goog-api-key` header only, redacted from logs/errors).
  - `MEETREC_PROXY_GEMINI_BASE_URL`: defaults to `https://generativelanguage.googleapis.com` (strict `https://`, no userinfo/query/fragment).
  - `MEETREC_PROXY_GEMINI_VOICE_MODEL` / `MEETREC_PROXY_GEMINI_AI_MODEL`: both default to `gemini-4-neon`.
  - `MEETREC_PROXY_GEMINI_VOICE_MODELS` / `MEETREC_PROXY_GEMINI_AI_MODELS`: optional CSV allowlists (for example `gemini-transcribe-1,gemini-3.5-flash`).
  - Voice chunks `<= 14 MiB` are sent inline as base64 (`inlineData`); larger chunks up to the 20–25 MiB cap use Gemini's in-memory resumable Files API and immediately `DELETE` the remote file in a `finally` block.

### 7. Install and start the `systemd` service

```bash
sudo cp /opt/meetrec-proxy/deploy/meetrec-proxy.service /etc/systemd/system/meetrec-proxy.service
sudo systemctl daemon-reload
sudo systemctl enable --now meetrec-proxy
sudo systemctl status meetrec-proxy
sudo journalctl -u meetrec-proxy -f
```

### 8. Configure HTTPS reverse proxy (nginx or Caddy)

- **nginx:** Copy `deploy/nginx.conf.example` to `/etc/nginx/sites-available/meetrec-proxy`, adjust `server_name` and certificate paths, ensure `client_max_body_size 30m`, `proxy_request_buffering off`, `proxy_buffering off`, and timeouts `>= 240s`, then reload nginx.
- **Caddy:** Copy `deploy/Caddyfile.example` to `/etc/caddy/Caddyfile`, adjust the hostname, and reload Caddy.

### 9. Smoke check

```bash
curl -sS https://meetrec-ai.example.org/healthz
curl -sS https://meetrec-ai.example.org/.well-known/meetrec-proxy.json
```

Verify both return `200 OK` JSON with your organization name, endpoints, and configured models (and zero secrets).

---

## Optional: Docker / Docker Compose (Third-Party Self-Hosters)

Docker is **optional** and not required for Proxmox LXC deployments. Third-party self-hosters who prefer containers can use `proxy/Dockerfile` and `proxy/docker-compose.yml`:

```bash
cd proxy
cp deploy/env.example .env
# Edit .env (set MEETREC_PROXY_LISTEN_HOST=0.0.0.0 inside container, plus secrets)
docker compose up -d --build
```

Put nginx or Caddy in front of `127.0.0.1:8787` for TLS termination with `client_max_body_size 30m` and no request buffering.
