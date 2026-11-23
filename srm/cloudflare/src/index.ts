import { connect, launch } from "@cloudflare/playwright";
import { DurableObject } from "cloudflare:workers";
import {
  DirectSrmScraper,
  LOGIN_URL,
  PortalAuthError,
  AttendanceRow,
  MarksReport,
  InternalMarkRow,
  UnifiedSubjectRecord,
  USER_AGENT,
  bytesToBase64,
  cleanText,
  errCode,
  errMsg,
} from "./scraper.js";

const KEEPALIVE_MS = 10 * 60 * 1000;
const SESSION_POOL_SIZE = 2;
const SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

// The login page must stay open between GET /api/captcha and POST /api/login,
// so the browser session is kept warm (Cloudflare allows 10s..600s).
const BROWSER_KEEP_ALIVE_MS = 600_000;
const LOGIN_PAGE_TIMEOUT_MS = 45_000;
const CAPTCHA_WAIT_TIMEOUT_MS = 15_000;

export interface Env {
  BROWSER: Fetcher;
  SRM_SESSION: DurableObjectNamespace;
  CACHE?: KVNamespace;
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

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

type LiveLogin = {
  browser: any;
  context: any;
  page: any;
  createdAt: number;
  lastUsedAt: number;
};

/**
 * Keeps a real Chromium session open for the CAPTCHA step and reconnects to it
 * for the login step.
 *
 * The portal rejects plain HTTP logins: it needs a WAF (TS*) cookie, a
 * server-issued `secureToken`, per-page-load guard tokens and genuine mouse /
 * keyboard telemetry. So the login form is driven in a browser and only the
 * resulting cookies are reused for the (cheap) direct-HTTP scraping.
 */
class BrowserLoginPool {
  private live = new Map<string, LiveLogin>();
  private env: Env;
  private storage: DurableObjectStorage;

  constructor(env: Env, storage: DurableObjectStorage) {
    this.env = env;
    this.storage = storage;
  }

  private async newContext(browser: any): Promise<any> {
    const context = await browser.newContext({
      userAgent: USER_AGENT,
      viewport: { width: 1366, height: 768 },
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
    });

    // Hide the automation markers the portal's telemetry inspects.
    await context.addInitScript(`
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-IN', 'en', 'en-US'] });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      window.chrome = { runtime: {} };
    `);

    return context;
  }

  /**
   * The portal only accepts a login on the second page load, so every fresh
   * attempt loads the page, waits, then reloads before the CAPTCHA is captured.
   */
  private async openLoginPage(page: any): Promise<void> {
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: LOGIN_PAGE_TIMEOUT_MS });
    await page.waitForTimeout(1_200);
    await page.reload({ waitUntil: "domcontentloaded", timeout: LOGIN_PAGE_TIMEOUT_MS });
    await page
      .waitForFunction(
        `(() => {
          const img = document.querySelector('#secure_captcha');
          return Boolean(img && img.src.startsWith('blob:'));
        })()`,
        undefined,
        { timeout: CAPTCHA_WAIT_TIMEOUT_MS }
      )
      .catch(() => {});
    await page.waitForTimeout(400);
  }

  private async captureCaptcha(page: any): Promise<string> {
    const image = await page.locator("#secure_captcha").screenshot({ timeout: CAPTCHA_WAIT_TIMEOUT_MS });
    return bytesToBase64(image instanceof Uint8Array ? image : new Uint8Array(image));
  }

  /** Opens a brand new browser session and returns its CAPTCHA image. */
  async start(sessionId: string): Promise<string> {
    if (this.live.size >= SESSION_POOL_SIZE) {
      for (const id of Array.from(this.live.keys())) {
        if (id !== sessionId) await this.closeSession(id).catch(() => {});
      }
    }
    await this.closeSession(sessionId);

    const browser: any = await launch(this.env.BROWSER, { keep_alive: BROWSER_KEEP_ALIVE_MS });
    const context = await this.newContext(browser);
    const page = await context.newPage();

    try {
      await this.openLoginPage(page);
      const captchaImageBase64 = await this.captureCaptcha(page);

      this.live.set(sessionId, {
        browser,
        context,
        page,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      });

      const browserSessionId =
        typeof browser.sessionId === "function" ? browser.sessionId() : undefined;
      if (browserSessionId) {
        await this.storage.put(`browsersession:${sessionId}`, browserSessionId).catch(() => {});
      }

      return captchaImageBase64;
    } catch (error) {
      await this.closeSession(sessionId).catch(() => {});
      throw error;
    }
  }

  /** Returns the live page, reconnecting to a stored browser session if needed. */
  private async resume(sessionId: string): Promise<LiveLogin | null> {
    const cached = this.live.get(sessionId);
    if (cached) {
      cached.lastUsedAt = Date.now();
      return cached;
    }

    const stored = await this.storage.get<string>(`browsersession:${sessionId}`).catch(() => null);
    if (!stored) return null;

    try {
      const browser: any = await connect(this.env.BROWSER, { sessionId: stored });
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => {});
        return null;
      }
      const pages = context.pages();
      const page = pages.length ? pages[pages.length - 1] : await context.newPage();
      const entry: LiveLogin = {
        browser,
        context,
        page,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      };
      this.live.set(sessionId, entry);
      return entry;
    } catch {
      return null;
    }
  }

  /** Re-opens the login page on the existing session and returns a new CAPTCHA. */
  async refresh(sessionId: string): Promise<string> {
    const entry = await this.resume(sessionId);
    if (!entry) return this.start(sessionId);
    await this.openLoginPage(entry.page);
    entry.lastUsedAt = Date.now();
    return this.captureCaptcha(entry.page);
  }

  private async typeLikeHuman(page: any, selector: string, value: string, delay: number): Promise<void> {
    const box = await page.locator(selector).boundingBox();
    if (box) {
      await page.mouse.move(box.x - 80, box.y + 30, { steps: 5 });
      await page.mouse.move(box.x + 12, box.y + 10, { steps: 6 });
      await page.mouse.click(box.x + 12, box.y + 10);
    } else {
      await page.locator(selector).click();
    }
    await page.waitForTimeout(120 + Math.floor(Math.random() * 120));
    await page.keyboard.type(value, { delay });
  }

  private async readError(page: any): Promise<string> {
    return page.evaluate(
      `(() => {
        const el = document.querySelector('.alert-danger, .alert');
        return el ? el.innerText.replace(/\\s+/g, ' ').trim() : '';
      })()`
    );
  }

  /** Types the credentials like a human, submits, and returns the portal cookies. */
  async submit(
    sessionId: string,
    netId: string,
    password: string,
    captcha: string
  ): Promise<[string, string][]> {
    const entry = await this.resume(sessionId);
    if (!entry) {
      throw new PortalAuthError(
        "Login page is no longer open. Request a new CAPTCHA.",
        "SESSION_NOT_FOUND",
        true
      );
    }

    const { page, context } = entry;
    entry.lastUsedAt = Date.now();

    try {
      await this.typeLikeHuman(page, "#username", netId, 110);
      await this.typeLikeHuman(page, "#password", password, 95);
      await this.typeLikeHuman(page, "#captcha", captcha, 165);

      const button = await page.locator("#btnLogin").boundingBox();
      await page.waitForTimeout(200);
      if (button) {
        await page.mouse.move(button.x + 40, button.y + 15, { steps: 9 });
        await Promise.all([
          page.waitForLoadState("domcontentloaded", { timeout: LOGIN_PAGE_TIMEOUT_MS }).catch(() => {}),
          page.mouse.click(button.x + 40, button.y + 15),
        ]);
      } else {
        await Promise.all([
          page.waitForLoadState("domcontentloaded", { timeout: LOGIN_PAGE_TIMEOUT_MS }).catch(() => {}),
          page.locator("#btnLogin").click(),
        ]);
      }
      // Let the post-back and any redirects settle before inspecting the page.
      await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(1_500);

      const url = page.url();
      const stillOnLoginPage = /youLogin\.jsp|LoginServlet/i.test(url);
      const portalMessage = await this.readError(page).catch(() => "");

      const cookies = await context.cookies();
      const entries: [string, string][] = cookies.map((cookie: any) => [cookie.name, cookie.value]);
      await this.closeSession(sessionId);

      // The URL alone is unreliable: a successful POST can still be observed on
      // LoginServlet while the redirect is in flight. Ask the portal whether the
      // cookies it handed out actually work.
      const ping = await DirectSrmScraper.pingAuthenticatedSession(entries);
      if (!ping.valid) {
        // The portal answers "Invalid credentials" for a wrong CAPTCHA too, so
        // both cases surface as a retryable login failure.
        throw new PortalAuthError(
          portalMessage ||
            (stillOnLoginPage
              ? "The portal rejected the login attempt."
              : "The portal did not accept the session."),
          "LOGIN_FAILED",
          true
        );
      }

      return ping.cookies;
    } catch (error) {
      if (error instanceof PortalAuthError) throw error;
      await this.closeSession(sessionId).catch(() => {});
      throw new PortalAuthError(`Browser login failed: ${errMsg(error)}`, "LOGIN_FAILED", true);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    this.live.delete(sessionId);

    if (entry) {
      try {
        await entry.page.close();
      } catch {}
      try {
        await entry.context.close();
      } catch {}
      try {
        await entry.browser.close();
      } catch {}
    }

    await this.storage.delete(`browsersession:${sessionId}`).catch(() => {});
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.live.keys())) {
      await this.closeSession(id).catch(() => {});
    }
  }
}

export class SrmSession extends DurableObject<Env> {
  private pool: BrowserLoginPool;
  private cache: KVNamespace | Map<string, string>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.cache = env.CACHE || new Map();
    this.pool = new BrowserLoginPool(env, ctx.storage);
  }

  /**
   * Browser steps must not overlap for the same session: two concurrent
   * /api/captcha calls would otherwise fight over the same page.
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
        return jsonResponse({ ok: true, version: "2.4.0", loginMode: "browser" }, 200, headers);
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
      // Drives a real browser: open the login page, reload it (the portal only
      // accepts the second load), then screenshot the CAPTCHA.
      const captchaImageBase64 = await this.pool.start(sessionId);
      await this.setAlarm();

      return jsonResponse({
        success: true,
        sessionId,
        loginMode: "browser",
        expiresInSeconds: 300,
        captchaImage: captchaImageBase64,
        captchaDataUrl: `data:image/png;base64,${captchaImageBase64}`,
      }, 200, { ...headers, "set-cookie": sessionCookie(sessionId) });
    } catch (err) {
      return jsonResponse({ success: false, error: `Failed to fetch captcha: ${errMsg(err)}` }, 500, headers);
    }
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

    if (!manualCaptcha) {
      const freshCaptcha = await this.pool.refresh(sessionId).catch(() => null);
      return jsonResponse({
        success: false,
        error: "Captcha required",
        errorCode: "CAPTCHA_REQUIRED",
        requiresCaptcha: true,
        sessionId,
        captchaImage: freshCaptcha || undefined,
        captchaDataUrl: freshCaptcha ? `data:image/png;base64,${freshCaptcha}` : undefined,
      }, 400, { ...headers, "set-cookie": sessionCookie(sessionId) });
    }

    try {
      // Type the credentials into the still-open browser page like a human and
      // collect the portal cookies it ends up with.
      const cookies = await this.pool.submit(sessionId, netId, password, manualCaptcha);

      // Everything after login is plain HTTP — no browser needed.
      const result = await DirectSrmScraper.scrapeWithAuthenticatedSession(cookies);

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
      };

      await this.ctx.storage.put(`portaldata:${sessionId}`, JSON.stringify(cacheEntry));
      await this.ctx.storage.delete(`portalsession:${sessionId}`);
      await this.setAlarm();

      return jsonResponse({
        success: true,
        message: "Login successful",
        sessionId,
        attendance: result.attendance,
        attendanceOutput: result.attendanceOutput,
        marks: result.marks,
        marksOutput: result.marksOutput,
        internalMarks: result.internalMarks,
        internalMarksOutput: result.internalMarksOutput,
        unifiedSubjects: result.unifiedSubjects,
      }, 200, { ...headers, "set-cookie": sessionCookie(sessionId) });
    } catch (loginErr) {
      // Always hand back a fresh CAPTCHA so the client can retry immediately.
      const freshCaptcha = await this.pool.refresh(sessionId).catch(() => null);

      return jsonResponse({
        success: false,
        error: errMsg(loginErr),
        errorCode: errCode(loginErr),
        requiresCaptcha: true,
        sessionId,
        captchaImage: freshCaptcha || undefined,
        captchaDataUrl: freshCaptcha ? `data:image/png;base64,${freshCaptcha}` : undefined,
      }, 400, { ...headers, "set-cookie": sessionCookie(sessionId) });
    }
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

  private async handleLogout(request: Request): Promise<Response> {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const sessionId = cleanText(String(body.sessionId || cookieSessionId(request) || ""));
    const headers = corsHeaders(request.headers.get("origin"));

    if (sessionId) {
      await this.pool.closeSession(sessionId);
      await this.ctx.storage.delete(`portalsession:${sessionId}`);
      await this.ctx.storage.delete(`portaldata:${sessionId}`);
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
      { ok: true, service: "srm-attendance-scraper", version: "2.4.0", loginMode: "browser" },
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
