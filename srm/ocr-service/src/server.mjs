import http from "node:http";
import { initCaptchaOcr, resolveModelPath, solveCaptcha } from "./captcha-ocr.mjs";

const PORT = Number(process.env.OCR_PORT || process.env.PORT || 8790);
const HOST = process.env.OCR_HOST || "0.0.0.0";
const API_KEY = process.env.OCR_API_KEY || "";
const MAX_BODY_BYTES = Number(process.env.OCR_MAX_BODY_BYTES || 2 * 1024 * 1024);

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, x-api-key",
  "access-control-max-age": "86400",
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...CORS_HEADERS,
  });
  res.end(payload);
}

function isAuthorized(req) {
  if (!API_KEY) return true;
  const authorization = String(req.headers.authorization || "");
  const bearer = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  const provided = String(req.headers["x-api-key"] || bearer);
  return provided === API_KEY;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    sendJson(res, 200, {
      ok: true,
      service: "srm-captcha-ocr",
      model: resolveModelPath(),
      auth: Boolean(API_KEY),
    });
    return;
  }

  if (
    req.method === "POST" &&
    (url.pathname === "/ocr" || url.pathname === "/api/ocr")
  ) {
    if (!isAuthorized(req)) {
      sendJson(res, 401, { success: false, error: "Unauthorized" });
      return;
    }

    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const image = body.image || body.captchaImage || body.captchaDataUrl;
      const startedAt = Date.now();
      const result = await solveCaptcha(image);
      sendJson(res, 200, {
        success: true,
        text: result.text,
        confidence: result.confidence,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      sendJson(res, 400, {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  sendJson(res, 404, { success: false, error: "Not found" });
});

server.requestTimeout = 30_000;
server.headersTimeout = 35_000;

try {
  const info = await initCaptchaOcr();
  console.log(`[+] model loaded: ${info.modelPath}`);
  server.listen(PORT, HOST, () => {
    console.log(
      `[+] OCR service listening on http://${HOST}:${PORT} (auth ${API_KEY ? "on" : "off"})`
    );
  });
} catch (error) {
  console.error(`[-] failed to start OCR service: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.log(`[+] received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
