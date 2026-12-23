# Cloudflare Worker

[Project overview](../../README.md) · [API reference](../README.md) · [Security and privacy](../../SECURITY.md)

The Worker handles login and report requests over HTTPS. It uses a Durable Object for each session. It does not require Playwright, a Browser Rendering binding, or a separate KV namespace.

## Local development

Run these commands from the repository root with Node.js 22 or 24.

```sh
cd srm/cloudflare
npm ci
npm run typecheck
npm run dev
```

Use the address printed by Wrangler. The default port is `8787`, which the local Node.js server also uses. Check `GET /health` before trying any portal requests.

| Health response field | Meaning |
| --- | --- |
| `"loginMode": "http"` | The Worker expects a manually entered CAPTCHA. |
| `"loginMode": "http+ocr"` | An OCR URL is configured. The health check does not verify its availability. |

## Manual CAPTCHA and authentication

For manual input, leave `vars.OCR_URL` empty in your local [Wrangler configuration](wrangler.jsonc). Request `GET /api/captcha`, display `captchaDataUrl`, and keep the session cookie. Send the typed characters with the NetID and password to `POST /api/login` using that cookie.

The Worker uses the image associated with the pending session. If a new image is issued, discard the old answer. See the [API reference](../README.md#authentication-and-data-access) for example requests and report fields.

Use the `/api` prefix for application routes. The Worker has no `/api/session` endpoint. Its session cookie requires HTTPS and uses `SameSite=None`.

## Storage and configuration

| Setting | Role |
| --- | --- |
| `SRM_SESSION` | Durable Object binding for the `SrmSession` class |
| `v1` | SQLite-backed Durable Object migration in `wrangler.jsonc` |
| `OCR_URL` | Optional external service address. Leave empty for manual input. |
| `OCR_API_KEY` | Optional shared secret held outside the source tree |
| `OCR_MAX_ATTEMPTS` | Configured attempt limit for OCR, default 3 and maximum 5 |

The Durable Object stores pending login data, portal cookies, and the last report. An alarm checks active sessions every ten minutes. If a refresh fails, a 401 response can still include an older report. Use `POST /api/logout` to remove the stored data.

## Deployment

The [repository workflow](../../.github/workflows/deploy.yml) runs on every push to `main`, including documentation changes. It installs dependencies from the lockfile, runs the Worker type check, and deploys with Wrangler. Review the target account and Worker name before enabling it in a new repository.

The workflow reads `CF_API_TOKEN` and `CF_ACCOUNT_ID` from GitHub Actions secrets. If `OCR_API_KEY` is set, the workflow also syncs it to the Worker. If absent, that step leaves any existing Worker secret in place.

For a local build check without publishing, run the following command from `srm/cloudflare`.

```sh
npx wrangler deploy --dry-run
```

The Worker reflects the requesting browser origin and permits credentials. Restrict access and allowed origins at the hosting boundary before handling student records. See the [privacy notes](../../SECURITY.md) for deployment considerations.
