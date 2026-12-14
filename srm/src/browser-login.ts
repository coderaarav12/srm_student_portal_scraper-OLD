import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { DirectSrmScraper } from "../cloudflare/src/scraper.js";

// youLogin.jsp is now a Google-only sign-in page. LoginServlet still serves the
// legacy username/password/CAPTCHA form that this browser login drives.
const LOGIN_URL = "https://sp.srmist.edu.in/srmiststudentportal/LoginServlet";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const CHANNEL_CANDIDATES = [process.env.PLAYWRIGHT_CHANNEL, "chrome", "msedge", undefined].filter(
  (value, index, list) => value !== undefined || index === list.length - 1
) as (string | undefined)[];

export class BrowserLoginError extends Error {
  code: string;
  captchaImageBase64?: string;

  constructor(message: string, code = "LOGIN_FAILED", captchaImageBase64?: string) {
    super(message);
    this.name = "BrowserLoginError";
    this.code = code;
    this.captchaImageBase64 = captchaImageBase64;
  }
}

type PendingLogin = {
  context: BrowserContext;
  page: Page;
  createdAt: number;
  lastUsedAt: number;
};

export type BrowserCaptcha = {
  captchaImageBase64: string;
};

export type BrowserLoginResult = {
  cookies: [string, string][];
  finalUrl: string;
};

/**
 * Drives a real Chromium instance for the SRM login form.
 *
 * The legacy LoginServlet page is gated by a WAF cookie (TS...) and client-side
 * checks. The Cloudflare worker performs the same login with a plain fetch, but
 * this browser path is kept for environments that need a real browser session.
 * The cookies it produces are reused for the direct-HTTP scraping.
 */
export class BrowserLoginManager {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private pending = new Map<string, PendingLogin>();
  private sweeper: NodeJS.Timeout;
  private readonly idleMs: number;
  private readonly headless: boolean;

  constructor(options: { idleMs?: number; headless?: boolean } = {}) {
    this.idleMs = options.idleMs ?? 5 * 60 * 1000;
    this.headless = options.headless ?? process.env.BROWSER_HEADLESS !== "false";
    this.sweeper = setInterval(() => void this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  private async launch(): Promise<Browser> {
    const args = ["--disable-blink-features=AutomationControlled"];
    let lastError: unknown;

    for (const channel of CHANNEL_CANDIDATES) {
      try {
        return await chromium.launch({
          headless: this.headless,
          args,
          ...(channel ? { channel } : {}),
        });
      } catch (error) {
        lastError = error;
      }
    }

    throw new Error("Unable to launch a Chromium browser for login", { cause: lastError });
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (!this.browserPromise) {
      this.browserPromise = this.launch()
        .then((browser) => {
          this.browser = browser;
          browser.on("disconnected", () => {
            this.browser = null;
            this.browserPromise = null;
          });
          return browser;
        })
        .finally(() => {
          this.browserPromise = null;
        });
    }
    return this.browserPromise;
  }

  private async newContext(): Promise<BrowserContext> {
    const browser = await this.getBrowser();
    const context = await browser.newContext({
      userAgent: DEFAULT_USER_AGENT,
      viewport: { width: 1366, height: 768 },
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
    });

    // Hide the obvious automation markers the portal's telemetry looks for.
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
      Object.defineProperty(navigator, "languages", { get: () => ["en-IN", "en", "en-US"] });
      Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
      (window as unknown as { chrome?: unknown }).chrome = { runtime: {} };
    });

    return context;
  }

  /**
   * The portal only accepts a login on the second page load, so every fresh
   * attempt performs an initial load followed by a reload before the CAPTCHA is
   * captured.
   */
  private async openLoginPage(page: Page): Promise<void> {
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(1_200);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await page
      .waitForFunction(
        () => {
          const img = document.querySelector("#secure_captcha") as HTMLImageElement | null;
          return Boolean(img && img.src.startsWith("blob:"));
        },
        undefined,
        { timeout: 20_000 }
      )
      .catch(() => {});
    await page.waitForTimeout(500);
  }

  private async captureCaptcha(page: Page): Promise<string> {
    const image = await page.locator("#secure_captcha").screenshot({ timeout: 15_000 });
    return image.toString("base64");
  }

  /** Opens a login page and returns the CAPTCHA image for that session. */
  async start(sessionId: string): Promise<BrowserCaptcha> {
    await this.close(sessionId);

    const context = await this.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);

    try {
      await this.openLoginPage(page);
      const captchaImageBase64 = await this.captureCaptcha(page);
      this.pending.set(sessionId, {
        context,
        page,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      });
      return { captchaImageBase64 };
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  private async typeLikeHuman(page: Page, selector: string, value: string, delay: number): Promise<void> {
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

  private async readError(page: Page): Promise<string> {
    return page.evaluate(() => {
      const el = document.querySelector(".alert-danger, .alert");
      return el ? (el as HTMLElement).innerText.replace(/\s+/g, " ").trim() : "";
    });
  }

  /** Submits the login form for a pending session and returns the portal cookies. */
  async submit(sessionId: string, netId: string, password: string, captcha: string): Promise<BrowserLoginResult> {
    const entry = this.pending.get(sessionId);
    if (!entry) {
      throw new BrowserLoginError(
        "Login page is no longer open. Request a new CAPTCHA.",
        "SESSION_NOT_FOUND"
      );
    }

    const { page, context } = entry;
    entry.lastUsedAt = Date.now();

    try {
      // The current portal UI no longer guarantees stable element IDs. Scope
      // the fields to the login form and target their semantic names instead.
      await this.typeLikeHuman(page, '#login_form input[name="username"]:visible, form[action*="LoginServlet"] input[name="username"]:visible', netId, 110);
      await this.typeLikeHuman(page, '#login_form input[name="password"]:visible, form[action*="LoginServlet"] input[name="password"]:visible', password, 95);
      await this.typeLikeHuman(page, '#login_form input[name="captcha"]:visible, form[action*="LoginServlet"] input[name="captcha"]:visible', captcha, 165);

      const submit = page.locator('#login_form button[type="submit"]:visible, form[action*="LoginServlet"] button[type="submit"]:visible').first();
      const button = await submit.boundingBox();
      await page.waitForTimeout(200);
      if (button) {
        await page.mouse.move(button.x + 40, button.y + 15, { steps: 9 });
        await Promise.all([
          page.waitForLoadState("domcontentloaded", { timeout: 60_000 }).catch(() => {}),
          page.mouse.click(button.x + 40, button.y + 15),
        ]);
      } else {
        await Promise.all([
          page.waitForLoadState("domcontentloaded", { timeout: 60_000 }).catch(() => {}),
          submit.click(),
        ]);
      }
      // Let the post-back and any redirects settle before inspecting the page.
      await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(1_500);

      const url = page.url();
      const stillOnLoginPage = /youLogin\.jsp|LoginServlet/i.test(url);
      const portalMessage = await this.readError(page).catch(() => "");

      const cookies = await context.cookies();
      const entries: [string, string][] = cookies.map((cookie) => [cookie.name, cookie.value]);

      // The URL alone is unreliable: a successful POST can still be observed on
      // LoginServlet while the redirect is in flight. Ask the portal whether the
      // cookies it issued actually work.
      const ping = await DirectSrmScraper.pingAuthenticatedSession(entries);
      if (!ping.valid) {
        // The portal answers "Invalid credentials" for a wrong CAPTCHA too, so
        // treat both as a retryable login failure with a fresh CAPTCHA.
        await this.openLoginPage(page).catch(() => {});
        const captchaImageBase64 = await this.captureCaptcha(page).catch(() => undefined);
        entry.lastUsedAt = Date.now();
        throw new BrowserLoginError(
          portalMessage ||
            (stillOnLoginPage
              ? "The portal rejected the login attempt."
              : "The portal did not accept the session."),
          "LOGIN_FAILED",
          captchaImageBase64
        );
      }

      await this.close(sessionId);
      return { cookies: ping.cookies, finalUrl: url };
    } catch (error) {
      if (error instanceof BrowserLoginError) throw error;
      await this.close(sessionId).catch(() => {});
      throw new BrowserLoginError(
        `Browser login failed: ${error instanceof Error ? error.message : String(error)}`,
        "LOGIN_FAILED"
      );
    }
  }

  /** Refreshes the CAPTCHA image for an already-open login page. */
  async refreshCaptcha(sessionId: string): Promise<BrowserCaptcha> {
    const entry = this.pending.get(sessionId);
    if (!entry) return this.start(sessionId);
    await this.openLoginPage(entry.page);
    entry.lastUsedAt = Date.now();
    return { captchaImageBase64: await this.captureCaptcha(entry.page) };
  }

  async close(sessionId: string): Promise<void> {
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    this.pending.delete(sessionId);
    await entry.context.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.pending.keys());
    await Promise.all(ids.map((id) => this.close(id)));
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    for (const [sessionId, entry] of this.pending) {
      if (now - entry.lastUsedAt > this.idleMs) {
        await this.close(sessionId).catch(() => {});
      }
    }
  }
}
