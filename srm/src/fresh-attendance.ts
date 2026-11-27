import http from "http";
import fs from "fs";
import path from "path";
import {
  DirectSrmScraper,
  StudentPortalData,
  cleanText,
  errMsg,
} from "../cloudflare/src/scraper.js";
import { BrowserLoginError, BrowserLoginManager } from "./browser-login.js";

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8787;
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:3000";
const KEEPALIVE_MS = Number(process.env.KEEPALIVE_MS || 10 * 60 * 1000);
const STORE_PATH = process.env.SESSION_STORE || path.resolve(".sessions.json");
const VERSION = "2.4.0";
const OCR_URL = (process.env.OCR_URL || "http://127.0.0.1:8790").replace(/\/+$/, "");
const OCR_API_KEY = process.env.OCR_API_KEY || "";
const OCR_MAX_ATTEMPTS = Math.min(10, Math.max(1, Number(process.env.OCR_MAX_ATTEMPTS || 5)));

async function solveCaptcha(image: string): Promise<string | null> {
  try {
    const response = await fetch(`${OCR_URL}/ocr`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(OCR_API_KEY ? { authorization: `Bearer ${OCR_API_KEY}` } : {}) },
      body: JSON.stringify({ image }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const data = await response.json() as { success?: boolean; text?: string };
    const text = cleanText(data.text || "");
    return data.success === false || !text ? null : text;
  } catch { return null; }
}

type SessionRecord = {
  cookies: [string, string][];
  authenticatedAt: number;
  lastUsedAt: number;
};

const sessions = new Map<string, SessionRecord>();
const cache = new Map<string, StudentPortalData>();
const loginManager = new BrowserLoginManager({
  idleMs: Number(process.env.LOGIN_IDLE_MS || 5 * 60 * 1000),
});

/* ------------------------------------------------------------------ */
/* Persistent session store                                            */
/* ------------------------------------------------------------------ */

function loadStore(): void {
  try {
    if (!fs.existsSync(STORE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, "utf8")) as {
      sessions?: Record<string, SessionRecord>;
    };
    for (const [sessionId, record] of Object.entries(raw.sessions || {})) {
      if (Array.isArray(record?.cookies) && record.cookies.length > 0) {
        sessions.set(sessionId, record);
      }
    }
    if (sessions.size > 0) {
      console.log(`[+] Restored ${sessions.size} stored portal session(s) from ${STORE_PATH}`);
    }
  } catch (error) {
    console.error(`[-] Could not read session store: ${errMsg(error)}`);
  }
}

function saveStore(): void {
  try {
    const payload = { version: VERSION, sessions: Object.fromEntries(sessions) };
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STORE_PATH);
  } catch (error) {
    console.error(`[-] Could not write session store: ${errMsg(error)}`);
  }
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function sessionCookie(sessionId: string, maxAgeSeconds = 60 * 60 * 24 * 365): string {
  return `srm_session_id=${encodeURIComponent(sessionId)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax`;
}

function expiredSessionCookie(): string {
  return "srm_session_id=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax";
}

function cookieSessionId(req: http.IncomingMessage): string | null {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)srm_session_id=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
    Vary: "Origin",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Session-Id",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/* ------------------------------------------------------------------ */
/* Portal data                                                         */
/* ------------------------------------------------------------------ */

async function getPortalData(
  sessionId: string
): Promise<{ state: "active" | "expired"; data: StudentPortalData; refreshed: boolean } | null> {
  const record = sessions.get(sessionId);

  if (record) {
    try {
      const refreshed = await DirectSrmScraper.scrapeWithAuthenticatedSession(record.cookies);
      record.cookies = refreshed.sessionEntries;
      record.lastUsedAt = Date.now();
      cache.set(sessionId, refreshed);
      saveStore();
      return { state: "active", data: refreshed, refreshed: true };
    } catch {
      sessions.delete(sessionId);
      saveStore();
    }
  }

  const cached = cache.get(sessionId);
  return cached ? { state: "expired", data: cached, refreshed: false } : null;
}

/* ------------------------------------------------------------------ */
/* Keep-alive: this is what makes the login effectively permanent      */
/* ------------------------------------------------------------------ */

async function keepAliveTick(): Promise<void> {
  for (const [sessionId, record] of sessions) {
    const ping = await DirectSrmScraper.pingAuthenticatedSession(record.cookies);
    if (ping.valid) {
      record.cookies = ping.cookies;
      record.lastUsedAt = Date.now();
    } else {
      sessions.delete(sessionId);
      console.log(`[-] Portal session ${sessionId} expired; a new login is required`);
    }
  }
  saveStore();
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      Vary: "Origin",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Session-Id",
    });
    return res.end();
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, {
      ok: true,
      service: "srm-portal-local-server",
      version: VERSION,
      loginMode: "browser",
      storedSessions: sessions.size,
    });
  }

  /* --- CAPTCHA ---------------------------------------------------- */
  if (req.method === "GET" && (url.pathname === "/captcha" || url.pathname === "/api/captcha")) {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(req) || crypto.randomUUID();
    try {
      const { captchaImageBase64 } = await loginManager.start(sessionId);
      return sendJson(res, {
        success: true,
        sessionId,
        loginMode: "browser",
        expiresInSeconds: 300,
        captchaImage: captchaImageBase64,
        captchaDataUrl: `data:image/png;base64,${captchaImageBase64}`,
      }, 200, { "Set-Cookie": sessionCookie(sessionId) });
    } catch (error) {
      return sendJson(res, { success: false, error: `Failed to fetch captcha: ${errMsg(error)}` }, 500);
    }
  }

  /* --- LOGIN ------------------------------------------------------ */
  if (req.method === "POST" && (url.pathname === "/login" || url.pathname === "/api/login")) {
    let sessionId = cookieSessionId(req) || crypto.randomUUID();
    try {
      const payload = JSON.parse((await readBody(req)) || "{}");
      const netId = cleanText(String(payload.netId || ""));
      const password = String(payload.password || "");
      let captcha = cleanText(String(payload.captcha || ""));
      sessionId = String(payload.sessionId || sessionId);

      if (!netId || !password) {
        return sendJson(res, { success: false, error: "netId and password required" }, 400);
      }

      let image = (await loginManager.refreshCaptcha(sessionId).catch(() => null))?.captchaImageBase64;
      if (image) captcha = await solveCaptcha(image) || captcha;
      let cookies: [string, string][] | undefined;
      for (let attempt = 1; attempt <= OCR_MAX_ATTEMPTS; attempt++) {
        try { cookies = (await loginManager.submit(sessionId, netId, password, captcha)).cookies; break; }
        catch (error) {
          if (!(error instanceof BrowserLoginError) || error.code !== "LOGIN_FAILED" || !/captcha/i.test(error.message) || attempt >= OCR_MAX_ATTEMPTS) throw error;
          image = error.captchaImageBase64;
          if (!image) throw error;
          captcha = (await solveCaptcha(image)) || "";
          if (!captcha) throw error;
        }
      }
      if (!cookies) throw new Error("Login retry limit reached");
      const result = await DirectSrmScraper.scrapeWithAuthenticatedSession(cookies);

      sessions.set(sessionId, {
        cookies: result.sessionEntries,
        authenticatedAt: Date.now(),
        lastUsedAt: Date.now(),
      });
      cache.set(sessionId, result);
      saveStore();

      return sendJson(res, {
        success: true,
        message: "Login successful",
        sessionId,
        attendance: result.attendance,
        attendanceOutput: result.attendanceOutput,
        marks: result.marks,
        marksOutput: result.marksOutput,
        internalMarks: result.internalMarks,
        internalMarksOutput: result.internalMarksOutput,
        examTimetable: result.examTimetable,
        examTimetableOutput: result.examTimetableOutput,
        unifiedSubjects: result.unifiedSubjects,
      }, 200, { "Set-Cookie": sessionCookie(sessionId) });
    } catch (error) {
      const freshCaptcha =
        error instanceof BrowserLoginError && error.captchaImageBase64
          ? error.captchaImageBase64
          : (await loginManager.refreshCaptcha(sessionId).catch(() => null))?.captchaImageBase64;

      return sendJson(res, {
        success: false,
        error: errMsg(error),
        errorCode: error instanceof BrowserLoginError ? error.code : "LOGIN_FAILED",
        requiresCaptcha: true,
        sessionId,
        captchaImage: freshCaptcha,
        captchaDataUrl: freshCaptcha ? `data:image/png;base64,${freshCaptcha}` : undefined,
      }, 400, { "Set-Cookie": sessionCookie(sessionId) });
    }
  }

  /* --- SESSION STATUS (optional convenience endpoint) ------------- */
  if (req.method === "GET" && (url.pathname === "/session" || url.pathname === "/api/session")) {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(req);
    if (!sessionId) {
      return sendJson(res, { success: true, authenticated: false });
    }
    const record = sessions.get(sessionId);
    return sendJson(res, {
      success: true,
      sessionId,
      authenticated: Boolean(record),
      authenticatedAt: record?.authenticatedAt,
      lastUsedAt: record?.lastUsedAt,
    });
  }

  /* --- DATA ------------------------------------------------------- */
  const dataRoutes: Record<string, (data: StudentPortalData) => Record<string, unknown>> = {
    "/attendance": (data) => ({
      attendance: data.attendance,
      attendanceOutput: data.attendanceOutput,
    }),
    "/api/attendance": (data) => ({
      attendance: data.attendance,
      attendanceOutput: data.attendanceOutput,
    }),
    "/marks": (data) => ({ marks: data.marks, marksOutput: data.marksOutput }),
    "/api/marks": (data) => ({ marks: data.marks, marksOutput: data.marksOutput }),
    "/internal-marks": (data) => ({
      internalMarks: data.internalMarks,
      internalMarksOutput: data.internalMarksOutput,
      unifiedSubjects: data.unifiedSubjects,
    }),
    "/api/internal-marks": (data) => ({
      internalMarks: data.internalMarks,
      internalMarksOutput: data.internalMarksOutput,
      unifiedSubjects: data.unifiedSubjects,
    }),
    "/exam-timetable": (data) => ({ examTimetable: data.examTimetable, examTimetableOutput: data.examTimetableOutput }),
    "/api/exam-timetable": (data) => ({ examTimetable: data.examTimetable, examTimetableOutput: data.examTimetableOutput }),
  };

  const dataRoute = dataRoutes[url.pathname];
  if (req.method === "GET" && dataRoute) {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(req);
    const result = sessionId ? await getPortalData(sessionId) : null;
    const data = result?.data;

    if (data && result.state === "active") {
      return sendJson(res, {
        success: true,
        ...dataRoute(data),
        cached: !result.refreshed,
        refreshed: result.refreshed,
      });
    }

    if (data && result.state === "expired") {
      return sendJson(res, {
        success: false,
        error: "Portal session expired. Please log in again.",
        errorCode: "SESSION_EXPIRED",
        sessionExpired: true,
        staleDataAvailable: true,
        ...dataRoute(data),
      }, 401, { "Set-Cookie": expiredSessionCookie() });
    }

    return sendJson(res, {
      success: false,
      error: "No active session found. Please log in again.",
      errorCode: "SESSION_NOT_FOUND",
      sessionExpired: true,
    }, 401);
  }

  /* --- LOGOUT ----------------------------------------------------- */
  if (req.method === "POST" && (url.pathname === "/logout" || url.pathname === "/api/logout")) {
    let sessionId = cookieSessionId(req) || "";
    try {
      const payload = JSON.parse((await readBody(req)) || "{}");
      sessionId = String(payload.sessionId || sessionId);
    } catch {}

    if (sessionId) {
      sessions.delete(sessionId);
      cache.delete(sessionId);
      await loginManager.close(sessionId);
      saveStore();
    }
    return sendJson(res, { success: true, message: "Logged out successfully" }, 200, {
      "Set-Cookie": expiredSessionCookie(),
    });
  }

  sendJson(res, { success: false, error: "Not found" }, 404);
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

loadStore();

server.listen(PORT, () => {
  console.log(`[+] SRM Portal Local API running on http://localhost:${PORT}`);
  console.log(`[+] Login mode: real browser (captcha once, then cookie reuse)`);
  console.log(`[+] Keep-alive every ${Math.round(KEEPALIVE_MS / 60000)} min, store: ${STORE_PATH}`);
});

const keepAliveTimer = setInterval(() => {
  keepAliveTick().catch((error) => console.error(`[-] Keep-alive failed: ${errMsg(error)}`));
}, KEEPALIVE_MS);
keepAliveTimer.unref?.();

async function shutdown(): Promise<void> {
  clearInterval(keepAliveTimer);
  saveStore();
  await loginManager.closeAll().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref?.();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
