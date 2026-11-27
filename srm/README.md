# SRM Portal Scraper (local API)

Browser-assisted login + direct-HTTP scraper for the SRMIST Student Portal.

The portal now blocks plain HTTP logins (WAF cookie, `secureToken`, interaction
telemetry), so login runs in a real Chromium session. After login, the portal
cookies are stored server-side and every report is fetched over plain HTTP.

The local API can solve CAPTCHA images through the OCR service and retry fresh
images after an invalid CAPTCHA. The authenticated session is persisted to
`.sessions.json` and kept warm by a periodic keep-alive request.

See the [root README](../README.md) for the full documentation.

## Local setup

```bash
npm install
npx tsx src/fresh-attendance.ts
```

In another terminal, start local OCR (`cd ocr-service`, `npm install`,
`npm run fetch:model`, `npm start`). The API calls `http://127.0.0.1:8790` by
default. Configure `OCR_URL`, `OCR_API_KEY`, and `OCR_MAX_ATTEMPTS` as needed.

Runs on `http://127.0.0.1:8787`.

Requires Chrome or Edge. If neither is installed:

```bash
npx playwright install chromium
```

## API flow

### 1. CAPTCHA

```http
GET /api/captcha
```

```json
{
  "success": true,
  "sessionId": "uuid",
  "loginMode": "browser",
  "expiresInSeconds": 300,
  "captchaImage": "base64...",
  "captchaDataUrl": "data:image/png;base64,..."
}
```

Takes ~5–10 s because a browser is launched. The page stays open for 5 minutes.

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

Takes ~15–25 s. On success the server stores the portal cookies and returns the
scraped data.

On failure a fresh CAPTCHA is returned with `errorCode: "LOGIN_FAILED"`.
The portal returns the same generic message for a wrong password and a wrong
CAPTCHA, so the API does not try to distinguish them.

### 3. Reuse the session

```http
GET /api/attendance?sessionId=uuid
GET /api/marks?sessionId=uuid
GET /api/internal-marks?sessionId=uuid
GET /api/session?sessionId=uuid
```

```json
{ "success": true, "cached": false, "refreshed": true }
```

### 4. Logout

```http
POST /api/logout
{ "sessionId": "uuid" }
```

Deletes the stored cookies, cached data and any open browser page.

## Expired session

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
2. Call `/api/captcha`.
3. Show the new CAPTCHA and submit `/api/login`.

Any data in the response is last-known data for display only.

## Error codes

| Code | Meaning |
|---|---|
| `CAPTCHA_REQUIRED` | Missing CAPTCHA answer |
| `LOGIN_FAILED` | Portal rejected the attempt (password or CAPTCHA) |
| `SESSION_EXPIRED` | Stored portal cookies are invalid |
| `SESSION_NOT_FOUND` | No open login page or no matching session |
| `UNKNOWN_ERROR` | Unexpected server error |

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `FRONTEND_ORIGIN` | `http://localhost:3000` | CORS origin |
| `KEEPALIVE_MS` | `600000` | Keep-alive interval |
| `SESSION_STORE` | `./.sessions.json` | Cookie store path |
| `LOGIN_IDLE_MS` | `300000` | Close unused login pages |
| `OCR_URL` | `http://127.0.0.1:8790` | OCR service base URL |
| `OCR_API_KEY` | empty | Optional OCR service bearer token |
| `OCR_MAX_ATTEMPTS` | `5` | Login attempts (local API caps at 10) |

## Commands

```bash
npm run dev          # start the local API
npx tsc --noEmit     # typecheck
```

Cloudflare Worker (same routes, browser login via Browser Rendering):

```bash
cd cloudflare
npm install
npm run typecheck
npm run dev      # needs the BROWSER binding in wrangler.jsonc
```

Never commit `.sessions.json`, `output/`, or any file containing personal portal data.
