# Deployment prompt — SRM CAPTCHA OCR service

Copy everything in this file into your server AI. It is self-contained.

---

You are deploying a small Node.js microservice on a Linux server. It solves SRM
student-portal CAPTCHA images with an ONNX model. A Cloudflare Worker will call
it over HTTPS. Do **not** modify the Worker or any frontend code.

## What you are deploying

A folder called `ocr-service/` (you were sent it as a tarball or over SCP):

```
ocr-service/
├── src/captcha-ocr.mjs     # ONNX inference + image preprocessing
├── src/server.mjs          # HTTP API
├── scripts/fetch-model.mjs # downloads models/captcha.onnx (95,401,304 bytes)
├── examples/sample-captcha.png
├── package.json
├── Dockerfile
├── .env.example
├── SETUP-PROMPT.md         # this file
└── README.md
```

It exposes:

- `GET /health` → `{"ok":true,...}`
- `POST /ocr` with `{"image":"data:image/png;base64,..."}` →
  `{"success":true,"text":"ny85Qy","confidence":0.98,"durationMs":41}`
- Auth via `Authorization: Bearer <OCR_API_KEY>` or `x-api-key: <OCR_API_KEY>`

## Server requirements

- Linux x86_64 (Ubuntu 22.04/24.04 or Debian 12 recommended)
- Node.js 20+ (22 recommended)
- 1 vCPU / 1 GB RAM minimum (2 GB recommended)
- ~1 GB free disk
- Outbound HTTPS for the one-time model download
- A domain or subdomain for TLS, e.g. `ocr.example.com`
- Port 8790 available locally

## Steps

### 1. Get the files

You need the `srm/ocr-service` folder on the server, at `/opt/srm-captcha-ocr`.
The person deploying this will send it to you as a tarball or over SCP — do not
try to clone GitHub for it.

**Option A — tarball (most common)**

The person sends `ocr-service.tar.gz`. Then:

```bash
mkdir -p /opt/srm-captcha-ocr
tar -xzf ocr-service.tar.gz -C /opt/srm-captcha-ocr --strip-components=1
cd /opt/srm-captcha-ocr
```

If it arrives as a bare folder rather than `ocr-service/`, drop `--strip-components=1`.

**Option B — SCP from your own machine**

```bash
scp -r ./srm/ocr-service/. user@your-server:/opt/srm-captcha-ocr
```

**Option C — git clone, only if the sender says the repo is pushed**

```bash
git clone https://github.com/coderaarav12/srm_student_portal_scraper.git /tmp/srm-repo
cp -r /tmp/srm-repo/srm/ocr-service/. /opt/srm-captcha-ocr/
```

Whatever the method, this layout must exist when you are done:

```bash
ls -l /opt/srm-captcha-ocr
# Dockerfile  README.md  examples/  package.json  scripts/  src/
```

If `examples/sample-captcha.png` is missing, ask for it — it is your acceptance
test fixture and it is not downloadable.

### 2. Install dependencies

```bash
cd /opt/srm-captcha-ocr
npm install
```

If npm 11 blocks install scripts:

```bash
npm approve-scripts onnxruntime-node sharp
npm rebuild onnxruntime-node sharp
```

On older npm (< 11) that command does not exist — just run
`npm rebuild onnxruntime-node sharp` and move on.

Confirm the native modules load:

```bash
node -e "import('sharp').then(()=>console.log('sharp ok'))"
node -e "import('onnxruntime-node').then(()=>console.log('ort ok'))"
```

If either fails, the prebuilt binary for your platform did not install. Report
the exact error rather than editing the source.

### 3. Download the model

```bash
npm run fetch:model
ls -l models/captcha.onnx   # must be exactly 95401304 bytes
```

If the download fails, the expected file is the Git LFS object for
`models/captcha.onnx` in `https://github.com/meetox80/captcha-onnx-ocr`.
You can also upload `captcha.onnx` manually to `models/captcha.onnx`.

### 4. Configure

```bash
cp .env.example .env
```

Generate a strong key and set it:

```bash
KEY=$(openssl rand -hex 32)
sed -i "s/^OCR_API_KEY=.*/OCR_API_KEY=$KEY/" .env
echo "OCR_API_KEY=$KEY"
```

Save that key — the Worker owner needs it. Keep `.env` readable only by the
service user:

```bash
chmod 600 .env
```

### 5. Run it as a service

Create `/etc/systemd/system/srm-captcha-ocr.service`:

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
sudo chown -R www-data:www-data /opt/srm-captcha-ocr
sudo systemctl daemon-reload
sudo systemctl enable --now srm-captcha-ocr
sudo systemctl status srm-captcha-ocr --no-pager
```

(If you prefer Docker, use the included `Dockerfile` instead; expose it only on
`127.0.0.1:8790`.)

### 6. Verify locally

```bash
cd /opt/srm-captcha-ocr
set -a; . ./.env; set +a   # put OCR_API_KEY into this shell
curl -s http://127.0.0.1:8790/health
```

Expected: `{"ok":true,"service":"srm-captcha-ocr",...}`

Then run the OCR acceptance test:

```bash
cd /opt/srm-captcha-ocr
IMG=$(base64 -w0 examples/sample-captcha.png)
curl -s -X POST http://127.0.0.1:8790/ocr \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $OCR_API_KEY" \
  -d "{\"image\":\"data:image/png;base64,$IMG\"}"
```

**Required result:** `"success":true` and `"text":"ny85Qy"` (confidence near 0.99).
This is a real SRM portal CAPTCHA, so a wrong text here means the model or its
preprocessing is broken — stop and report it.

Also confirm auth works:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8790/ocr \
  -H 'content-type: application/json' -d '{"image":"x"}'
# must be 401
```

### 7. Put it behind HTTPS

Use Caddy (easiest) or Nginx with a certificate for your subdomain.

Caddy:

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

Firewall: allow 80/443 publicly, but **do not** expose 8790 publicly:

```bash
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw deny 8790/tcp
```

### 8. Verify from outside

From a different machine (set the key first — it is not exported to your shell):

```bash
export OCR_API_KEY='<the key from step 4>'
curl -s https://ocr.example.com/health
IMG=$(base64 -w0 examples/sample-captcha.png)
curl -s -X POST https://ocr.example.com/ocr \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $OCR_API_KEY" \
  -d "{\"image\":\"data:image/png;base64,$IMG\"}"
```

## Acceptance criteria

Report back only when all are true:

1. `systemctl status srm-captcha-ocr` is `active (running)`.
2. `GET /health` returns `ok:true` over HTTPS.
3. `POST /ocr` on `examples/sample-captcha.png` returns `text: "ny85Qy"`.
4. A request without the key returns HTTP `401`.
5. The service survives a reboot (`systemctl is-enabled srm-captcha-ocr`).
6. Port 8790 is not reachable from the public internet.

## Final deliverables

Reply with:

- Public base URL (e.g. `https://ocr.example.com`)
- The `OCR_API_KEY` value
- Output of the acceptance tests above
- OS, Node version, and whether you used systemd or Docker

## What happens next (do not do this yourself)

Once you report the URL and key, the Worker owner will:

1. Set `OCR_URL` in `srm/cloudflare/wrangler.jsonc` to your public base URL.
2. Run `npx wrangler secret put OCR_API_KEY` with your key.
3. Deploy the Worker.

After that the Worker calls `POST /ocr` **only when a user submits the login
form** — never when the CAPTCHA image is first fetched — and re-solves up to 3
times if the portal rejects an answer. If your service ever goes down, the
Worker silently falls back to the human CAPTCHA, so an outage on your box
degrades auto-solve rather than breaking login.

## Health check you can re-run later

```bash
set -a; . /opt/srm-captcha-ocr/.env; set +a
systemctl is-active srm-captcha-ocr
curl -s https://ocr.example.com/health
```

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `CAPTCHA model not found at ...` | `npm run fetch:model` did not run or wrote elsewhere; check `models/captcha.onnx` is 95,401,304 bytes |
| `Cannot find module 'onnxruntime-node'` | install scripts blocked; run the rebuild command in step 2 |
| `401 Unauthorized` from your own test | shell does not have `OCR_API_KEY` exported; re-run the `set -a; . ./.env; set +a` line |
| `EADDRINUSE` | port 8790 already taken; change `OCR_PORT` in `.env` and the proxy |
| Worker says `OCR unreachable` | proxy not serving HTTPS, wrong `OCR_URL`, or firewall blocking 443 |
| Wrong text on the sample | model file truncated/corrupt — re-download and re-verify the byte count |

## Do not

- Do not modify the Worker or frontend.
- Do not expose port 8790 without the reverse proxy.
- Do not run the service as root.
- Do not commit `.env` or `models/captcha.onnx` to git.
