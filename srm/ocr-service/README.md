# Optional OCR service

[Project overview](../../README.md) · [Local API](../README.md) · [Cloudflare Worker](../cloudflare/README.md)

This separate Node.js service reads CAPTCHA images using an ONNX model. The command-line scraper always uses manual entry. The local API and Worker have their own settings for this service.

## Components

| File | Purpose |
| --- | --- |
| [HTTP server](src/server.mjs) | Request handling, authentication, and body size limits |
| [Image processing](src/captcha-ocr.mjs) | Model loading and image processing |
| [Model download script](scripts/fetch-model.mjs) | Retrieves the external model used by the service |
| [Environment example](.env.example) | Configuration names and sample values |
| [Dockerfile](Dockerfile) | Container build and health check |

The package requires Node.js 20 or later and native dependencies for ONNX Runtime and Sharp. Model weights come from [meetox80/captcha-onnx-ocr](https://github.com/meetox80/captcha-onnx-ocr) and are separate from this repository. The Docker build downloads the model into the image.

## Configuration

The server reads the process environment. Copying `.env.example` alone does not load the values into `npm start`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OCR_HOST` | `0.0.0.0` | Listening address |
| `OCR_PORT` | `PORT` or `8790` | HTTP port |
| `OCR_API_KEY` | Unset | Shared credential for image requests |
| `OCR_MAX_BODY_BYTES` | `2097152` | Maximum request size in bytes |
| `CAPTCHA_MODEL_PATH` | `models/captcha.onnx` | Model file location |
| `CAPTCHA_MODEL_URL` | Upstream model URL | Source used by the download script |

## Service boundaries

The service expects an image. Portal credentials, student reports, and session cookies do not belong in image requests. Keep the service private and limit access to trusted callers.

- `GET /health` returns the service name, local model path, and whether authentication is enabled. The health endpoint is unauthenticated.
- `POST /ocr` and `POST /api/ocr` accept image requests. Without `OCR_API_KEY`, these routes accept unauthenticated requests. A configured key is required for both routes.

Review the [deployment checklist](SETUP-PROMPT.md) and [privacy notes](../../SECURITY.md) before running the service on a network.
