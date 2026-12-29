# MMS Backend Deployment Guide

> **Scope:** Deployment, configuration, operations, and pre-production audit for the NestJS backend (`mms-mailer-app`) in `back/`.
> **Last audited against:** `src/`, `package.json`, `package-lock.json`, `.env.example`, `.github/workflows/main.yml`, `main.yml`, and `dist/`.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Pre-Deployment Audit Findings (Read First)](#2-pre-deployment-audit-findings-read-first)
3. [Prerequisites & Infrastructure](#3-prerequisites--infrastructure)
4. [Environment Variables & Secrets](#4-environment-variables--secrets)
5. [Database Collections & Indexes](#5-database-collections--indexes)
6. [Manual Server Setup & Deployment (Ubuntu / EC2)](#6-manual-server-setup--deployment-ubuntu--ec2)
7. [Nginx Reverse Proxy & TLS](#7-nginx-reverse-proxy--tls)
8. [CI/CD Pipeline (GitHub Actions)](#8-cicd-pipeline-github-actions)
9. [Optional: Remote Mailer Proxy Setup](#9-optional-remote-mailer-proxy-setup)
10. [API Auth & Exposure Matrix](#10-api-auth--exposure-matrix)
11. [Post-Deployment Verification](#11-post-deployment-verification)
12. [Operations, Monitoring & Backups](#12-operations-monitoring--backups)
13. [Rollback Procedure](#13-rollback-procedure)
14. [Troubleshooting](#14-troubleshooting)
15. [Pre-Production Checklist](#15-pre-production-checklist)

---

## 1. Architecture Overview

The backend (`mms-mailer-app`) is a **NestJS 10** application written in TypeScript and compiled to `dist/main.js`.

| Property | Value (Current Code) | Source |
| --- | --- | --- |
| Framework | NestJS 10 (`@nestjs/platform-express`) | `package.json` |
| Entry point (prod) | `node dist/main` (`npm run start:prod`) | `package.json` |
| Listen port | **`5000`** (hardcoded — ignores `PORT` env var) | `src/main.ts:22` |
| CORS | `cors: true` (all origins allowed) | `src/main.ts:9` |
| Body size limits | `5mb` JSON and URL-encoded | `src/main.ts:13-14` |
| CSV upload limit | `2MB`, stored temporarily under `./uploads` | `src/email_list/email_list.controller.ts:46-52` |
| Static assets | Served from `public/` (`join(__dirname, '..', 'public')`) | `src/app.module.ts:47` |
| Queues | BullMQ (`email-queue`, `campaign-queue`) on Redis `localhost:6379` | `src/app.module.ts:50-65` |
| Queue UI | Bull Board mounted at `/api/admin/dashboard` (read-only) | `src/bullmq-dashboard/bullmq-dashboard.service.ts:95-125` |
| Scheduled jobs | Hourly bounce IMAP poller (`@Cron(CronExpression.EVERY_HOUR)`) | `src/bounce/bounce-poller.service.ts:37` |
| Auth provider | Firebase Admin SDK using `serviceAccountKey.json` | `src/auth/firebase.service.ts:15` |
| Frontend connection | Vite app reads `VITE_APP_API_BASE_URL` | `front/src/api.ts:25` |

```mermaid
flowchart LR
  FE["Frontend (Vite)"] -->|HTTPS -> Nginx -> :5000| API["NestJS Backend (PM2)"]
  API --> MONGO["MongoDB (Atlas / Self-hosted)"]
  API --> REDIS["Redis (localhost:6379)"]
  API --> FB["Firebase Admin API"]
  API -->|SMTP :587| MTA["Remote SMTP Servers (mail.<domain>)"]
  API -->|IMAP :993 / :143 (hourly cron)| IMAP["Bounce Mailboxes (bounces@<domain>)"]
  API -->|Optional HTTP :4000 (X-Mailer-Token)| MP["Remote Mailer Service (per VPS IP)"]
```

---

## 2. Pre-Deployment Audit Findings (Read First)

The issues below were found directly in the backend source code. **Do not expose this service directly to the public internet without addressing or mitigating the Critical/High items.**

### Critical — Security

| # | Issue | Location | Impact & Mitigation |
| --- | --- | --- | --- |
| 1 | **BullMQ dashboard auth is bypassed** | `src/bullmq-dashboard/bullmq-dashboard.service.ts:67-75` | Hardcodes `authHeader = 'true'` and `decodedToken = { admin: true }`. Anyone can view queue jobs at `/api/admin/dashboard` (which can include email templates and recipient addresses). **Restrict `/api/admin/dashboard` at Nginx/firewall until Firebase verification is restored.** |
| 2 | **Multiple controllers lack active auth guards** | `src/jobs/jobs.controller.ts:6`, `src/email_list/email_list.controller.ts:18-19`, `src/campaign/campaign.controller.ts:16` | Guards are missing or commented out. Anyone can delete queued jobs, upload recipient lists, read suppression lists, pause/end campaigns, and view campaign stats. **Block or IP-restrict unauthenticated routes at Nginx until guards are re-enabled.** *(Resolved for `BounceController`: now guarded by `AdminAuthGuard`.)* |
| 3 | **Missing `Authorization` header crashes 3 campaign endpoints** | `src/campaign/campaign.controller.ts:27,45,105` | `create`, `resume`, and `checkpoint/test` call `token.split(' ')[1]` without checking if `token` is defined, causing an unhandled `TypeError` (HTTP 500) instead of `401`. |
| 4 | ~~**Stack trace exposed in HTTP response**~~ *(Resolved)* | `src/bounce/bounce.controller.ts` | `stack: err.stack` has been removed from `POST /api/bounces/poll/:domain`. |
| 5 | **Plaintext IMAP app passwords in MongoDB** | `src/test-accounts/schemas/test-account.schema.ts:12` | `test_accounts.appPassword` is stored unencrypted. Ensure MongoDB encryption at rest, strict DB network access, and admin-only API access. |
| 6 | **TLS verification disabled & plain HTTP mailer proxy** | `src/email/mailer.util.ts:24`, `src/bounce/bounce-poller.service.ts:100`, `src/campaign/mailer-proxy.service.ts:46` | SMTP and IMAP use `rejectUnauthorized: false` (`checkServerIdentity: () => undefined` on IMAP). Remote mailer proxy traffic uses plain `http://<ip>:<port>` with shared secret header `X-Mailer-Token`. **Restrict mailer-service port `4000` to only the main backend IP (or VPN/private network).** |
| 7 | **Wildcard CORS enabled** | `src/main.ts:9` | `cors: true` allows requests from any origin. Restrict to the frontend domain(s) before production launch. |

### High — Build, Dependency & Runtime Risks

| # | Issue | Location | Impact & Mitigation |
| --- | --- | --- | --- |
| 8 | **`csv-parse` is NOT in `dependencies`** | `src/email_list/email_list.service.ts:4`, `package.json`, `package-lock.json:3030,5165-5169` | `csv-parse` is only installed transitively via `devDependencies`'s `@types/csv-parse` (flagged `"dev": true` in `package-lock.json`). **Running `npm ci --omit=dev` or `npm install --production` will crash the app on startup.** Always install full dependencies (`npm ci`) until `csv-parse` is added to `dependencies`. |
| 9 | **`dist/` is committed to Git; CI does not build** | `.github/workflows/main.yml:26-29`, `.gitignore` | Pushing changes in `src/` without running `npm run build` and committing `dist/` deploys stale compiled JS. Currently all files in `dist/` are up to date with `src/`. |
| 10 | **Hardcoded port and Redis connection** | `src/main.ts:22`, `src/app.module.ts:51-53` | Port is fixed to `5000`; Redis host/port are fixed to `localhost:6379`. Redis must run locally on the backend host (or via a local tunnel) with password auth enabled. |
| 11 | **Working directory (`cwd`) coupling** | `src/auth/firebase.service.ts:15`, `src/email_list/email_list.controller.ts:46,83` | Firebase loads `serviceAccountKey.json` via `process.cwd()`. Multer writes to `./uploads` (`cwd`-relative), while the controller reads `path.join(__dirname, '../../uploads', file.filename)`. **Always start Node/PM2 with `cwd` set to the `back/` root directory.** |
| 12 | **Outdated docs & unused `.env` keys** | `docs/MAILER_PROXY_SETUP.md`, local `.env` | `MAILER_SERVICE_URL`, `MAILER_HOST`, and `ROOT_MAIL_USER` are **not read anywhere in `src/`**. The code instead reads `MAILER_PROXY_ENABLED`, `MAILER_AUTH_TOKEN`, and `MAILER_SERVICE_PORT`. |
| 13 | **Duplicate CI workflow file** | `main.yml` (repo root) vs `.github/workflows/main.yml` | Only `.github/workflows/main.yml` runs on GitHub Actions (`npm i` + `pm2 reload 0`). Root `main.yml` is stale (`pm2 restart 0`, no install step) and should be removed or ignored. |

### Medium — Code Hygiene & Operational Notes

| # | Issue | Location | Note |
| --- | --- | --- | --- |
| 14 | **Duplicate `EmailProcessor` provider** | `src/email/email.module.ts:23`, `src/campaign/campaign.module.ts:40` | Both modules register `EmailProcessor` on `email-queue`, spawning two BullMQ workers for the same queue inside one process. |
| 15 | **Mixed `@nestjs/bull` / `@nestjs/bullmq` packages** | `src/jobs/jobs.controller.ts:2-3`, `src/jobs/jobs.module.ts:4` | `JobsModule` registers `email-queue` with `@nestjs/bullmq`, while `JobsController` injects it via `@nestjs/bull` and types it as `bull`'s `Queue`. DI resolves only because both emit the token `BullQueue_email-queue`. |
| 16 | **Double guard execution** | `src/servers-domains/servers-domains.controller.ts:17-18`, `src/user/user.controller.ts:15-16` | Both apply `@UseGuards(FirebaseAuthGuard)` and `@UseGuards(AdminAuthGuard)`. Since `AdminAuthGuard` extends `FirebaseAuthGuard`, token verification runs twice per request. |
| 17 | **In-process cron prevents safe horizontal scaling** | `src/bounce/bounce-poller.service.ts:37` | Running multiple PM2 cluster instances (`instances > 1`) triggers duplicate hourly IMAP polls across all domains simultaneously. Run **1 instance** (`exec_mode: 'fork'`, `instances: 1`). |
| 18 | **Bull Board adapter overwritten on init** | `src/bullmq-dashboard/bullmq-dashboard.service.ts:26-47,95-119` | `bindMiddleware()` initializes the router with both `email-queue` and `campaign-queue`; `onModuleInit()` then creates a second unused adapter with only `email-queue`. |
| 19 | **Sample CSV tracked in Git** | `uploads/1769405434057-email_list.csv` | Leftover upload file committed in the repository (`uploads/` is not in `.gitignore`). |
| 20 | **Unused dependencies & controller** | `package.json`, `src/root.controller.ts` | `nodemailer-dkim`, `smtp-server`, `nestjs-rate-limiter`, `csv-parser`, and `RootController` are not actively wired (`MailerModule` is imported without `forRoot`). |
| 21 | **Missing `engines` field & `Dockerfile`** | `package.json` | No Docker configuration, `ecosystem.config.js`, or Node engine constraint exists in the repo. |
| 22 | **No `ValidationPipe` registered globally** | `src/main.ts` | Incoming DTOs are not automatically validated or stripped of unknown fields. |

---

## 3. Prerequisites & Infrastructure

### Software

- **OS:** Ubuntu 22.04 LTS / 24.04 LTS (CI assumes SSH user `ubuntu`).
- **Node.js:** **Node 20 LTS** recommended (matches `@types/node: ^20.3.1` in `package.json`; there is no `engines` field).
- **npm:** Bundled with Node 20 LTS (or npm 10+/11+).
- **MongoDB:** MongoDB Atlas cluster or self-hosted MongoDB 6+/7+ reachable from the server.
- **Redis:** Redis 6+/7+ running on **`127.0.0.1:6379`** with `requirepass` configured.
- **PM2:** Process manager (`npm install -g pm2`).
- **Nginx + Certbot:** Reverse proxy and Let's Encrypt TLS termination.
- **Firebase Project:** Service account private key JSON (`serviceAccountKey.json`) with Auth admin permissions.

### Network & Port Requirements

| Direction | Port | Protocol | Purpose | Exposure |
| --- | --- | --- | --- | --- |
| Inbound | `80`, `443` | TCP | HTTP/HTTPS via Nginx (TLS termination) | Public (or restricted to frontend/admin IPs) |
| Inbound | `22` | TCP | SSH (deploy + GitHub Actions) | Restrict to admin / CI IPs |
| Internal | `5000` | TCP | NestJS backend (`node dist/main`) | Loopback only (behind Nginx) |
| Internal | `6379` | TCP | Redis (BullMQ queues) | **Loopback only (`127.0.0.1`)** |
| Outbound | `27017` / SRV | TCP | MongoDB / Atlas connection | Allowlist server public IP in Atlas |
| Outbound | `443` | TCP | Firebase Auth / Google APIs | Public internet |
| Outbound | `587` | TCP | SMTP sending (`mail.<domain>`) for fallback/manual/test | SMTP VPS IPs |
| Outbound | `993` (or `143`) | TCP | IMAP bounce polling (`mail.<domain>`) | SMTP VPS IPs |
| Outbound | `4000` (configurable) | TCP | Optional remote mailer service (`MAILER_SERVICE_PORT`) | **Backend IP only on remote VPS firewall** |

---

## 4. Environment Variables & Secrets

### Variables Read by Current Code

All references verified against `src/` (`process.env` and `ConfigService.get`):

| Variable | Required | Default | Read By | Description |
| --- | --- | --- | --- | --- |
| `DB_CONNECTION_STRING` | **Yes** | None | `src/app.module.ts:35` | MongoDB connection URI (e.g., `mongodb+srv://...` or `mongodb://...`). |
| `REDIS_PASSWORD` | **Yes** | None (`"undefined"` if unset) | `src/app.module.ts:54` | Password for Redis at `localhost:6379`. |
| `ROOT_MAIL_USER_PASSWORD` | **Yes** (for SMTP/IMAP) | `''` (bounce poller skips if empty) | `src/email/mailer.util.ts:28`, `src/bounce/bounce-poller.service.ts:70` | Password for `admin@<domain>` SMTP auth and `bounces@<domain>` IMAP auth. |
| `BOUNCE_IMAP_PORT` | No | `993` | `src/bounce/bounce-poller.service.ts:81` | IMAP port for bounce polling (`993` for SSL, `143` for STARTTLS/plain). |
| `BOUNCE_IMAP_SECURE` | No | `true` (`!== 'false'`) | `src/bounce/bounce-poller.service.ts:82` | Set to `false` when using port `143` / STARTTLS. |
| `MAILER_PROXY_ENABLED` | No | `false` | `src/campaign/mailer-proxy.service.ts:51` | Must be exact string `"true"` to route campaigns/tests/checkpoints to remote mailer services. |
| `MAILER_AUTH_TOKEN` | If proxy enabled | `''` | `src/campaign/mailer-proxy.service.ts:15` | Shared secret sent in `X-Mailer-Token`. Must match `MAILER_AUTH_TOKEN` on every remote mailer service. Proxy is disabled if empty. |
| `MAILER_SERVICE_PORT` | No | `4000` | `src/campaign/mailer-proxy.service.ts:17` | Port on remote mailer VPS (`http://<ip>:<port>`). |

### Unused Variables (Do NOT Rely On)

The following appear in older docs or existing `.env` files, but are **not read by `src/`**:

- `MAILER_SERVICE_URL` — Ignored. URLs are constructed dynamically per campaign from `selectedIp` (`domain - ip`) as `http://<ip>:<MAILER_SERVICE_PORT>`.
- `MAILER_HOST` — Ignored. SMTP/IMAP host is derived as `mail.<domain>`.
- `ROOT_MAIL_USER` — Ignored. SMTP user is derived as `admin@<domain>`; IMAP user is derived as `bounces@<domain>`.
- `PORT`, `REDIS_HOST`, `REDIS_PORT` — Ignored (hardcoded to `5000`, `localhost`, `6379`).

### Production `.env` Template

Create `/var/www/mms-backend/.env` (replace all placeholders; never commit this file):

```env
# Database (MongoDB)
DB_CONNECTION_STRING=mongodb+srv://<db-user>:<db-password>@<cluster-host>/<db-name>?retryWrites=true&w=majority

# Redis (must match requirepass in /etc/redis/redis.conf on localhost:6379)
REDIS_PASSWORD=<strong-random-redis-password>

# SMTP & Bounce IMAP Polling
ROOT_MAIL_USER_PASSWORD=<mail-user-password>
BOUNCE_IMAP_PORT=993
BOUNCE_IMAP_SECURE=true

# Optional Remote Mailer Proxy
MAILER_PROXY_ENABLED=false
MAILER_AUTH_TOKEN=<strong-random-shared-secret>
MAILER_SERVICE_PORT=4000
```

```bash
chmod 600 /var/www/mms-backend/.env
```

### Firebase Service Account (`serviceAccountKey.json`)

- Place `serviceAccountKey.json` in the **backend root directory** (same directory as `package.json`, `.env`, and `dist/`).
- Lock down permissions: `chmod 600 /var/www/mms-backend/serviceAccountKey.json`.
- Confirmed ignored by `.gitignore` (both `.env` and `serviceAccountKey.json` are excluded from Git tracking).
- Ensure the Firebase service account has permissions to verify ID tokens and create/update/delete users & custom claims (`admin: true`).

---

## 5. Database Collections & Indexes

Mongoose creates collections automatically on first write and syncs schema indexes on boot:

| Collection | Schema File | Key Unique / Compound Indexes |
| --- | --- | --- |
| `campaigns` | `src/campaign/schemas/campaign.schemas.ts` | `campaignId` (unique) |
| `campaign_email_tracking` | `src/campaign/schemas/campaign.schemas.ts` | `idx_campaign_status_processed` on `{ campaignId: 1, status: 1, isProcessed: 1 }` |
| `emails` | `src/email/schemas/email.schemas.ts` | `_id` (no secondary indexes defined yet; consider indexing `{ sentAt, mode, ipUsed }` and `{ campaignId, offerId }` as volume grows) |
| `email_list` | `src/email_list/schemas/email_list.schemas.ts` | `email` (unique) |
| `bounced_emails` | `src/bounce/schemas/bounced-email.schema.ts` | `email` (indexed), `{ email: 1, domain: 1 }` |
| `serverdomains` | `src/servers-domains/schemas/server-domain.schema.ts` | `domain` (unique) |
| `test_accounts` | `src/test-accounts/schemas/test-account.schema.ts` | `email` (unique) — **stores `appPassword` in plaintext** |
| `urls` | `src/url/schemas/url.schema.ts` | `shortId` (unique) |
| `users` | `src/user/schemas/user.schema.ts` | `firebaseUid` (unique), `email` (unique) |

> **Tip:** If deploying against MongoDB Atlas, add the backend server's static public IP (and remote mailer VPS IPs if proxy mode is enabled) to the Atlas **Network Access** IP allowlist.

---

## 6. Manual Server Setup & Deployment (Ubuntu / EC2)

### Step 1: Install System Dependencies

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl build-essential nginx certbot python3-certbot-nginx redis-server

# Install Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v

# Install PM2 globally
sudo npm install -g pm2
```

### Step 2: Configure Local Redis

The backend connects to `localhost:6379` with `REDIS_PASSWORD` (no TLS). Edit `/etc/redis/redis.conf`:

```conf
bind 127.0.0.1 ::1
protected-mode yes
requirepass <strong-random-redis-password>
appendonly yes
```

Restart and verify Redis:

```bash
sudo systemctl enable --now redis-server
sudo systemctl restart redis-server
redis-cli -a '<strong-random-redis-password>' ping
# Expected: PONG
```

### Step 3: Clone Repository & Prepare Files

```bash
sudo mkdir -p /var/www/mms-backend
sudo chown ubuntu:ubuntu /var/www/mms-backend
git clone <repo-url> /var/www/mms-backend
cd /var/www/mms-backend
git checkout main
```

Create `.env` (from Section 4) and securely copy `serviceAccountKey.json` into `/var/www/mms-backend/`:

```bash
# Run from your local machine:
scp path/to/serviceAccountKey.json ubuntu@<server-ip>:/var/www/mms-backend/serviceAccountKey.json

# On the server:
chmod 600 /var/www/mms-backend/.env /var/www/mms-backend/serviceAccountKey.json
mkdir -p /var/www/mms-backend/uploads
```

### Step 4: Install Dependencies & Build

> **Important:** Do **not** pass `--omit=dev` or `--production`. `csv-parse` is currently only installed via `@types/csv-parse` in `devDependencies` (see Finding #8).

```bash
cd /var/www/mms-backend
npm ci
npm run build
```

Verify `dist/main.js` exists after building.

### Step 5: Run with PM2

Create `/var/www/mms-backend/ecosystem.config.js` (optional but strongly recommended so `cwd` and single-instance mode are guaranteed):

```js
module.exports = {
  apps: [
    {
      name: 'mms-backend',
      script: 'dist/main.js',
      cwd: '/var/www/mms-backend',
      exec_mode: 'fork',
      instances: 1, // Keep at 1 to avoid duplicate hourly IMAP bounce polls
      autorestart: true,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
```

Start and configure PM2 startup persistence:

```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup systemd
# Run the exact sudo command PM2 prints
```

Check status and logs:

```bash
pm2 status
pm2 logs mms-backend --lines 50
```

> **Note on existing CI:** `.github/workflows/main.yml` runs `pm2 reload 0`. Verify `mms-backend` is PM2 ID `0` (or update the workflow to `pm2 reload mms-backend`).

---

## 7. Nginx Reverse Proxy & TLS

Create `/etc/nginx/sites-available/mms-backend`:

```nginx
server {
    listen 80;
    server_name api.your-domain.com;

    # Covers 5MB JSON/urlencoded payloads + 2MB CSV uploads with headroom
    client_max_body_size 10m;

    # IMPORTANT: Protect unauthenticated endpoints until auth guards are fixed (Findings #1 & #2)
    location /api/admin/dashboard {
        allow <admin-office-ip-or-vpn-cidr>;
        deny all;

        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /jobs {
        allow <admin-office-ip-or-vpn-cidr>;
        deny all;

        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;

        # POST /api/campaign/checkpoint/test waits up to 5 minutes (300s) for mailer IMAP polling
        proxy_connect_timeout 60s;
        proxy_send_timeout 320s;
        proxy_read_timeout 320s;
    }
}
```

Enable the site and issue a TLS certificate:

```bash
sudo ln -s /etc/nginx/sites-available/mms-backend /etc/nginx/sites-enabled/mms-backend
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d api.your-domain.com
```

> **Note:** `/api/campaign/*` and `/api/email_list/*` also lack active class-level guards right now (Finding #2), so ensure your frontend sends `Authorization: Bearer <FIREBASE_ID_TOKEN>` and re-enable `@UseGuards` on those controllers before exposing the API broadly.

---

## 8. CI/CD Pipeline (GitHub Actions)

### Current Active Workflow

File: `.github/workflows/main.yml` (triggered on push to `main` or manual `workflow_dispatch`):

```yaml
ssh -o StrictHostKeyChecking=no ubuntu@${{ secrets.IP }} << 'EOF'
  cd ${{ secrets.PATH }}
  git pull origin main
  npm i
  pm2 reload 0
EOF
```

### Required GitHub Repository Secrets

| Secret | Value |
| --- | --- |
| `SSH_KEY` | Private SSH key matching `~/.ssh/authorized_keys` for `ubuntu` on the EC2 host |
| `IP` | Public IP or hostname of the EC2 server |
| `PATH` | Absolute path to backend directory on EC2 (e.g., `/var/www/mms-backend`) |

### Current CI/CD Caveats & Recommended Improvements

1. **No build step:** Because `dist/` is committed to Git, you **must** run `npm run build` locally and commit `dist/` with every `src/` change — or add `npm run build` to the workflow and `.gitignore` `dist/`.
2. **Uses `npm i` instead of `npm ci`:** `npm ci` guarantees lockfile fidelity (remember: do not use `--omit=dev` until `csv-parse` is moved to `dependencies`).
3. **Hardcoded PM2 ID `0`:** Prefer `pm2 reload mms-backend`.
4. **Ignore/remove root `main.yml`:** The root-level `main.yml` is unused by GitHub Actions and uses `pm2 restart 0` with no install step.
5. **Security & verification:** Replace `StrictHostKeyChecking=no` with pinned `known_hosts`, and add a post-reload health check (`curl -sf http://127.0.0.1:5000/ > /dev/null`).
6. **Frontend alignment:** Confirm the frontend build sets `VITE_APP_API_BASE_URL` to `https://api.your-domain.com`.

---

## 9. Optional: Remote Mailer Proxy Setup

By default (`MAILER_PROXY_ENABLED=false`), the backend sends emails directly through local BullMQ workers (`campaign-queue` / `email-queue`) and SMTP (`mail.<domain>:587`).

To offload bulk campaigns, test sends, and deliverability checkpoints to remote mailer services running on your SMTP VPS nodes:

1. Deploy the Express mailer service on each SMTP VPS main IP, listening on `MAILER_SERVICE_PORT` (default `4000`).
2. Firewall port `4000` on each SMTP VPS so **only the main backend's IP** can connect (traffic is plain HTTP with `X-Mailer-Token`).
3. Set the following in the main backend `.env` (matching each mailer service's token):
   ```env
   MAILER_PROXY_ENABLED=true
   MAILER_AUTH_TOKEN=<shared-secret-matching-mailer-service>
   MAILER_SERVICE_PORT=4000
   ```
4. Reload PM2: `pm2 reload mms-backend`.
5. Note that `MailerProxyService` resolves the URL dynamically from `selectedIp` (`"<domain> - <ip>"`) as `http://<ip>:<MAILER_SERVICE_PORT>`.
6. **Automatic fallback:** If a remote mailer call fails for `startCampaign`, `resumeCampaign`, or `testEmails`, the backend automatically falls back to local BullMQ / local SMTP sending. `testDeliverabilityCheckpoint` does **not** fall back locally — it returns `503` if disabled or unreachable.
7. **Known mismatch:** `docs/MAILER_PROXY_SETUP.md` is outdated and still references `MAILER_SERVICE_URL` — use the variables above instead.

---

## 10. API Auth & Exposure Matrix

| Route Prefix | Controller | Active Guard Status | Notes |
| --- | --- | --- | --- |
| `GET /` | `AppController` | Public | Serves `public/index.html` (useful as health probe). |
| `/api/users/*` | `UserController` | `AdminAuthGuard` + `FirebaseAuthGuard` | Protected (guards run twice). |
| `/api/servers-domains/*` | `ServersDomainController` | `AdminAuthGuard` + `FirebaseAuthGuard` | Protected (guards run twice). |
| `/api/test-accounts/*` | `TestAccountsController` | `AdminAuthGuard` | Protected (admin claim required). |
| `/api/sendemail`, `/api/availableIps` | `EmailController` | `FirebaseAuthGuard` | Protected. |
| `/api/url/*` | `UrlController` | `FirebaseAuthGuard` | Protected. |
| `/api/reports/*` | `ReportsController` | `FirebaseAuthGuard` | Protected. |
| `/api/campaign/*` | `CampaignController` | **NONE** (commented out) | `create`, `resume`, `checkpoint/test` verify token manually (500 if header missing); all other routes are open! |
| `/api/email_list/*` | `EmailListController` | **NONE** (commented out) | Open until guards are restored. |
| `/api/bounces/*` | `BounceController` | `AdminAuthGuard` | Protected (admin claim required). |
| `/jobs/*` | `JobsController` | **NONE** (missing) | Open (`DELETE /jobs/clean-old`). |
| `/api/admin/dashboard` | `BullmqDashboardService` | **BYPASSED** | Hardcoded admin bypass (`Finding #1`). |

---

## 11. Post-Deployment Verification

Run these checks right after starting/reloading PM2:

```bash
# 1. Process is online and not crash-looping
pm2 status
pm2 logs mms-backend --lines 30 --nostream

# 2. Local health endpoint returns HTML (HTTP 200)
curl -i http://127.0.0.1:5000/

# 3. Public HTTPS endpoint works
curl -i https://api.your-domain.com/

# 4. Protected route rejects unauthenticated request with 401
curl -i https://api.your-domain.com/api/reports
# Expected: HTTP/1.1 401 Unauthorized

# 5. Redis is reachable and authenticated
redis-cli -a '<strong-random-redis-password>' ping
# Expected: PONG

# 6. Check mailer proxy health (if MAILER_PROXY_ENABLED=true)
curl -s "https://api.your-domain.com/api/campaign/mailer/health?selectedIp=<domain>%20-%20<vps-ip>"

# 7. Manually test bounce IMAP polling for one active domain (restrict via admin IP)
curl -X POST "http://127.0.0.1:5000/api/bounces/poll/<domain>"
```

Verify in logs that:
- `bindMiddleware called:` appears on startup.
- No `MongooseError`, `NOAUTH`, `ECONNREFUSED`, or `ENOENT: serviceAccountKey.json` errors occur.
- Test creating a short URL or fetching `/api/servers-domains` with a valid Firebase admin token.

---

## 12. Operations, Monitoring & Backups

- **Logs:** `pm2 logs mms-backend`; install `pm2-logrotate` to cap log disk usage:
  ```bash
  pm2 install pm2-logrotate
  pm2 set pm2-logrotate:max_size 50M
  pm2 set pm2-logrotate:retain 7
  ```
- **BullMQ retention:** Completed and failed jobs are automatically retained in Redis for **7 days** (`src/app.module.ts:57-58`). Monitor Redis memory (`redis-cli -a <pass> INFO memory`) and configure `maxmemory` / alerting appropriately.
- **Database backups:**
  - **MongoDB Atlas:** Enable automated daily cloud backups + point-in-time recovery.
  - **Self-hosted MongoDB:** Schedule daily `mongodump --uri="$DB_CONNECTION_STRING" --archive=/backups/mms-$(date +%F).gz --gzip` with retention rotation.
- **Config backups:** Back up `.env` and `serviceAccountKey.json` in a secure secret manager (e.g., AWS Secrets Manager / SSM Parameter Store). Rotate credentials if they have ever been shared outside the server.
- **Bounce mailbox hygiene:** The hourly cron fetches `{ seen: false }` NDRs from `bounces@<domain>` and marks them `\Seen`. Monitor IMAP mailbox disk usage periodically on SMTP servers.
- **Disk usage:** CSV uploads are deleted after processing (`fs.unlinkSync`), but verify `/var/www/mms-backend/uploads` stays clean over time.

---

## 13. Rollback Procedure

```bash
cd /var/www/mms-backend
git log -n 5 --oneline
git checkout <previous-known-good-commit>
# Only needed if lockfile or dist changed:
npm ci
npm run build
pm2 reload mms-backend
curl -sf http://127.0.0.1:5000/ > /dev/null
```

For GitHub Actions–managed rollbacks, revert the offending commit on `main` (`git revert <commit> && git push origin main`) so the committed `dist/` and `src/` remain in sync.

---

## 14. Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `Cannot find module 'csv-parse'` on startup | Installed with `--omit=dev` / `--production` | Run full `npm ci` (or add `csv-parse` to `dependencies` in `package.json`). |
| `Cannot find module '.../serviceAccountKey.json'` | Missing key file or wrong PM2 `cwd` | Place `serviceAccountKey.json` in backend root and start PM2 with `cwd: '/var/www/mms-backend'`. |
| `MongooseServerSelectionError` / connection failed | Bad `DB_CONNECTION_STRING` or Atlas IP allowlist | Verify URI in `.env` and allowlist the server's outbound public IP. |
| Redis `NOAUTH` / `WRONGPASS` / `ECONNREFUSED` | Redis stopped, wrong `REDIS_PASSWORD`, or non-local Redis | Ensure `redis-server` listens on `127.0.0.1:6379` and `requirepass` matches `REDIS_PASSWORD`. |
| `EADDRINUSE: address already in use :::5000` | Orphan Node process or wrong PM2 instance | Check `ss -tlnp \| grep 5000`, stop duplicate process, and restart `mms-backend`. |
| `ENOENT` during CSV upload | Missing `uploads/` dir or wrong `cwd` | Ensure `/var/www/mms-backend/uploads` exists, is writable by `ubuntu`, and PM2 `cwd` is `/var/www/mms-backend`. |
| `504 Gateway Timeout` on `/api/campaign/checkpoint/test` | Nginx default 60s timeout < 5-minute checkpoint timeout | Set `proxy_read_timeout 320s;` and `proxy_send_timeout 320s;` in Nginx. |
| `ROOT_MAIL_USER_PASSWORD not set, skipping bounce poll` | Missing env var in `.env` | Set `ROOT_MAIL_USER_PASSWORD` and run `pm2 reload mms-backend`. |
| Bounce poll fails with TLS/connection error | Mail server uses port `143` + STARTTLS | Set `BOUNCE_IMAP_PORT=143` and `BOUNCE_IMAP_SECURE=false`; confirm `bounces@<domain>` exists. |
| Campaigns silently use BullMQ instead of remote mailer | `MAILER_PROXY_ENABLED` not `"true"`, token mismatch, or firewall blocking port `4000` | Verify `.env` keys (not `MAILER_SERVICE_URL`), matching `MAILER_AUTH_TOKEN`, and `curl http://<vps-ip>:4000/mail/health` from backend server. |
| Code changes didn't take effect after CI deploy | `dist/` was not rebuilt and committed before pushing | Run `npm run build`, commit `dist/`, and push to `main` (or add build step to CI). |

---

## 15. Pre-Production Checklist

- [ ] Restore Firebase/Admin auth in `BullmqDashboardService` (or restrict `/api/admin/dashboard` in Nginx/firewall).
- [ ] Re-enable auth guards on `CampaignController`, `EmailListController`, and `JobsController` (and restrict them in Nginx until fixed).
- [x] Secure `BounceController` with `AdminAuthGuard` and remove `stack: err.stack` from `BounceController.pollDomain`.
- [ ] Restrict `cors` in `src/main.ts` to allowed frontend domain(s).
- [ ] Add `csv-parse` directly to `dependencies` in `package.json` (until then, deploy using `npm ci`, never `--omit=dev`).
- [ ] Run `npm run build` and commit updated `dist/` (or add `npm run build` to `.github/workflows/main.yml`).
- [ ] Remove stale root `main.yml` and update `.github/workflows/main.yml` to use `npm ci`, `pm2 reload mms-backend`, pinned SSH host keys, and a health check.
- [ ] Rotate any credentials if previously shared outside secure storage; verify `.env` and `serviceAccountKey.json` have `chmod 600`.
- [ ] Remove `uploads/1769405434057-email_list.csv` from Git and add `uploads/` to `.gitignore`.
- [ ] Configure MongoDB backups / Atlas IP allowlist and verify Redis `requirepass` + `bind 127.0.0.1` + AOF persistence.
- [ ] Run PM2 in `fork` mode with `instances: 1` (prevents duplicate hourly IMAP bounce polls).
- [ ] Configure Nginx with `client_max_body_size 10m`, `proxy_read_timeout 320s`, and HTTPS via Certbot.
- [ ] If using remote mailer proxy: firewall port `4000` to only the main backend IP and verify `MAILER_PROXY_ENABLED=true`, `MAILER_AUTH_TOKEN`, and `MAILER_SERVICE_PORT`.
- [ ] Set frontend `VITE_APP_API_BASE_URL` to the production HTTPS backend URL.
- [ ] Complete all smoke tests in [Section 11](#11-post-deployment-verification).
