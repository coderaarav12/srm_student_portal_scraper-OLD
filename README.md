# SRM Student Portal Scraper (Manual Captcha and Auth Method)

Read attendance, grades, internal marks, and exam schedules from the SRMIST Student Portal. The command-line tool saves a JSON report. The local server and Cloudflare Worker expose the same academic reports through an HTTP API.

This is an unofficial project. Use it only with an account you are authorized to access. The scraper expects the NetID and password form with a CAPTCHA. It does not support Google sign-in.

[Quick start](#quick-start) · [Authentication](#authentication) · [Reports](#reports) · [API reference](srm/README.md) · [Cloudflare Worker](srm/cloudflare/README.md) · [Privacy](SECURITY.md)

## Quick start

Use Node.js 22 or 24 with npm. Open a terminal in the repository root and run the following commands.

```sh
cd srm
npm ci
npm start
```

1. Enter your NetID and password when prompted. The terminal displays the password as you type, so use a private terminal.
2. Open `temp/current_captcha.png` in an image viewer. The CLI prints its full path.
3. Type the characters exactly as shown and press Enter.
4. Review the reports in the terminal or open `output/student_data_<netId>.json`.

The CLI cleans up the CAPTCHA image after the login attempt. A successful run replaces the previous JSON file for that NetID. The file contains personal academic records.

## Authentication

Choose the interface that matches how you want to sign in.

| Interface | Login method | Session storage |
| --- | --- | --- |
| [Command line](srm/src/main.ts) | Enter the CAPTCHA manually for each run. No browser or OCR service is required. | Portal cookies stay in memory for the run. |
| [Local API](srm/README.md) | Playwright opens the portal in Chromium. The server refreshes the image at login and tries the configured OCR service. | Portal cookies are saved in `srm/.sessions.json` by default. |
| [Cloudflare Worker](srm/cloudflare/README.md) | The Worker uses direct HTTP. An empty `OCR_URL` selects manual CAPTCHA entry. | A Durable Object stores the session and report data. |

For a manual sign-in, start with the CLI. For a manual API integration, use the Worker with `OCR_URL` left empty. The [OCR service](srm/ocr-service/README.md) is a separate, optional component.

## Reports

| Data | JSON field | CLI export | API |
| --- | --- | --- | --- |
| Attended hours, total hours, and attendance percentage by course | `attendance` | Yes | Yes |
| Course grades, credits, semester GPA, and cumulative GPA | `marks` | Yes | Yes |
| Internal marks and individual assessments where available | `internalMarks` | Yes | Yes |
| Attendance and internal marks joined by course code | `unifiedSubjects` | Yes | Yes |
| Exam date, session, venue, room, and seat where published | `examTimetable` | No | Yes |

The CLI export also includes `netId` and an ISO timestamp. An attendance entry looks like this example with fictional data.

```json
{
  "code": "DEMO101",
  "name": "Example Course",
  "attended": 18,
  "total": 20,
  "percentage": 90
}
```

## Run an API

Both servers use port `8787` by default. Start one at a time. Run each command block from the repository root.

### Local server

```sh
cd srm
npm ci
npx playwright install chromium
npm run dev
```

If Chrome or Edge is already available, you can skip the Chromium installation. See the [local setup and API reference](srm/README.md) for browser settings, request bodies, and session handling.

### Cloudflare Worker

```sh
cd srm/cloudflare
npm ci
npm run typecheck
npm run dev
```

The [Worker guide](srm/cloudflare/README.md) covers configuration, storage, and the deployment workflow.

### Check the service

Open [http://127.0.0.1:8787/health](http://127.0.0.1:8787/health) in your browser. A response with `"ok": true` confirms that the service is running. It does not test portal access.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The portal shows Google sign-in only | The expected NetID form may be unavailable. Use the official portal for your account. |
| A typed CAPTCHA fails on the local API | The browser refreshes the image during login. Use the CLI for manual entry or follow the Worker guide. |
| A report returns HTTP 401 | Discard the expired session and start a new login. Any included report may be stale. |
| An exam is missing from the JSON file | The CLI export omits the exam timetable. Use `GET /api/exam-timetable` after API login. |
| A report is empty or looks outdated | Check the official portal. Unpublished results or changes to the portal layout can affect parsing. |

## Development

The CLI and local server share the [report parsers](srm/cloudflare/src/scraper.ts) with the [Worker](srm/cloudflare/src/index.ts). The [browser login manager](srm/src/browser-login.ts) is specific to the local server.

Run both TypeScript checks from the repository root. Neither requires portal credentials.

```sh
cd srm
npm ci
npx tsc --noEmit
cd cloudflare
npm ci
npm run typecheck
```

Read the [security and privacy notes](SECURITY.md) before sharing logs, opening an issue, or hosting the API.

## License

[MIT](LICENSE) © 2026 coderaarav12.
