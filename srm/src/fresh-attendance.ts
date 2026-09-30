import http from "http";
import { DirectSrmScraper, StudentPortalData, cleanText, errCode, errMsg } from "../cloudflare/src/scraper.js";

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8787;
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:3000";
const sessions = new Map<string, any>();
const cache = new Map<string, StudentPortalData>();
const authenticatedSessions = new Map<string, { cookies: [string, string][]; authenticatedAt: number; lastUsedAt: number }>();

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
    "Access-Control-Allow-Headers": "Content-Type",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

async function getPortalData(sessionId: string): Promise<{ state: "active" | "expired"; data: StudentPortalData; refreshed: boolean } | null> {
  const authenticatedSession = authenticatedSessions.get(sessionId);
  if (authenticatedSession) {
    try {
      const refreshed = await DirectSrmScraper.scrapeWithAuthenticatedSession(authenticatedSession);
      cache.set(sessionId, refreshed);
      authenticatedSessions.set(sessionId, {
        cookies: refreshed.sessionEntries,
        authenticatedAt: authenticatedSession.authenticatedAt,
        lastUsedAt: Date.now(),
      });
      return { state: "active", data: refreshed, refreshed: true };
    } catch {
      authenticatedSessions.delete(sessionId);
    }
  }

  const cached = cache.get(sessionId);
  return cached ? { state: "expired", data: cached, refreshed: false } : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      Vary: "Origin",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, { ok: true, service: "srm-portal-local-server", version: "2.3.0" });
  }

  if (req.method === "GET" && (url.pathname === "/captcha" || url.pathname === "/api/captcha")) {
    try {
      const sessionId = url.searchParams.get("sessionId") || crypto.randomUUID();
      const session = await DirectSrmScraper.fetchCaptchaSession();
      sessions.set(sessionId, session);

      return sendJson(res, {
        success: true,
        sessionId,
        captchaImage: session.captchaImageBase64,
        captchaDataUrl: `data:image/png;base64,${session.captchaImageBase64}`,
      }, 200, { "Set-Cookie": sessionCookie(sessionId) });
    } catch (err) {
      return sendJson(res, { success: false, error: errMsg(err) }, 500);
    }
  }

  if (req.method === "POST" && (url.pathname === "/login" || url.pathname === "/api/login")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const payload = JSON.parse(body || "{}");
        const netId = cleanText(String(payload.netId || ""));
        const password = String(payload.password || "");
        const captcha = cleanText(String(payload.captcha || ""));
        const sessionId = String(payload.sessionId || cookieSessionId(req) || crypto.randomUUID());

        if (!netId || !password) {
          return sendJson(res, { success: false, error: "netId and password required" }, 400);
        }

        let session = sessions.get(sessionId);
        if (!session) {
          session = await DirectSrmScraper.fetchCaptchaSession();
          sessions.set(sessionId, session);
        }

        if (!captcha) {
          return sendJson(res, {
            success: false,
            error: "Captcha required",
            errorCode: "CAPTCHA_REQUIRED",
            requiresCaptcha: true,
            sessionId,
            captchaImage: session.captchaImageBase64,
            captchaDataUrl: `data:image/png;base64,${session.captchaImageBase64}`,
          }, 400, { "Set-Cookie": sessionCookie(sessionId) });
        }

        const result = await DirectSrmScraper.submitLoginAndScrape(session, netId, password, captcha);
        sessions.delete(sessionId);
        cache.set(sessionId, result);
        authenticatedSessions.set(sessionId, {
          cookies: result.sessionEntries,
          authenticatedAt: Date.now(),
          lastUsedAt: Date.now(),
        });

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
          unifiedSubjects: result.unifiedSubjects,
        }, 200, { "Set-Cookie": sessionCookie(sessionId) });
      } catch (err) {
        let failedSessionId = cookieSessionId(req) || crypto.randomUUID();
        try {
          failedSessionId = String(JSON.parse(body || "{}").sessionId || failedSessionId);
        } catch {}
        const fresh = await DirectSrmScraper.fetchCaptchaSession().catch(() => null);
        if (fresh) sessions.set(failedSessionId, fresh);
        return sendJson(res, {
          success: false,
          error: errMsg(err),
          errorCode: errCode(err),
          requiresCaptcha: true,
          sessionId: failedSessionId,
          captchaImage: fresh?.captchaImageBase64,
          captchaDataUrl: fresh ? `data:image/png;base64,${fresh.captchaImageBase64}` : undefined,
        }, 400, { "Set-Cookie": sessionCookie(failedSessionId) });
      }
    });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/attendance" || url.pathname === "/api/attendance")) {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(req);
    const result = sessionId ? await getPortalData(sessionId) : null;
    const data = result?.data;
    if (data && result.state === "active") {
      return sendJson(res, {
        success: true,
        attendance: data.attendance,
        attendanceOutput: data.attendanceOutput,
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
        attendance: data.attendance,
        attendanceOutput: data.attendanceOutput,
      }, 401, { "Set-Cookie": expiredSessionCookie() });
    }
    return sendJson(res, { success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401);
  }

  if (req.method === "GET" && (url.pathname === "/marks" || url.pathname === "/api/marks")) {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(req);
    const result = sessionId ? await getPortalData(sessionId) : null;
    const data = result?.data;
    if (data && result.state === "active") {
      return sendJson(res, {
        success: true,
        marks: data.marks,
        marksOutput: data.marksOutput,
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
        marks: data.marks,
        marksOutput: data.marksOutput,
      }, 401, { "Set-Cookie": expiredSessionCookie() });
    }
    return sendJson(res, { success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401);
  }

  if (req.method === "GET" && (url.pathname === "/internal-marks" || url.pathname === "/api/internal-marks")) {
    const sessionId = url.searchParams.get("sessionId") || cookieSessionId(req);
    const result = sessionId ? await getPortalData(sessionId) : null;
    const data = result?.data;
    if (data && result.state === "active") {
      return sendJson(res, {
        success: true,
        internalMarks: data.internalMarks,
        internalMarksOutput: data.internalMarksOutput,
        unifiedSubjects: data.unifiedSubjects,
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
        internalMarks: data.internalMarks,
        internalMarksOutput: data.internalMarksOutput,
        unifiedSubjects: data.unifiedSubjects,
      }, 401, { "Set-Cookie": expiredSessionCookie() });
    }
    return sendJson(res, { success: false, error: "No active session found. Please log in again.", errorCode: "SESSION_NOT_FOUND", sessionExpired: true }, 401);
  }

  if (req.method === "POST" && (url.pathname === "/logout" || url.pathname === "/api/logout")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let sessionId = cookieSessionId(req) || "";
      try {
        sessionId = String(JSON.parse(body || "{}").sessionId || sessionId);
      } catch {}
      if (sessionId) {
        sessions.delete(sessionId);
        cache.delete(sessionId);
        authenticatedSessions.delete(sessionId);
      }
      sendJson(res, { success: true, message: "Logged out successfully" }, 200, {
        "Set-Cookie": expiredSessionCookie(),
      });
    });
    return;
  }

  sendJson(res, { success: false, error: "Not found" }, 404);
});

server.listen(PORT, () => {
  console.log(`[+] SRM Portal Local API running on http://localhost:${PORT}`);
});
