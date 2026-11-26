# SRM CAPTCHA OCR service

A tiny standalone HTTP service that solves SRM student-portal CAPTCHAs with the
ONNX model from [`meetox80/captcha-onnx-ocr`](https://github.com/meetox80/captcha-onnx-ocr).

It exists because the model is **95 MB** (`onnxruntime-node` + native `sharp`),
which cannot fit inside a Cloudflare Worker. The Worker calls this service over
HTTPS and does the browser login itself.

## Requirements

- Node.js **20+** (22 recommended)
- ~1 GB RAM and ~1 GB disk (the model is 95 MB, ONNX runtime needs headroom)
- Outbound HTTPS for the one-time model download
- A public HTTPS URL (reverse proxy + TLS) if the Worker is remote

## Setup

```bash
cd srm/ocr-service
npm install
npm run fetch:model        # downloads models/captcha.onnx (95 MB)
cp .env.example .env       # set OCR_API_KEY
npm start
```

`npm run fetch:model` pulls the real model from the project's Git LFS media URL.
If you already have `captcha.onnx`, put it at `models/captcha.onnx` or point
`CAPTCHA_MODEL_PATH` at it.

> **npm 11 note:** newer npm versions block package install scripts by default.
> If `onnxruntime-node` or `sharp` fail to load, run:
>
> ```bash
> npm approve-scripts onnxruntime-node sharp
> npm rebuild onnxruntime-node sharp
> ```

## API

### `GET /health`

```json
{ "ok": true, "service": "srm-captcha-ocr", "model": "/app/models/captcha.onnx", "auth": true }
```

### `POST /ocr`

Request (data URL or raw base64):

```json
{ "image": "data:image/png;base64,...." }
```

Response:

```json
{ "success": true, "text": "ny85Qy", "confidence": 0.9821, "durationMs": 41 }
```

If `OCR_API_KEY` is set, every request must include either:

```
Authorization: Bearer <key>
```

or

```
x-api-key: <key>
```

## Test it

```bash
curl -s http://127.0.0.1:8790/health

IMG=$(base64 -w0 examples/sample-captcha.png)
curl -s -X POST http://127.0.0.1:8790/ocr \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $OCR_API_KEY" \
  -d "{\"image\":\"data:image/png;base64,$IMG\"}"
```

`examples/sample-captcha.png` must return `ny85Qy`.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `OCR_PORT` | `8790` | Listen port |
| `OCR_HOST` | `0.0.0.0` | Bind address |
| `OCR_API_KEY` | empty | Shared secret; empty disables auth (do not expose publicly) |
| `CAPTCHA_MODEL_PATH` | `models/captcha.onnx` | Model location |
| `CAPTCHA_MODEL_URL` | upstream LFS URL | Used by `npm run fetch:model` |
| `OCR_MAX_BODY_BYTES` | `2097152` | Request body limit |

## Docker

```bash
docker build -t srm-captcha-ocr .
docker run -d --name srm-captcha-ocr \
  -p 127.0.0.1:8790:8790 \
  -e OCR_API_KEY=change-me \
  --restart unless-stopped \
  srm-captcha-ocr
```

The image bakes the model in at build time.

## systemd

`/etc/systemd/system/srm-captcha-ocr.service`:

```ini
[Unit]
Description=SRM CAPTCHA OCR service
After=network.target

[Service]
Type=simple
User=www-data
WorkingDirectory=/opt/srm-captcha-ocr
EnvironmentFile=/opt/srm-captcha-ocr/.env
ExecStart=/usr/bin/node src/server.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now srm-captcha-ocr
sudo journalctl -u srm-captcha-ocr -f
```

## Reverse proxy

Caddy (automatic TLS):

```caddyfile
ocr.example.com {
    reverse_proxy 127.0.0.1:8790
}
```

Nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name ocr.example.com;

    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        client_max_body_size 2m;
    }
}
```

Keep `8790` firewalled from the public internet and only expose the proxy.

## Wire it into the Worker

1. Set `vars.OCR_URL` in `srm/cloudflare/wrangler.jsonc` to the public URL,
   e.g. `https://ocr.example.com`.
2. Store the key as a Worker secret:

   ```bash
   cd srm/cloudflare
   npx wrangler secret put OCR_API_KEY
   ```

3. Deploy (`git push` to `main` or `npx wrangler deploy`).

Once `OCR_URL` is set:

- `GET /api/captcha` is unchanged — it never calls this service.
- `POST /api/login` sends the stored CAPTCHA image here, then submits. If the
  portal rejects the answer it reloads and re-solves up to `OCR_MAX_ATTEMPTS`
  (default 3) times.
- If the service is down or `OCR_URL` is unset, the Worker falls back to the
  human CAPTCHA — a misconfiguration cannot break login.

Optional: `OCR_MAX_ATTEMPTS` (default `3`) controls how many automatic attempts
the Worker makes.

## Resource notes

- The model is loaded once at startup; the first request after boot is fast
  because the service warms it up.
- Inference is serialized internally to keep CPU/memory predictable.
- A single small VPS (1 vCPU / 1 GB RAM) is enough for a student-sized workload.
