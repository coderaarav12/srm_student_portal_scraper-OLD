import { DurableObject } from "cloudflare:workers";
import {
  DirectSrmScraper,
  PortalAuthError,
  AttendanceRow,
  MarksReport,
  InternalMarkRow,
  UnifiedSubjectRecord,
  StoredPortalSession,
  cleanText,
  errCode,
  errMsg,
} from "./scraper.js";

const KEEPALIVE_MS = 10 * 60 * 1000;
const SESSION_POOL_SIZE = 2;
const SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export interface Env {
  SRM_SESSION: DurableObjectNamespace;
  CACHE?: KVNamespace;
  /** Base URL of the standalone OCR service, e.g. https://ocr.example.com */
  OCR_URL?: string;
  /** Shared secret sent to the OCR service as a Bearer token. */
  OCR_API_KEY?: string;
  /** Automatic OCR retries per login (default 3). */
  OCR_MAX_ATTEMPTS?: string;
}

export interface CacheEntry {
  attendance: AttendanceRow[];
  marks?: MarksReport;
  internalMarks?: InternalMarkRow[];
  unifiedSubjects?: UnifiedSubjectRecord[];
  sessionEntries?: [string, string][];
  authenticatedAt?: number;
  lastUsedAt?: number;
  timestamp: number;
  attendanceOutput: string;
  marksOutput?: string;
  internalMarksOutput?: string;
  examTimetable?: import("./scraper.js").ExamTimetableRow[];
  examTimetableOutput?: string;
}

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    "access-control-allow-origin": origin || "*",
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-session-id",
    "access-control-max-age": "86400",
  };
}

function sessionCookie(sessionId: string, maxAgeSeconds = SESSION_COOKIE_MAX_AGE_SECONDS): string {
  return `srm_session_id=${encodeURIComponent(sessionId)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None`;
}

function expiredSessionCookie(): string {
  return "srm_session_id=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None";
}

function cookieSessionId(request: Request): string | null {
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(/(?:^|;\s*)srm_session_id=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * Sends a CAPTCHA image to the standalone OCR service and returns the text.
 * Returns null when OCR is not configured or the service is unavailable, so the
 * Worker can fall back to asking the user.
 */
async function solveCaptchaRemote(env: Env, imageBase64: string): Promise<string | null> {
  const baseUrl = (env.OCR_URL || "").trim();
  if (!baseUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/ocr`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(env.OCR_API_KEY ? { authorization: `Bearer ${env.OCR_API_KEY}` } : {}),
      },
      body: JSON.stringify({ image: imageBase64 }),
      signal: controller.signal,
    });
    if (!response.ok) return null;

    const data = (await response.json()) as { success?: boolean; text?: string };
    const text = cleanText(String(data.text || ""));
    return data.success !== false && text ? text : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export class SrmSession extends DurableObject<Env> {
  private cache: KVNamespace | Map<string, string>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.cache = env.CACHE || new Map();
  }

  /**
   * Login steps must not overlap for the same session: two concurrent
   * /api/captcha calls would otherwise overwrite each other's pending session.
   */
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const headers = corsHeaders(request.headers.get("origin"));

    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers });
      }

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, version: "2.8.0", loginMode: this.loginMode() }, 200, headers);
      }

      if (request.method === "GET" && (url.pathname === "/captcha" || url.pathname === "/api/captcha")) {
        return this.serialize(() => this.handleCaptcha(request));
      }

      if (request.method === "POST" && (url.pathname === "/login" || url.pathname === "/api/login")) {
        return this.serialize(() => this.handleLogin(request));
      }

      if (request.method === "GET" && (url.pathname === "/attendance" || url.pathname === "/api/attendance")) {
        return this.handleAttendance(request);
      }

      if (request.method === "GET" && (url.pathname === "/marks" || url.pathname === "/api/marks")) {
        return this.handleMarks(request);
      }

      if (request.method === "GET" && (url.pathname === "/internal-marks" || url.pathname === "/api/internal-marks")) {
        return this.handleInternalMarks(request);
      }
      if (request.method === "GET" && (url.pathname === "/exam-timetable" || url.pathname === "/api/exam-timetable")) {
        return this.handleExamTimetable(request);
      }

      if (request.method === "POST" && (url.pathname === "/logout" || url.pathname === "/api/logout")) {
        return this.serialize(() => this.handleLogout(request));
      }

      return jsonResponse({ success: false, error: "Not found" }, 404, headers);
    } catch (error) {
      return jsonResponse({ success: false, error: errMsg(error) }, 500, headers);
    }
  }

  private async handleCaptcha(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId") || crypto.randomUUID();
    const headers = corsHeaders(request.headers.get("origin"));

    try {
      // Plain HTTP: fetch the login page, capture the WAF cookie, the
      // server-issued secureToken and the guard tokens, then download the
      // CAPTCHA with the X-Domain-Proof header the page's own JS uses.
      const portal = await DirectSrmScraper.fetchCaptchaSession();
      const captchaImageBase64 = portal.captchaImageBase64 || "";

      // No OCR here — only remember the pending portal session. Solving
      // happens in /api/login, once the credentials are actually submitted.
      await this.ctx.storage.put(`httpsession:${sessionId}`, JSON.stringify(portal)).catch(() => {});
      await this.setAlarm();

      return jsonResponse({
        success: true,
        sessionId,
        loginMode: this.loginMode(),
        expiresInSeconds: 300,
        captchaImage: captchaImageBase64,
        captchaDataUrl: `data:image/png;base64,${captchaImageBase64}`,
      }, 200, { ...headers, "set-cookie": sessionCookie(sessionId) });
    } catch (err) {
      return jsonResponse({
        success: false,
        error: `Failed to fetch captcha: ${errMsg(err)}`,
        errorCode: "CAPTCHA_FETCH_FAILED",
        retryable: true,
      }, 502, headers);
    }
  }

  private async readPortalSession(sessionId: string): Promise<StoredPortalSession | null> {
    const raw = await this.ctx.storage.get<string>(`httpsession:${sessionId}`).catch(() => undefined);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredPortalSession;
    } catch {
      return null;
    }
  }

  private async storePortalSession(sessionId: string, portal: StoredPortalSession): Promise<string> {
    await this.ctx.storage.put(`httpsession:${sessionId}`, JSON.stringify(portal)).catch(() => {});
    await this.setAlarm();
    return portal.captchaImageBase64 || "";
  }

  private async handleLogin(request: Request): Promise<Response> {
    const headers = corsHeaders(request.headers.get("origin"));
    const rawBody = await request.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(rawBody || "{}");
    } catch {
      return jsonResponse({ success: false, error: "Invalid JSON body" }, 400, headers);
    }

    const netId = cleanText(String(body.netId || ""));
    const password = String(body.password || "");
    const manualCaptcha = cleanText(String(body.captcha || ""));
    const sessionId = body.sessionId ? String(body.sessionId) : cookieSessionId(request) || crypto.randomUUID();

    if (!netId || !password) {
      return jsonResponse({ success: false, error: "netId and password are required" }, 400, headers);
    }

    const ocrEnabled = Boolean((this.env.OCR_URL || "").trim());

    // The pending HTTP session created by GET /api/captcha: the portal cookies,
    // the server-issued tokens and the exact image the client was shown. OCR is
    // only allowed now, because the credentials have actually been submitted —
    // the service is never called from GET /api/captcha.
    let portal = await this.readPortalSession(sessionId);

    // A client that posts without asking for a CAPTCHA first still works: fetch
    // a session on its behalf.
    if (!portal) {
      portal = await DirectSrmScraper.fetchCaptchaSession().catch(() => null);
      if (portal) await this.storePortalSession(sessionId, portal);
    }

    let captcha = "";
    let solvedByOcr = false;

    // When OCR is available it wins over a typed answer: both describe the same
    // image, but the service is the more reliable reader.
    if (ocrEnabled && portal?.captchaImageBase64) {
      const solved = await solveCaptchaRemote(this.env, portal.captchaImageBase64);
      if (solved) {
        captcha = solved;
        solvedByOcr = true;
      }
    }

    // OCR is off or unreachable — fall back to what the human typed for it.
    if (!captcha && manualCaptcha) {
      captcha = manualCaptcha;
    }

    if (!captcha || !portal) {
      // Nothing usable to submit. Hand back a fresh CAPTCHA (and its OCR read,
      // when available) so the client can retry immediately.
      const fresh = await DirectSrmScraper.fetchCaptchaSession().catch(() => null);
      const freshImage = fresh ? await this.storePortalSession(sessionId, fresh) : "";
      const freshText = freshImage && ocrEnabled ? await solveCaptchaRemote(this.env, freshImage) : null;
      return jsonResponse({
        success: false,
        error: "Captcha required",
        errorCode: "CAPTCHA_REQUIRED",
        requiresCaptcha: true,
        ocr: Boolean(freshText),
        captchaText: freshText || undefined,
        sessionId,
        captchaImage: freshImage || undefined,
        captchaDataUrl: freshImage ? `data:image/png;base64,${freshImage}` : undefined,
      }, 400, { ...headers, "set-cookie": sessionCookie(sessionId) });
    }

    // An OCR answer can be retried with a fresh CAPTCHA a few times because a
    // wrong guess is cheap; a human answer gets exactly one shot.
    const maxAttempts = solvedByOcr ? this.ocrMaxAttempts() : 1;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // Plain HTTP login: submits the form with the secureToken and the guard
        // tokens captured with the image, then scrapes with the cookies it got.
        const result = await DirectSrmScraper.submitLoginAndScrape(portal, netId, password, captcha);

        const cacheEntry: CacheEntry = {
          attendance: result.attendance,
          marks: result.marks,
          internalMarks: result.internalMarks,
          unifiedSubjects: result.unifiedSubjects,
          sessionEntries: result.sessionEntries,
          authenticatedAt: Date.now(),
          lastUsedAt: Date.now(),
          timestamp: Date.now(),
          attendanceOutput: result.attendanceOutput,
          marksOutput: result.marksOutput,
          internalMarksOutput: result.internalMarksOutput,
          examTimetable: result.examTimetable,
          examTimetableOutput: result.examTimetableOutput,
        };

        await this.ctx.storage.put(`portaldata:${sessionId}`, JSON.stringify(cacheEntry));
        await this.ctx.storage.delete(`portalsession:${sessionId}`);
        await this.ctx.storage.delete(`httpsession:${sessionId}`).catch(() => {});
        await this.setAlarm();

        return jsonResponse({
          success: true,
          message: "Login successful",
          sessionId,
          attempts: attempt,
          attendance: result.attendance,
          attendanceOutput: result.attendanceOutput,
          marks: result.marks,
          marksOutput: result.marksOutput,
          internalMarks: result.internalMarks,
          internalMarksOutput: result.internalMarksOutput,
          examTimetable: result.examTimetable,
          examTimetableOutput: result.examTimetableOutput,
          unifiedSubjects: result.unifiedSubjects,
        }, 200, { ...headers, "set-cookie": sessionCookie(sessionId) });
      } catch (loginErr) {
        lastError = loginErr;

        const rejectedByPortal =
          loginErr instanceof PortalAuthError &&
          (loginErr.code === "LOGIN_FAILED" ||
            loginErr.code === "INVALID_CAPTCHA" ||
            loginErr.code === "INVALID_CREDENTIALS");

        // Only retry when the portal rejected the submitted form; failures
        // after a successful login must not burn more attempts.
        if (!rejectedByPortal || attempt >= maxAttempts) break;

        const fresh = await DirectSrmScraper.fetchCaptchaSession().catch(() => null);
        if (!fresh) break;
        portal = fresh;
        await this.storePortalSession(sessionId, fresh);
        const solved = fresh.captchaImageBase64
          ? await solveCaptchaRemote(this.env, fresh.captchaImageBase64)
          : null;
        if (!solved) break;
        captcha = solved;
      }
    }

    // Always hand back a fresh CAPTCHA so the client can retry immediately.
    const fresh = await DirectSrmScraper.fetchCaptchaSession().catch(() => null);
    const freshImage = fresh ? await this.storePortalSession(sessionId, fresh) : "";
    const freshText = freshImage && ocrEnabled ? await solveCaptchaRemote(this.env, freshImage) : null;

    return jsonResponse({
      success: false,
      error: errMsg(lastError),
      errorCode: errCode(lastError),
      requiresCaptcha: true,
      ocr: Boolean(freshText),
      captchaText: freshText || undefined,
      sessionId,
      captchaImage: freshImage || undefined,
      captchaDataUrl: freshImage ? `data:image/png;base64,${freshImage}` : undefined,
    }, 400, { ...headers, "set-cookie": sessionCookie(sessionId) });
  }

  private ocrMaxAttempts(): number {
    const parsed = Number.parseInt(this.env.OCR_MAX_ATTEMPTS || "", 10);
    if (!Number.isFinite(parsed) || parsed < 1) return 3;
    return Math.min(parsed, 5);
  }

  private loginMode(): string {
    return (this.env.OCR_URL || "").trim() ? "http+ocr" : "http";
  }

  private async handleAttendance(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    const headers = corsHeaders(request.headers.get("origin"));

    if (!sessionId) {
      return jsonResponse({ success: false, error: "sessionId parameter is required" }, 400, headers);
    }

    const cached = await this.getPortalData(sessionId);

    if (cached?.state === "active") {
      const entry = cached.entry;
      return jsonResponse({
        success: true,
        attendance: entry.attendance,
        attendanceOutput: entry.attendanceOutput,
        cached: !cached.refreshed,
        refreshed: cached.refreshed,
      }, 200, headers);
    }

    if (cached?.state === "expired") {
      return jsonResponse({
        success: false,
        error: "Portal session expired. Please log in again.",
        errorCode: "SESSION_EXPIRED",
        sessionExpired: true,
        staleDataAvailable: true,
        attendance: cached.entry.attendance,
        attendanceOutput: cached.entry.attendanceOutput,
      }, 401, { ...headers, "set-cookie": expiredSessionCookie() });
    }

    return jsonResponse({ success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401, headers);
  }

  private async handleMarks(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    const headers = corsHeaders(request.headers.get("origin"));

    if (!sessionId) {
      return jsonResponse({ success: false, error: "sessionId parameter is required" }, 400, headers);
    }

    const cached = await this.getPortalData(sessionId);

    if (cached?.state === "active") {
      const entry = cached.entry;
      return jsonResponse({
        success: true,
        marks: entry.marks,
        marksOutput: entry.marksOutput,
        cached: !cached.refreshed,
        refreshed: cached.refreshed,
      }, 200, headers);
    }

    if (cached?.state === "expired") {
      return jsonResponse({
        success: false,
        error: "Portal session expired. Please log in again.",
        errorCode: "SESSION_EXPIRED",
        sessionExpired: true,
        staleDataAvailable: true,
        marks: cached.entry.marks,
        marksOutput: cached.entry.marksOutput,
      }, 401, { ...headers, "set-cookie": expiredSessionCookie() });
    }

    return jsonResponse({ success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401, headers);
  }

  private async handleInternalMarks(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    const headers = corsHeaders(request.headers.get("origin"));

    if (!sessionId) {
      return jsonResponse({ success: false, error: "sessionId parameter is required" }, 400, headers);
    }

    const cached = await this.getPortalData(sessionId);

    if (cached?.state === "active") {
      const entry = cached.entry;
      return jsonResponse({
        success: true,
        internalMarks: entry.internalMarks,
        internalMarksOutput: entry.internalMarksOutput,
        unifiedSubjects: entry.unifiedSubjects,
        cached: !cached.refreshed,
        refreshed: cached.refreshed,
      }, 200, headers);
    }

    if (cached?.state === "expired") {
      return jsonResponse({
        success: false,
        error: "Portal session expired. Please log in again.",
        errorCode: "SESSION_EXPIRED",
        sessionExpired: true,
        staleDataAvailable: true,
        internalMarks: cached.entry.internalMarks,
        internalMarksOutput: cached.entry.internalMarksOutput,
        unifiedSubjects: cached.entry.unifiedSubjects,
      }, 401, { ...headers, "set-cookie": expiredSessionCookie() });
    }

    return jsonResponse({ success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401, headers);
  }

  private async handleExamTimetable(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    const headers = corsHeaders(request.headers.get("origin"));
    if (!sessionId) return jsonResponse({ success: false, error: "sessionId parameter is required" }, 400, headers);
    const cached = await this.getPortalData(sessionId);
    if (cached?.state === "active") return jsonResponse({ success: true, examTimetable: cached.entry.examTimetable || [], examTimetableOutput: cached.entry.examTimetableOutput || "", cached: !cached.refreshed }, 200, headers);
    if (cached?.state === "expired") return jsonResponse({ success: false, error: "Portal session expired. Please log in again.", errorCode: "SESSION_EXPIRED", sessionExpired: true, staleDataAvailable: true, examTimetable: cached.entry.examTimetable || [], examTimetableOutput: cached.entry.examTimetableOutput || "" }, 401, { ...headers, "set-cookie": expiredSessionCookie() });
    return jsonResponse({ success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401, headers);
  }

  private async handleLogout(request: Request): Promise<Response> {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const sessionId = cleanText(String(body.sessionId || cookieSessionId(request) || ""));
    const headers = corsHeaders(request.headers.get("origin"));

    if (sessionId) {
      await this.ctx.storage.delete(`portalsession:${sessionId}`);
      await this.ctx.storage.delete(`portaldata:${sessionId}`);
      await this.ctx.storage.delete(`httpsession:${sessionId}`).catch(() => {});
    }
    return jsonResponse({ success: true, message: "Logged out successfully" }, 200, { ...headers, "set-cookie": expiredSessionCookie() });
  }

  private async getPortalData(sessionId: string): Promise<{ state: "active" | "expired"; entry: CacheEntry; refreshed: boolean } | null> {
    const cached = await this.ctx.storage.get<string>(`portaldata:${sessionId}`);
    if (!cached) return null;

    const entry: CacheEntry = JSON.parse(cached);
    if (!entry.sessionEntries?.length) {
      return { state: "expired", entry, refreshed: false };
    }

    try {
      const refreshed = await DirectSrmScraper.scrapeWithAuthenticatedSession({
        cookies: entry.sessionEntries,
        authenticatedAt: entry.authenticatedAt || entry.timestamp,
        lastUsedAt: entry.lastUsedAt || entry.timestamp,
      });
      const refreshedEntry: CacheEntry = {
        attendance: refreshed.attendance,
        marks: refreshed.marks,
        internalMarks: refreshed.internalMarks,
        unifiedSubjects: refreshed.unifiedSubjects,
        sessionEntries: refreshed.sessionEntries,
        authenticatedAt: entry.authenticatedAt || entry.timestamp,
        lastUsedAt: Date.now(),
        timestamp: Date.now(),
        attendanceOutput: refreshed.attendanceOutput,
        marksOutput: refreshed.marksOutput,
        internalMarksOutput: refreshed.internalMarksOutput,
          examTimetable: refreshed.examTimetable,
          examTimetableOutput: refreshed.examTimetableOutput,
      };
      await this.ctx.storage.put(`portaldata:${sessionId}`, JSON.stringify(refreshedEntry));
      return { state: "active", entry: refreshedEntry, refreshed: true };
    } catch {
      const staleEntry = { ...entry };
      delete staleEntry.sessionEntries;
      await this.ctx.storage.put(`portaldata:${sessionId}`, JSON.stringify(staleEntry));
      return { state: "expired", entry: staleEntry, refreshed: false };
    }
  }

  private async setAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }

  /**
   * Keeps the stored portal cookies warm so the user does not have to solve a
   * CAPTCHA again. A cheap authenticated request is enough; if the portal
   * rejects it the cookies are dropped and the next data call returns
   * SESSION_EXPIRED.
   */
  async alarm(): Promise<void> {
    // Pending CAPTCHA sessions are only meaningful while a login is in flight.
    // The alarm resets on every request, so anything still here outlived the
    // login window — drop them so they do not accumulate.
    const staleSessions = await this.ctx.storage.list<string>({ prefix: "httpsession:" });
    for (const key of staleSessions.keys()) {
      await this.ctx.storage.delete(key).catch(() => {});
    }

    const entries = await this.ctx.storage.list<string>({ prefix: "portaldata:" });
    let stillAuthenticated = false;

    for (const [key, raw] of entries) {
      let entry: CacheEntry;
      try {
        entry = JSON.parse(raw);
      } catch {
        continue;
      }

      if (!entry.sessionEntries?.length) continue;

      const ping = await DirectSrmScraper.pingAuthenticatedSession(entry.sessionEntries);
      if (ping.valid) {
        entry.sessionEntries = ping.cookies;
        entry.lastUsedAt = Date.now();
        stillAuthenticated = true;
      } else {
        delete entry.sessionEntries;
      }

      await this.ctx.storage.put(key, JSON.stringify(entry));
    }

    if (stillAuthenticated) {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const headers = corsHeaders(request.headers.get("origin"));

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse(
      { ok: true, service: "srm-attendance-scraper", version: "2.8.0", loginMode: env.OCR_URL ? "http+ocr" : "http" },
      200,
      headers
    );
  }

  if (request.method === "POST" && url.pathname === "/api/login") {
    const rawBody = await request.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(rawBody || "{}");
    } catch {
      body = {};
    }
    const sessionId = String(body.sessionId || "") || cookieSessionId(request) || crypto.randomUUID();
    body.sessionId = sessionId;
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(body) }));
  }

  if (request.method === "GET" && url.pathname === "/api/captcha") {
    const sessionId = url.searchParams.get("sessionId") || crypto.randomUUID();
    const targetUrl = new URL(request.url);
    targetUrl.searchParams.set("sessionId", sessionId);
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(targetUrl.toString(), { method: "GET", headers: request.headers }));
  }

  if (request.method === "GET" && url.pathname === "/api/attendance") {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    if (!sessionId) return jsonResponse({ success: false, error: "sessionId required" }, 400, headers);
    const targetUrl = new URL(request.url);
    targetUrl.searchParams.set("sessionId", sessionId);
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(targetUrl.toString(), { method: "GET", headers: request.headers }));
  }

  if (request.method === "GET" && url.pathname === "/api/marks") {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    if (!sessionId) return jsonResponse({ success: false, error: "sessionId required" }, 400, headers);
    const targetUrl = new URL(request.url);
    targetUrl.searchParams.set("sessionId", sessionId);
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(targetUrl.toString(), { method: "GET", headers: request.headers }));
  }

  if (request.method === "GET" && url.pathname === "/api/internal-marks") {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    if (!sessionId) return jsonResponse({ success: false, error: "sessionId required" }, 400, headers);
    const targetUrl = new URL(request.url);
    targetUrl.searchParams.set("sessionId", sessionId);
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(targetUrl.toString(), { method: "GET", headers: request.headers }));
  }

  if (request.method === "GET" && url.pathname === "/api/exam-timetable") {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(request);
    if (!sessionId) return jsonResponse({ success: false, error: "sessionId required" }, 400, headers);
    const targetUrl = new URL(request.url);
    targetUrl.searchParams.set("sessionId", sessionId);
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(targetUrl.toString(), { method: "GET", headers: request.headers }));
  }

  if (request.method === "POST" && url.pathname === "/api/logout") {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const sessionId = cleanText(String(body.sessionId || cookieSessionId(request) || ""));
    if (!sessionId) return jsonResponse({ success: false, error: "sessionId required" }, 400, headers);
    const stub = env.SRM_SESSION.get(env.SRM_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(body) }));
  }

  return jsonResponse({ success: false, error: "Endpoint not found" }, 404, headers);
}

export default { fetch: handleRequest } satisfies ExportedHandler<Env>;
