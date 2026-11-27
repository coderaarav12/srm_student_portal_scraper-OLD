# 🚀 SRM Student Portal Scraper & API

[![Deploy to Cloudflare](https://github.com/coderaarav12/srm_student_portal_scraper/actions/workflows/deploy.yml/badge.svg)](https://github.com/coderaarav12/srm_student_portal_scraper/actions/workflows/deploy.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![Playwright](https://img.shields.io/badge/Playwright-1.55+-green.svg)](https://playwright.dev/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange.svg)](https://workers.cloudflare.com/)

A scraping engine and HTTP API for the **SRMIST Student Portal** (`sp.srmist.edu.in`). It extracts attendance, multi-semester grades, SGPA/CGPA history, component-wise internal marks, and end-semester exam timetables.

**Hybrid design:** login and report extraction run over **direct HTTP**. The Worker captures the portal's WAF cookie, server-issued `secureToken`, guard tokens and CAPTCHA, then submits the matching telemetry payload. A separate OCR service solves CAPTCHA images and retries fresh images after rejected guesses.

Version **2.4.0**.

---

## 📑 Table of Contents

- [Features](#-features)
- [Why login needs a browser](#-why-login-needs-a-browser)
- [Architecture](#-architecture)
- [Project Structure](#-project-structure)
- [Session Model & "Permanent" Login](#-session-model--permanent-login)
- [Quick Start](#-quick-start)
- [API Reference](#-api-reference)
  - [1. Fetch CAPTCHA](#1-fetch-captcha)
  - [2. Login & Scrape](#2-login--scrape)
  - [3. Attendance](#3-attendance)
  - [4. Grades & CGPA](#4-grades--cgpa)
  - [5. Internal Marks](#5-internal-marks)
  - [6. Exam Timetable](#6-exam-timetable)
  - [7. Session Status](#7-session-status)
  - [8. Logout](#8-logout)
  - [9. Health Check](#9-health-check)
- [Response Flags & Error Codes](#-response-flags--error-codes)
- [Frontend Integration](#-frontend-integration)
- [Configuration](#-configuration)
- [Cloudflare Worker](#-cloudflare-worker)
- [Security](#-security)
- [Troubleshooting](#-troubleshooting)

---

## ✨ Features

- **⚡ Direct-HTTP login**: captures the portal's WAF cookie, `secureToken`, guard tokens and submits the required telemetry without a browser runtime.
- **⚡ Direct-HTTP scraping**: attendance, grades, CGPA, internal marks and exam timetables are fetched with plain HTTP requests using the login cookies.
- **♻️ Solve the CAPTCHA once**: the authenticated session is stored on disk and reused across restarts.
- **🤖 Automatic CAPTCHA solving**: a separate ONNX OCR service reads the CAPTCHA when you submit the login form, so the user rarely has to type it. Falls back to the human CAPTCHA if the service is down.
- **🔁 Automatic retries**: a wrong OCR guess fetches a fresh CAPTCHA, re-solves and retries (up to `OCR_MAX_ATTEMPTS`, capped at 5) before returning a retryable response.
- **💓 Keep-alive**: periodic lightweight authenticated requests stop the portal session from idling out.
- **🎯 Full academic extraction**:
  - Attendance: conducted, attended and percentage per subject.
  - Grades: course code, title, credits, letter grade, SGPA per semester, CGPA and credit totals.
  - Internal marks: total score plus per-component breakdown (CT1, CT2, assignments, entered-on dates).
  - Exam timetable: every subject row, date/session, room, floor, venue and seat when allocated. A blank date/session is retained as no end-sem exam; a published date without room/seat is marked as awaiting allocation.
- **🧭 Explicit expiration handling**: `401` + `SESSION_EXPIRED` when the portal finally invalidates the session.
- **🔌 Drop-in API**: same endpoints and JSON shapes as previous versions, plus an optional session-status endpoint.

---

## 🔐 Why login needs a browser

The portal's login is no longer a simple form POST. A working login requires **all** of the following:

| Requirement | What it means |
|---|---|
| WAF cookie (`TS…`) | Issued only to a real browser session; plain `fetch()` never receives it. |
| `secureToken` | Hidden server-issued field (`fpNonce \| serverSecret \| timestamp \| signature`) bound to the `JSESSIONID`. |
| `dtoken_*` / `cptoken_*` | Randomly named fields generated per page load by `guardloginbottom.js` / `guardlogin.js`. |
| Telemetry payload | Mouse clicks, mouse movements, keystroke count, typing speed, canvas hash, `navigator.webdriver`. |
| Two page loads | The first page load is not accepted; the portal requires a reload before a login succeeds. |

Consequences:

- A plain HTTP login **always fails**, and the portal returns the same generic `Invalid credentials` for a wrong password *and* a wrong CAPTCHA. Never use that message to distinguish the two.
- `window.SECURE_CONFIG.captchaText` is a **decoy**. It is embedded only so the anti-phishing fallback can draw a fake image; it never matches the real CAPTCHA. Do not treat it as an answer.
- Once logged in, the `JSESSIONID` is a normal cookie and works fine over HTTP, which is why scraping stays browser-free.

---

## 🏛️ Architecture

```mermaid
flowchart TD
    Client([Frontend / Android]) -->|1. GET /api/captcha| API[Local API / Worker]
    API -->|Fetch login page, tokens and CAPTCHA| Portal[sp.srmist.edu.in]
    API -->|OCR image| OCR[OCR service]
    OCR -->|CAPTCHA text| API
    API -->|captchaDataUrl + sessionId| Client

    Client -->|2. POST /api/login netId, password, captcha| API
    API -->|Submit credentials, CAPTCHA and telemetry| Portal
    Portal -->|302 → HRDSystem.jsp + JSESSIONID| API
    API -->|Store cookies, scrape over HTTP| Portal
    API -->|Attendance, marks, internal marks, exam timetable| Client

    Client -->|3. GET /api/attendance etc.| API
    API -->|Reuse stored cookies, direct HTTP| Portal
    API -->|Keep-alive ping every 10 min| Portal

    API --- Store[(.sessions.json / Durable Object)]
```

---

## 📁 Project Structure

```
srm_student_portal_scraper/
├── .github/workflows/deploy.yml     # Cloudflare CI/CD
├── srm/
│   ├── cloudflare/                  # Cloudflare Worker codebase
│   │   ├── src/
│   │   │   ├── index.ts             # Worker + Durable Object router
│   │   │   └── scraper.ts           # Shared parsing + direct-HTTP engine
│   │   ├── wrangler.jsonc
│   │   └── package.json
│   ├── src/
│   │   ├── browser-login.ts         # Browser-driven login (Playwright)
│   │   ├── fresh-attendance.ts      # Local HTTP API (port 8787)
│   │   └── main.ts                  # Legacy CLI runner
│   ├── .sessions.json               # Persisted portal cookies (gitignored, mode 600)
│   ├── package.json
│   └── tsconfig.json
└── README.md
```

---

## 🔁 Session Model & "Permanent" Login

The API separates the **app session** from the **SRM portal session**.

1. `GET /api/captcha` fetches the login page and stores its portal tokens and CAPTCHA image in the Durable Object for up to 5 minutes.
2. `POST /api/login` sends the CAPTCHA image to OCR, submits credentials and portal telemetry, and on success extracts the portal cookies.
3. Cookies are stored **server-side only** in `.sessions.json` (local) or Durable Object storage (Worker). The client only ever receives an app `sessionId`.
4. Every data request reuses those cookies over plain HTTP and refreshes them if the portal rotates them.
5. A **keep-alive** request runs every 10 minutes. As long as the portal keeps accepting the cookies, no new CAPTCHA is needed — including across server restarts.
6. When SRM finally invalidates the session, data endpoints return `401` with `errorCode: "SESSION_EXPIRED"`, and the client shows the login form again.

Client storage rules:

| Client | Store | Never store |
|---|---|---|
| Browser | `srm_session_id` cookie (HttpOnly) or returned `sessionId` | Portal cookies, password |
| Android | returned `sessionId` | Portal cookies, password |
| Scripts | returned `sessionId` | Password after login |

**NetID format:** send only the prefix, e.g. `ag0892` — never `ag0892@srmist.edu.in`.

**Credentials are never persisted.** The password is used only during the browser login.

---

## 💻 Quick Start

### Prerequisites

- Node.js 20+
- Google Chrome, Microsoft Edge, or Playwright's bundled Chromium

If you do not have Chrome or Edge installed:

```bash
npx playwright install chromium
```

### Install & run

```bash
cd srm
npm install
npx tsx src/fresh-attendance.ts
```

The API listens on `http://127.0.0.1:8787`.

### End-to-end example

```bash
# 1. Get a CAPTCHA (slow: launches a browser, ~5-10s)
curl -c cookies.txt http://127.0.0.1:8787/api/captcha

# 2. Solve the image, then log in (slow: ~15-25s)
curl -b cookies.txt -X POST http://127.0.0.1:8787/api/login \
  -H "Content-Type: application/json" \
  -d '{"netId":"ag0892","password":"...","captcha":"AbC123","sessionId":"<from step 1>"}'

# 3. Data calls reuse the session — no CAPTCHA
curl -b cookies.txt "http://127.0.0.1:8787/api/attendance?sessionId=<sessionId>"
curl -b cookies.txt "http://127.0.0.1:8787/api/marks?sessionId=<sessionId>"
curl -b cookies.txt "http://127.0.0.1:8787/api/internal-marks?sessionId=<sessionId>"
```

> ⚠️ The legacy CLI (`npm start` → `src/main.ts`) still uses the old direct-HTTP login and will fail against the current portal. Use the HTTP API.

---

## 📡 API Reference

### 1. Fetch CAPTCHA

- **Method**: `GET`
- **Endpoint**: `/captcha` or `/api/captcha`
- **Query**: `sessionId` *(optional — reuse an existing browser page)*
- **Latency**: ~5–10 s (launches a browser)

```json
{
  "success": true,
  "sessionId": "188c122b-d0da-453c-bb38-4bcab420ab16",
  "loginMode": "browser+ocr",
  "expiresInSeconds": 300,
  "captchaImage": "iVBORw0KGgoAAAANSUhEUgAA...",
  "captchaDataUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA..."
}
```

The image is a PNG screenshot of the portal's CAPTCHA, so it renders directly in an `<img>` tag. The page stays open for 5 minutes; if it expires, the next `/api/login` returns `SESSION_NOT_FOUND` and a fresh CAPTCHA.

> **No OCR happens here.** The image is only stored server-side. The OCR service
> is called exclusively by `POST /api/login`, once credentials are submitted —
> so fetching a CAPTCHA for display costs no OCR quota.

`loginMode` is `browser+ocr` when `OCR_URL` is configured, `browser` otherwise.

---

### 2. Login & Scrape

- **Method**: `POST`
- **Endpoint**: `/login` or `/api/login`
- **Latency**: ~15–25 s (plus ~0.7 s per OCR round-trip)
- **Body**:

```json
{
  "netId": "ag0892",
  "password": "your_portal_password",
  "captcha": "AbC123",
  "sessionId": "188c122b-d0da-453c-bb38-4bcab420ab16"
}
```

`sessionId` is optional when the `srm_session_id` cookie is present. **Android clients must send it explicitly** — the open browser page is bound to that ID.

**When OCR is enabled** (`loginMode: "browser+ocr"`), `captcha` may be sent as an
empty string — this endpoint is the trigger for OCR. What happens:

1. The CAPTCHA image stored by `GET /api/captcha` is sent to the OCR service.
2. If OCR answers, **that value is submitted and any typed value is ignored** (same image, service reads it more reliably).
3. If OCR is unreachable or returns nothing, your typed `captcha` is used instead — one attempt, exactly as before.
4. If the portal rejects an OCR answer, the page reloads, a new image is fetched and re-solved, up to `OCR_MAX_ATTEMPTS` (default 3) total attempts.

So the OCR service is never contacted until this endpoint is called.

#### Success (`200`)

```json
{
  "success": true,
  "message": "Login successful",
  "sessionId": "188c122b-d0da-453c-bb38-4bcab420ab16",
  "attempts": 1,
  "attendance": [
    { "code": "21CSC201J", "name": "DATA STRUCTURES AND ALGORITHMS", "attended": 73, "total": 91, "percentage": 80.22 }
  ],
  "marks": {
    "cgpa": 6.84,
    "creditsEarned": 43,
    "creditsRegistered": 43,
    "creditsRequired": 163,
    "semesters": [
      {
        "semester": 1,
        "sgpa": 7.2,
        "courses": [
          { "code": "21MTH101T", "name": "Calculus and Linear Algebra", "credit": 4, "grade": "O" }
        ]
      }
    ]
  },
  "internalMarks": [
    {
      "code": "21CSC203P",
      "name": "ADVANCED PROGRAMMING PRACTICE",
      "rawMarkText": "60.00 / 100.00",
      "markObtained": 60,
      "maxMark": 100,
      "subjectId": "12345",
      "components": [
        { "title": "CT1", "markObtained": 18, "maxMark": 20, "enteredOn": "28/Sep/2026" }
      ]
    }
  ]
}
```

#### Failure (`400`)

```json
{
  "success": false,
  "error": "Invalid credentials",
  "errorCode": "LOGIN_FAILED",
  "requiresCaptcha": true,
  "ocr": true,
  "captchaText": "kx66R5",
  "sessionId": "188c122b-...",
  "captchaImage": "iVBORw0KGgoAAAANSUhEUgAA...",
  "captchaDataUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA..."
}
```

A fresh CAPTCHA is always included so the client can retry immediately. Because the portal returns one generic message for both a wrong password and a wrong CAPTCHA, the API reports `LOGIN_FAILED` rather than guessing.

- `captchaText` — the OCR read of the returned image, present when OCR is enabled. Send it back as `captcha` (or send an empty string and let OCR re-solve).
- `ocr` — whether that `captchaText` came from the OCR service.
- When OCR is enabled and already exhausted its retries, this response still carries a **new** image plus its freshly solved `captchaText`, so the next attempt starts on a different CAPTCHA.

#### Rate limited (`429`)

```json
{ "success": false, "error": "The login service is busy. Please try again in a minute.", "errorCode": "BROWSER_RATE_LIMITED", "retryable": true }
```

Cloudflare Browser Rendering refused a new browser session. Retry after a minute — the Worker reuses a single browser per Durable Object rather than launching one per request, so this clears as stale sessions expire.

---

### 3. Attendance

- **Method**: `GET`
- **Endpoint**: `/attendance?sessionId=<sessionId>`

```json
{
  "success": true,
  "attendance": [
    { "code": "21CSC201J", "name": "DATA STRUCTURES AND ALGORITHMS", "attended": 73, "total": 91, "percentage": 80.22 }
  ],
  "cached": false,
  "refreshed": true
}
```

---

### 4. Grades & CGPA

- **Method**: `GET`
- **Endpoint**: `/marks?sessionId=<sessionId>`

```json
{
  "success": true,
  "marks": { "cgpa": 6.84, "creditsEarned": 43, "creditsRegistered": 43, "creditsRequired": 163, "semesters": [] },
  "cached": false,
  "refreshed": true
}
```

---

### 5. Internal Marks

- **Method**: `GET`
- **Endpoint**: `/internal-marks?sessionId=<sessionId>`

Returns `internalMarks` (with `components`) and `unifiedSubjects`, which merges attendance and internal marks by course code.

---

### 6. Exam Timetable

- **Method**: `GET`
- **Endpoint**: `/exam-timetable?sessionId=<sessionId>` (also `/api/exam-timetable`)

Returns one row for each subject shown in the portal timetable. `scheduled` is false when the portal's date/session cell is blank; when an exam is scheduled but no hall or seat is published yet, those allocation fields remain empty.

```json
{
  "success": true,
  "examTimetable": [
    {
      "semester": "III",
      "code": "21CSC202J",
      "name": "OPERATING SYSTEMS",
      "monthYear": "November -2026",
      "dateSession": "30-NOV-2026 AN (02:00-05:00)",
      "examDate": "2026-11-30",
      "hall": "LH817 EIGHTH FLOOR Tech Park 2",
      "room": "LH817",
      "floor": "Eighth Floor",
      "venue": "Tech Park 2",
      "seat": "5",
      "scheduled": true
    }
  ],
  "cached": false
}
```

---

### 7. Session Status

- **Method**: `GET`
- **Endpoint**: `/session?sessionId=<sessionId>`

```json
{
  "success": true,
  "sessionId": "188c122b-...",
  "authenticated": true,
  "authenticatedAt": 1795326821907,
  "lastUsedAt": 1795326821907
}
```

Optional convenience endpoint: lets a frontend skip the login screen on app start.

---

### 8. Logout

- **Method**: `POST`
- **Endpoint**: `/logout` or `/api/logout`

```json
{ "sessionId": "188c122b-..." }
```

Deletes the stored cookies, cached data and any open browser page.

---

### 9. Health Check

- **Method**: `GET`
- **Endpoint**: `/health`

```json
{
  "ok": true,
  "service": "srm-portal-local-server",
  "version": "2.4.0",
  "loginMode": "browser",
  "storedSessions": 1
}
```

---

## 🧭 Response Flags & Error Codes

| `errorCode` | Meaning | Client action |
|---|---|---|
| `CAPTCHA_REQUIRED` | Login attempted without a CAPTCHA answer | Show the returned CAPTCHA |
| `LOGIN_FAILED` | Portal rejected the attempt (wrong password **or** wrong CAPTCHA) | Show `error` and the fresh CAPTCHA; retry |
| `SESSION_NOT_FOUND` | No open login page / no matching session | Call `/api/captcha` and start again |
| `SESSION_EXPIRED` | Stored portal cookies are no longer valid | Force a new login |
| `UNKNOWN_ERROR` | Unexpected server or scraper error | Show retry state |

Flags:

| Field | Meaning |
|---|---|
| `requiresCaptcha` | Render the returned CAPTCHA image |
| `sessionExpired` | Stop using this session and log in again |
| `cached` | Response came from stored data |
| `refreshed` | Cookies were reused and data refreshed from the portal |
| `staleDataAvailable` | Expired-session response includes last-known data for display only |

---

## 🖥️ Frontend Integration

Configure the backend URL:

```env
STUDENT_PORTAL_BACKEND_URL=http://127.0.0.1:8787
NEXT_PUBLIC_STUDENT_PORTAL_BACKEND_URL=http://127.0.0.1:8787
```

Browser flow:

1. `GET /api/captcha` with credentials included; keep the `srm_session_id` cookie.
2. Render `captchaDataUrl`.
3. `POST /api/login` with `netId`, `password`, `captcha` and the same `sessionId`.
4. Call `/api/attendance`, `/api/marks`, `/api/internal-marks`.
5. On `SESSION_EXPIRED`, restart from step 1.

Android flow:

1. `GET /api/captcha`, store the returned `sessionId`.
2. Render `captchaDataUrl`.
3. `POST /api/login` with the same `sessionId`.
4. Cache only the `sessionId`.
5. Send `sessionId` on every later call.

**Required frontend adjustments for v2.4.0**

- Raise request timeouts: `/api/captcha` ~5–10 s, `/api/login` ~15–25 s. Show a spinner.
- Do not branch on `errorCode` to say "wrong password" vs "wrong CAPTCHA" — the portal does not distinguish them.
- On `SESSION_NOT_FOUND` from `/api/login`, call `/api/captcha` again automatically.
- Optionally call `/api/session` on startup to skip the login screen when a session is already stored.

---

## ⚙️ Configuration

Environment variables for the local API:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `FRONTEND_ORIGIN` | `http://localhost:3000` | CORS origin |
| `KEEPALIVE_MS` | `600000` (10 min) | Keep-alive interval |
| `SESSION_STORE` | `./.sessions.json` | Cookie store path |
| `LOGIN_IDLE_MS` | `300000` (5 min) | Close an unused login browser page after this |
| `BROWSER_HEADLESS` | `true` | Set `false` to watch the browser |
| `PLAYWRIGHT_CHANNEL` | auto (`chrome` → `msedge` → bundled) | Browser channel |

Example:

```bash
PORT=8787 BROWSER_HEADLESS=false KEEPALIVE_MS=300000 npx tsx src/fresh-attendance.ts
```

---

## ☁️ Cloudflare Worker

The Worker (`srm/cloudflare`) now uses the **same browser-driven login** as the local API, and exposes the exact routes the current frontend already calls — no frontend or Android changes are required:

```
GET  /api/captcha?sessionId=…
POST /api/login            { netId, password, captcha, sessionId }
GET  /api/attendance?sessionId=…
GET  /api/marks?sessionId=…
GET  /api/internal-marks?sessionId=…
POST /api/logout           { sessionId }
GET  /health
```

How it works:

1. `GET /api/captcha` launches a Cloudflare Browser Rendering session (`launch(env.BROWSER, { keep_alive: 600_000 })`), opens the portal login page, reloads it, and screenshots `#secure_captcha`.
2. The browser session ID is stored in the `SrmSession` Durable Object, so `POST /api/login` can `connect()` back to the same page even if the object was evicted.
3. Login types the credentials with real mouse and keyboard events, submits, and captures the portal cookies.
4. All report scraping then runs over plain HTTP — no browser involved.
5. A Durable Object alarm pings the session every 10 minutes (`pingAuthenticatedSession`) so the CAPTCHA only has to be solved once.

Requirements:

- The `BROWSER` binding in `wrangler.jsonc` (already configured).
- A Cloudflare plan that includes Browser Rendering.
- Point the frontend at the deployed Worker by setting `STUDENT_PORTAL_BACKEND_URL` (repo secret) to its URL, e.g. `https://<worker>.<subdomain>.workers.dev`.

> Browser Rendering has per-plan concurrency limits. Each active login page counts as one session, and pages are closed on logout or when the pool is evicted.

---

## 🤖 Automatic CAPTCHA solving (OCR)

The 95 MB ONNX model cannot fit in a Worker bundle, so solving runs in a
**separate Node service** that the Worker calls over HTTPS. Source lives in
[`srm/ocr-service`](srm/ocr-service/README.md).

**Deployed service:** `https://edutechsrmsolvercaptcha.goelaarav.dpdns.org`

| | |
|---|---|
| Model | `captcha.onnx`, 95,401,304 bytes, CRNN, input `1×3×32×128` |
| Accuracy (verified) | **6/6 exact** on a fresh sweep, all visually confirmed; plus a first-attempt live login |
| Latency | ~55 ms in-region, ~650 ms round-trip |
| Auth | `Authorization: Bearer <OCR_API_KEY>`; `401` without it |

### 1. The service

Standalone Node app (`onnxruntime-node` + `sharp`), runs under Docker or systemd
behind a TLS reverse proxy. Full deploy guide:
[`srm/ocr-service/SETUP-PROMPT.md`](srm/ocr-service/SETUP-PROMPT.md) — a
self-contained prompt you can hand to an AI on your own server.

### 2. Wiring the Worker

Two values, two different homes — this split is deliberate:

| Value | Where | Why |
|---|---|---|
| `OCR_URL` | `wrangler.jsonc` → `vars` (committed) | Not secret — just a hostname |
| `OCR_API_KEY` | GitHub Actions secret → pushed to Cloudflare by CI | A key committed to git is exposed forever, in every clone and every `git log`, even in a private repo |

`deploy.yml` syncs the key on every push:

```bash
printf '%s' "$OCR_API_KEY" | npx wrangler secret put OCR_API_KEY
```

If the secret is absent the step **skips without wiping** whatever is already on
Cloudflare, so a deploy can never silently drop the key.

To rotate: update the GitHub secret (`Settings → Secrets and variables →
Actions`) and push. To disable OCR entirely, empty `vars.OCR_URL`.

### What happens at runtime

- `GET /api/captcha` → screenshots the CAPTCHA and stores the image in the Durable Object. **No OCR call.** Nothing is spent until somebody actually tries to log in.
- `POST /api/login` → **the only place OCR runs**:
  1. The stored image goes to the OCR service. If it answers, that answer is submitted and any typed CAPTCHA is ignored — same image, the service reads it more reliably.
  2. If the service is unreachable or `OCR_URL` is empty, the typed CAPTCHA is used instead (1 attempt, unchanged from before).
  3. If the portal rejects an OCR answer, the Worker reloads the login page, re-solves the new image, and retries up to `OCR_MAX_ATTEMPTS` (default 3, max 5).
  4. Failures return a fresh `captchaImage` **and** `captchaText`, so the client can retry without another round-trip.

A misconfigured or offline OCR service degrades to the human CAPTCHA — it can
never break login.

### Environment

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `OCR_URL` | `wrangler.jsonc` `vars` | `""` | Public base URL; empty disables OCR |
| `OCR_API_KEY` | GitHub secret → Cloudflare | — | Bearer token sent to the OCR service |
| `OCR_MAX_ATTEMPTS` | `wrangler.jsonc` `vars` | `"3"` | Automatic retries per login (capped at 5) |

> **UX note:** the backend ignores a typed CAPTCHA whenever OCR is reachable, so
> what you type no longer matters — any non-empty value satisfies the frontend's
> required-field check. For genuinely zero-touch login the frontend still has to
> drop that check (a small client change); everything else is already automatic.

---

## 🔒 Security

- **No stored passwords**: credentials exist only for the duration of the browser login.
- **Portal cookies stay server-side**: `.sessions.json` (local) is written with mode `600` and is gitignored; Durable Object storage is used on Cloudflare.
- **App session only**: clients receive `srm_session_id` / `sessionId`, never portal cookies.
- **Browser isolation**: each login attempt uses its own browser context, closed immediately after success.
- **Explicit expiration**: invalid cookies are deleted and reported as `SESSION_EXPIRED`.

---

## 🩺 Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Invalid credentials` even with a correct CAPTCHA | Portal rejects automation (0 keystrokes / 0 mouse moves) or the page was not reloaded | Use the built-in flow; do not post the form manually |
| Login always fails from a script | Missing WAF cookie + `secureToken` | Login must go through `/api/login` |
| `/api/captcha` times out | Browser launch is slow or missing | Install Chrome/Edge or run `npx playwright install chromium` |
| `SESSION_NOT_FOUND` on login | The 5-minute login page expired | Call `/api/captcha` again |
| `SESSION_EXPIRED` on data calls | SRM invalidated the session | Log in again |
| Session lost after restart | `SESSION_STORE` not writable | Check permissions on `.sessions.json` |
| Captcha answer looks right but fails | Case-sensitive answer | Re-check the 6 characters, including case |

---

## 📜 License

MIT License © 2026 [coderaarav12](https://github.com/coderaarav12).
