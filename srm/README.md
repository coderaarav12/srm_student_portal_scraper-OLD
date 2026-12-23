# Local server and API reference

[Project overview](../README.md) · [Cloudflare Worker](cloudflare/README.md) · [Security and privacy](../SECURITY.md)

The local server uses Playwright for sign-in, then requests the reports over HTTPS with the portal cookies. The Cloudflare Worker has a separate HTTP login implementation. Both expose the `/api` routes below, with one exception for session status.

## Start the local server

From the repository root, run the following commands with Node.js 22 or 24.

```sh
cd srm
npm ci
npx playwright install chromium
npm run dev
```

Skip the browser installation if Chrome or Edge is already installed. The server tries the configured browser channel, Chrome, Edge, and then Playwright Chromium.

Open [the health endpoint](http://127.0.0.1:8787/health) to check that the process is running. The local server reports `loginMode` as `browser`. It does not restrict its listening address to loopback, so use a trusted network and keep the port private.

## Routes

Use the same HTTP client and cookie jar throughout a session. Send JSON request bodies with `Content-Type: application/json`.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/health` | Service name, version, and login mode |
| GET | `/api/captcha` | Pending session and CAPTCHA image |
| POST | `/api/login` | Authenticated session and all available reports |
| GET | `/api/session` | **Local only.** Checks whether the server has a session record |
| GET | `/api/attendance` | `attendance` and `attendanceOutput` |
| GET | `/api/marks` | `marks` and `marksOutput` |
| GET | `/api/internal-marks` | `internalMarks`, `internalMarksOutput`, and `unifiedSubjects` |
| GET | `/api/exam-timetable` | `examTimetable` and `examTimetableOutput` |
| POST | `/api/logout` | Removes server-side state for the session and clears its cookie |

The local server also accepts the same paths without `/api`. Use the paths in the table for clients that support both servers.

## Authentication and data access

### 1. Request a CAPTCHA

Call `GET /api/captcha`. Keep the `srm_session_id` cookie and display `captchaDataUrl` as an image. The response also includes the raw Base64 image in `captchaImage`. This example abbreviates the image data.

```json
{
  "success": true,
  "sessionId": "<session-id>",
  "loginMode": "browser",
  "expiresInSeconds": 300,
  "captchaImage": "<base64-image>",
  "captchaDataUrl": "data:image/png;base64,<base64-image>"
}
```

The local server opens a browser page and closes idle pages after five minutes by default. The [Worker](cloudflare/README.md) stores a pending HTTP session instead.

### 2. Submit the login

Send a JSON body to `POST /api/login`. With the session cookie present, the `sessionId` field is optional.

```json
{
  "netId": "<your-netid>",
  "password": "<your-password>",
  "captcha": "<characters-from-the-image>"
}
```

The two servers handle the image differently.

- **Local server** refreshes the image when login starts and tries OCR. A typed answer is a fallback and can refer to the earlier image.
- **Worker** uses the stored image. With `OCR_URL` empty, it submits the answer you supplied. When OCR is configured, its result takes priority.

On success, the response includes `success`, `sessionId`, and the report fields listed above. On failure, check `errorCode` and `requiresCaptcha`. If the response contains a replacement image, discard the previous one.

### 3. Read reports

Each report request attempts a fresh read from the portal. The structured fields are intended for applications. Fields ending in `Output` contain formatted text. The [TypeScript definitions](cloudflare/src/scraper.ts) describe each row.

This abbreviated response shows the structure of `GET /api/attendance` with fictional values.

```json
{
  "success": true,
  "attendance": [
    {
      "code": "DEMO101",
      "name": "Example Course",
      "attended": 18,
      "total": 20,
      "percentage": 90
    }
  ],
  "cached": false,
  "refreshed": true
}
```

Prefer cookies over placing a session ID in a URL. For a browser client, use `credentials: "include"` on every request, including the first CAPTCHA request. Keep the local frontend and API on the same hostname, such as `localhost` on two different ports.

### 4. End the session

Send `POST /api/logout` with the cookie and an empty JSON object `{}`. The server removes its saved session and report cache. The local server also closes any pending login page. Clear any client-side copies of the reports.

## Errors and expired sessions

| Response | Meaning | Client action |
| --- | --- | --- |
| 400 with a validation error | Required fields are missing or invalid. | Check the request body. |
| 400 with `CAPTCHA_REQUIRED` | The Worker needs an answer. | Display the returned image or request a new one. |
| 400 with `LOGIN_FAILED` or `INVALID_CREDENTIALS` | The portal rejected the login. A message may refer to either the credentials or the CAPTCHA. | Check the inputs and the current image. |
| 400 or 401 with `SESSION_NOT_FOUND` | A pending login page or saved session is missing. | Start a new session. |
| 401 with `SESSION_EXPIRED` | The server could not refresh the stored session. | Treat any returned data as stale and sign in again. |
| 500 or 502 during CAPTCHA retrieval | Browser startup or the upstream request failed. | Check browser availability and portal access. |

A keep-alive request runs every ten minutes by default. Portal sessions can still expire. A successful local `/api/session` check only confirms that a record exists.

## Local configuration

Set these variables in the process environment before starting the server.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `FRONTEND_ORIGIN` | `http://localhost:3000` | Browser origin allowed by the local API |
| `SESSION_STORE` | `./.sessions.json` | Cookie store relative to the working directory |
| `KEEPALIVE_MS` | `600000` | Interval between session checks |
| `LOGIN_IDLE_MS` | `300000` | Idle time before a pending login page is closed |
| `PLAYWRIGHT_CHANNEL` | Unset | Browser channel to try first |
| `BROWSER_HEADLESS` | `true` | Set to `false` to show the browser window |
| `OCR_URL` | `http://127.0.0.1:8790` | Local OCR service address, also used when the variable is empty |
| `OCR_API_KEY` | Unset | Optional service credential |
| `OCR_MAX_ATTEMPTS` | `5` | Local attempt limit, capped at 10 |

The cookie store is plain JSON. Use a private, writable directory outside any shared or synced folder. Report data stays in process memory on the local server.
