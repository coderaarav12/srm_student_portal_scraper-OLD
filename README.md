# 🚀 SRM Student Portal Scraper & Cloudflare Worker

[![Deploy to Cloudflare](https://github.com/coderaarav12/srm_student_portal_scraper/actions/workflows/deploy.yml/badge.svg)](https://github.com/coderaarav12/srm_student_portal_scraper/actions/workflows/deploy.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange.svg)](https://workers.cloudflare.com/)

A high-performance, direct-HTTP scraping engine and Cloudflare Worker API for the **SRMIST Student Portal** (`sp.srmist.edu.in`). It extracts live attendance, multi-semester academic grades, SGPA/CGPA history, credit breakdowns, and internal test marks with zero browser overhead.

---

## 📑 Table of Contents

- [Features](#-features)
- [Architecture](#-architecture)
- [Project Structure](#-project-structure)
- [Session Model](#-session-model)
- [API Reference](#-api-reference)
  - [1. Fetch CAPTCHA Session](#1-fetch-captcha-session)
  - [2. Login & Scrape](#2-login--scrape)
  - [3. Fetch Attendance](#3-fetch-attendance)
  - [4. Fetch Semester Grades & CGPA](#4-fetch-semester-grades--cgpa)
  - [5. Fetch Internal Test Marks](#5-fetch-internal-test-marks)
  - [6. Logout](#6-logout)
  - [7. Health Check](#7-health-check)
- [Response Flags & Error Codes](#-response-flags--error-codes)
- [Local Development](#-local-development)
- [Cloudflare Worker Deployment](#-cloudflare-worker-deployment)
  - [Manual Deployment](#manual-deployment)
  - [Automated GitHub Actions CI/CD](#automated-github-actions-cicd)
- [Frontend Integration](#-frontend-integration)
- [Security & Rate Limiting](#-security--rate-limiting)

---

## ✨ Features

- **⚡ Direct HTTP Core**: Zero headless browser latency. Uses optimized TLS requests, cookie jar session management, and DOM parsing with [cheerio](https://cheerio.js.org/).
- **🎯 Full Academic Performance Extraction**:
  - **Live Attendance**: Conducted hours, absent hours, attended hours, and percentage per subject.
  - **All-Semester Grades & CGPA**: Course code, title, credits, letter grade (`O`, `A+`, `A`, `B+`, `B`, `C`, `F`), and calculated SGPA per semester.
  - **Internal Assessment Scores**: Component-wise test scores (CT1, CT2, assignments) mapped to course codes.
- **☁️ Cloudflare Workers & Durable Objects**: Session persistence, distributed caching, and auto-cleanup alarms.
- **🔄 Session Persistence**: Users solve CAPTCHA once, then the backend keeps authenticated SRM cookies server-side and refreshes data with the same session until SRM expires it.
- **🧭 Session Expiration Awareness**: Structured `401 Unauthorized` responses with `errorCode: "SESSION_EXPIRED"` and `{ sessionExpired: true }` for smooth client-side re-authentication.
- **💻 Standalone Local Server**: Built-in lightweight HTTP daemon for local development and offline environments.

---

## 🏛️ Architecture

```mermaid
flowchart LR
    Client([Frontend Client]) -->|1. Request Captcha| CF[Cloudflare Worker / Local API]
    CF -->|Fetch Login Form & Nonce| Portal[SRM Portal sp.srmist.edu.in]
    Portal -->|Captcha Image + Session Nonce| CF
    CF -->|Base64 Captcha + SessionID| Client

    Client -->|2. NetID + Pass + Captcha| CF
    CF -->|Direct HTTP POST Login| Portal
    Portal -->|Authenticated Session| CF
    CF -->|Store portal cookies server-side| Store[(Durable Object / Local Memory)]
    CF -->|Parallel Extraction| Portal
    CF -->|Attendance, Grades, Internal Marks + App SessionID| Client
    Client -->|Later request with sessionId or app cookie| CF
    CF -->|Reuse stored SRM cookies| Portal
```

---

## 📁 Project Structure

```
srm_student_portal_scraper/
├── .github/
│   └── workflows/
│       └── deploy.yml          # GitHub Actions CI/CD to Cloudflare
├── srm/
│   ├── cloudflare/             # Cloudflare Worker codebase
│   │   ├── src/
│   │   │   ├── index.ts        # Worker & Durable Object router
│   │   │   └── scraper.ts      # Core Direct HTTP Scraper engine
│   │   ├── wrangler.jsonc      # Cloudflare Worker configuration
│   │   ├── package.json
│   │   └── tsconfig.json
│   ├── src/
│   │   ├── fresh-attendance.ts # Local standalone HTTP server (Port 8787)
│   │   └── main.ts             # CLI test runner
│   ├── package.json
│   └── tsconfig.json
├── .gitignore
└── README.md
```

---

## 🔐 Session Model

The API separates the app session from the SRM portal session.

- **Browser/frontend clients**: store the app cookie `srm_session_id`. The Worker/local server sets it after `/api/captcha` and `/api/login`.
- **Android/mobile clients**: store the JSON `sessionId` in app cache, SharedPreferences, secure storage, or your own app session store.
- **Do not store SRM portal cookies in the browser or Android app**. SRM cookies stay server-side in Durable Object storage on Cloudflare, or in local memory for the local daemon.
- **Credentials are not stored**. The password is used only for the login request.
- **CAPTCHA is still solved by the user**. After successful login, future `/attendance`, `/marks`, and `/internal-marks` calls reuse the authenticated cookies without asking for CAPTCHA again until SRM expires the session.
- **When SRM cookies become invalid**, the API returns `401` with `errorCode: "SESSION_EXPIRED"` and `sessionExpired: true`. The frontend or Android app should show the student portal login/CAPTCHA screen again.
- **NetID format**: send only the SRM NetID prefix, for example `ag0892`. Do not send the email domain (`@srmist.edu.in`) to the Student Portal login endpoint.
- **Internal marks detail**: when the internal marks page exposes a `funViewComponentWiseMarks(...)` view-details button, the scraper follows it and attaches per-test/per-component scores in `components`.

Client storage recommendation:

| Client | Store this | Do not store |
|---|---|---|
| Browser web app | `srm_session_id` HTTP-only cookie, or returned `sessionId` if not using cookies | SRM portal cookies, password |
| Android app | returned `sessionId` | SRM portal cookies, password |
| Local scripts | returned `sessionId` | password after login |

---

## 📡 API Reference

### 1. Fetch CAPTCHA Session
Fetches a fresh CAPTCHA image and initializes a challenge session.

- **Method**: `GET`
- **Endpoint**: `/captcha` or `/api/captcha`
- **Query Params**: `sessionId` *(optional)*

#### Response (`200 OK`):
```json
{
  "success": true,
  "sessionId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "captchaImage": "iVBORw0KGgoAAAANSUhEUgAA...",
  "captchaDataUrl": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA..."
}
```

Browser clients also receive `Set-Cookie: srm_session_id=<sessionId>`.

---

### 2. Login & Scrape
Authenticates the user using their NetID, password, and solved CAPTCHA, and immediately scrapes academic data.

- **Method**: `POST`
- **Endpoint**: `/login` or `/api/login`
- **Headers**: `Content-Type: application/json`

`sessionId` is optional if the browser already has the `srm_session_id` cookie. Android clients should send the returned `sessionId` explicitly.

#### Request Body:
```json
{
  "netId": "ag0892",
  "password": "your_portal_password",
  "captcha": "3aB8xQ",
  "sessionId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
}
```

#### Response (`200 OK`):
```json
{
  "success": true,
  "message": "Login successful",
  "sessionId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "attendance": [
    {
      "code": "21CSC204J",
      "name": "Design and Analysis of Algorithms",
      "attended": 42,
      "total": 45,
      "percentage": 93.33
    }
  ],
  "marks": {
    "cgpa": 9.45,
    "creditsEarned": 84,
    "creditsRegistered": 84,
    "creditsRequired": 163,
    "semesters": [
      {
        "semester": 1,
        "sgpa": 9.6,
        "courses": [
          {
            "code": "21MTH101T",
            "name": "Calculus and Linear Algebra",
            "credit": 4,
            "grade": "O"
          }
        ]
      }
    ]
  },
  "internalMarks": [
    {
      "code": "21CSC204J",
      "name": "Design and Analysis of Algorithms",
      "rawMarkText": "45/50",
      "markObtained": 45,
      "maxMark": 50,
      "subjectId": "12345",
      "components": [
        {
          "title": "CT1",
          "markObtained": 18,
          "maxMark": 20,
          "enteredOn": "28/Sep/2026"
        },
        {
          "title": "Assignment",
          "markObtained": 9,
          "maxMark": 10
        }
      ]
    }
  ]
}
```

After login, the backend stores the authenticated SRM cookie entries server-side. Later data endpoints reuse that session and do not require another CAPTCHA while SRM still accepts the cookies.

#### Error Response (`400 Bad Request`):
```json
{
  "success": false,
  "error": "Invalid captcha code",
  "errorCode": "INVALID_CAPTCHA",
  "requiresCaptcha": true,
  "sessionId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "captchaImage": "iVBORw0KGgoAAAANSUhEUgAA...",
  "captchaDataUrl": "data:image/png;base64,iVBORw0KGgoAAA..."
}
```

On login failure, the response includes a fresh CAPTCHA image and keeps the same app session where possible.

---

### 3. Fetch Attendance
Returns the current term's attendance details for an active session. If authenticated SRM cookies are available, the backend refreshes directly from SRM before responding.

- **Method**: `GET`
- **Endpoint**: `/attendance?sessionId=<sessionId>`

#### Response (`200 OK`):
```json
{
  "success": true,
  "attendance": [
    {
      "code": "21CSC204J",
      "name": "Design and Analysis of Algorithms",
      "attended": 42,
      "total": 45,
      "percentage": 93.33
    }
  ],
  "cached": false,
  "refreshed": true
}
```

---

### 4. Fetch Semester Grades & CGPA
Returns full semester-wise SGPA and course letter grades.

- **Method**: `GET`
- **Endpoint**: `/marks?sessionId=<sessionId>`

#### Response (`200 OK`):
```json
{
  "success": true,
  "marks": {
    "cgpa": 9.45,
    "creditsEarned": 84,
    "creditsRegistered": 84,
    "creditsRequired": 163,
    "semesters": [...]
  },
  "cached": false,
  "refreshed": true
}
```

---

### 5. Fetch Internal Test Marks
Returns published internal test and continuous assessment scores.

- **Method**: `GET`
- **Endpoint**: `/internal-marks?sessionId=<sessionId>`

---

### 6. Logout
Clears the stored portal session and app session cookie.

- **Method**: `POST`
- **Endpoint**: `/logout` or `/api/logout`
- **Headers**: `Content-Type: application/json`

#### Request Body:
```json
{
  "sessionId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
}
```

#### Response (`200 OK`):
```json
{
  "success": true,
  "message": "Logged out successfully"
}
```

---

### 7. Health Check
- **Method**: `GET`
- **Endpoint**: `/health`

#### Response (`200 OK`):
```json
{
  "ok": true,
  "service": "srm-portal-local-server",
  "version": "2.3.0"
}
```

---

## 🧭 Response Flags & Error Codes

All failed responses include `success: false`, a human-readable `error`, and, where possible, a stable `errorCode`.

| `errorCode` | Meaning | Client action |
|---|---|---|
| `CAPTCHA_REQUIRED` | Login was attempted without a CAPTCHA answer | Show the returned CAPTCHA |
| `INVALID_CAPTCHA` | SRM rejected the CAPTCHA | Show the returned fresh CAPTCHA |
| `INVALID_CREDENTIALS` | SRM rejected username/password | Ask user to re-enter credentials |
| `LOGIN_FAILED` | SRM rejected login, but the reason was not classifiable | Show message and returned fresh CAPTCHA |
| `SESSION_EXPIRED` | Stored SRM cookies are no longer valid | Force re-login |
| `SESSION_NOT_FOUND` | No matching app session exists | Start from `/captcha` again |
| `UNKNOWN_ERROR` | Unexpected server/scraper error | Show retry state or report error |

Important response flags:

| Field | Meaning |
|---|---|
| `requiresCaptcha` | Client should render the returned CAPTCHA image and ask the user to solve it |
| `sessionExpired` | Client should stop using the current session and start login again |
| `cached` | Response came from stored data rather than a fresh SRM refresh |
| `refreshed` | Backend successfully reused stored SRM cookies and refreshed data |
| `staleDataAvailable` | Expired-session response includes last known cached data for display only |

Expired session example:

```json
{
  "success": false,
  "error": "Portal session expired. Please log in again.",
  "errorCode": "SESSION_EXPIRED",
  "sessionExpired": true,
  "staleDataAvailable": true,
  "attendance": []
}
```

Recommended client behavior for `SESSION_EXPIRED`:

1. Clear the locally cached `sessionId`.
2. Hide stale authenticated views or mark them as last-known data only.
3. Call `/api/captcha` again.
4. Show the login form with the new CAPTCHA.
5. Submit `/api/login` with the new `sessionId`.

The response may include stale cached attendance/marks with `staleDataAvailable: true`, but that data is for display only. It should not be treated as a valid logged-in portal session.

---

## 💻 Local Development

### Prerequisites
- Node.js 20+
- npm

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/coderaarav12/srm_student_portal_scraper.git
cd srm_student_portal_scraper/srm
npm install
```

### 2. Start the Local API Daemon (Port 8787)
```bash
npx tsx src/fresh-attendance.ts
```

The local API server will be live at:
`http://127.0.0.1:8787`

---

## ☁️ Cloudflare Worker Deployment

### Manual Deployment
```bash
cd srm/cloudflare
npm install
npx wrangler login
npx wrangler deploy
```

### Automated GitHub Actions CI/CD
On every push to the `main` branch, `.github/workflows/deploy.yml` automatically validates and deploys the worker.

To enable automated deployment:
1. Go to your GitHub repository: **Settings > Secrets and variables > Actions**.
2. Add the following repository secrets:
   - `CF_API_TOKEN`: Your Cloudflare API Token (with **Worker:Edit** permissions).
   - `CF_ACCOUNT_ID`: Your Cloudflare Account ID.

---

## 🖥️ Frontend Integration

Configure your frontend application (e.g. Next.js) by pointing `STUDENT_PORTAL_BACKEND_URL` to your Cloudflare Worker URL or local daemon:

```env
# .env.local
STUDENT_PORTAL_BACKEND_URL=https://srm-portal-scraper.your-subdomain.workers.dev
NEXT_PUBLIC_STUDENT_PORTAL_BACKEND_URL=https://srm-portal-scraper.your-subdomain.workers.dev
```

Browser flow:

1. `GET /api/captcha`
2. Render `captchaDataUrl`.
3. `POST /api/login` with `netId`, `password`, and solved `captcha`.
4. Keep using `/api/attendance`, `/api/marks`, and `/api/internal-marks`. With cookies enabled, the browser can rely on `srm_session_id`; otherwise pass `sessionId`.
5. On `SESSION_EXPIRED`, restart from `/api/captcha`.

Android flow:

1. `GET /api/captcha`, store returned `sessionId`.
2. Render `captchaDataUrl`.
3. `POST /api/login` with `netId`, `password`, solved `captcha`, and `sessionId`.
4. Cache only the returned `sessionId`.
5. Send `sessionId` on future data calls.
6. On `SESSION_EXPIRED`, clear the cached `sessionId` and restart from `/api/captcha`.

---

## 🔒 Security & Rate Limiting

- **No Stored Plaintext Credentials**: Passwords are used strictly for in-flight session authentication with `sp.srmist.edu.in` and never saved to persistent database disks.
- **Server-Side Portal Cookies Only**: SRM cookies stay in Durable Object storage or local memory; clients store only the app `sessionId`.
- **Durable Object Isolation**: Each student session is sandboxed in its own Durable Object instance on Cloudflare.
- **Explicit Expiration Handling**: If stored SRM cookies expire, the API returns `SESSION_EXPIRED` and clears the app cookie.
- **Local Daemon Storage**: Local server sessions are memory-only and reset when the process restarts.

---

## 📜 License

MIT License © 2026 [coderaarav12](https://github.com/coderaarav12).
