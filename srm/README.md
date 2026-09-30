# SRM Portal Scraper

Direct HTTP scraper and local API for SRMIST Student Portal data.

The current implementation does not keep asking users to solve CAPTCHA after every request. Users solve CAPTCHA during login, then the server stores the authenticated SRM cookies server-side and reuses them for attendance, marks, and internal marks until SRM expires the portal session.

## What To Store On Clients

Store only the app session id.

| Client | Store | Do not store |
|---|---|---|
| Browser | `srm_session_id` cookie or returned `sessionId` | SRM portal cookies, password |
| Android | returned `sessionId` in app cache/storage | SRM portal cookies, password |

SRM portal cookies are intentionally kept on the server:

- Local daemon: in memory only.
- Cloudflare Worker: Durable Object storage.

Send only the Student Portal NetID prefix to login, for example `ag0892`.
If the user enters `ag0892@srmist.edu.in` in the web app, strip the domain before calling this API.

## Local Setup

Requires Node.js 20 or newer.

```bash
npm install
npm run dev
```

The local API runs on:

```text
http://127.0.0.1:8787
```

## API Flow

### 1. Get CAPTCHA

```http
GET /api/captcha
```

Response:

```json
{
  "success": true,
  "sessionId": "uuid",
  "captchaImage": "base64...",
  "captchaDataUrl": "data:image/png;base64,..."
}
```

Browser clients also receive a `srm_session_id` cookie.

### 2. Login

```http
POST /api/login
Content-Type: application/json
```

```json
{
  "netId": "ag0892",
  "password": "portal-password",
  "captcha": "Qv6Gec",
  "sessionId": "uuid"
}
```

On success, the server stores the authenticated SRM cookies and returns the scraped data.
Internal marks include `components` when SRM's "view details" response is available:

```json
{
  "code": "21CSC204J",
  "name": "Design and Analysis of Algorithms",
  "rawMarkText": "45/50",
  "markObtained": 45,
  "maxMark": 50,
  "components": [
    { "title": "CT1", "markObtained": 18, "maxMark": 20, "enteredOn": "28/Sep/2026" },
    { "title": "Assignment", "markObtained": 9, "maxMark": 10, "enteredOn": "29/Sep/2026" }
  ]
}
```

### 3. Reuse Session

```http
GET /api/attendance?sessionId=uuid
GET /api/marks?sessionId=uuid
GET /api/internal-marks?sessionId=uuid
```

If the SRM cookies are still valid, the server refreshes from SRM and returns:

```json
{
  "success": true,
  "cached": false,
  "refreshed": true
}
```

## Invalid Cookies / Expired Session

If SRM rejects the stored cookies, the API returns:

```json
{
  "success": false,
  "error": "Portal session expired. Please log in again.",
  "errorCode": "SESSION_EXPIRED",
  "sessionExpired": true,
  "staleDataAvailable": true
}
```

Client behavior:

1. Clear the cached `sessionId`.
2. Show the student portal login/CAPTCHA form again.
3. Call `/api/captcha`.
4. Submit `/api/login` with the fresh CAPTCHA.

The expired-session response may include last-known cached data. Treat that data as display-only, not as a valid login.

## Login Error Codes

| Code | Meaning |
|---|---|
| `CAPTCHA_REQUIRED` | Missing CAPTCHA answer |
| `INVALID_CAPTCHA` | SRM rejected the CAPTCHA |
| `INVALID_CREDENTIALS` | SRM rejected username/password |
| `LOGIN_FAILED` | Login failed but the portal message was not classifiable |
| `SESSION_EXPIRED` | Stored SRM cookies are invalid |
| `SESSION_NOT_FOUND` | No app session exists for the supplied id |
| `UNKNOWN_ERROR` | Unexpected server error |

Login failures return a fresh CAPTCHA when possible.

## Useful Commands

```bash
npm run dev
npx tsc --noEmit
```

Cloudflare Worker:

```bash
cd cloudflare
npm install
npm run typecheck
npm run dev
```

Do not commit output or temporary files that contain personal portal data.
