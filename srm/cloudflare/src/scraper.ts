import { load as loadHtml } from "cheerio";

export const PORTAL_ORIGIN = "https://sp.srmist.edu.in";
export const LOGIN_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/loginManager/youLogin.jsp`;
export const LOGIN_SERVLET_URL = `${PORTAL_ORIGIN}/srmiststudentportal/LoginServlet`;
export const HOME_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/loginManager/UserHomePage.jsp`;
export const HRD_SYSTEM_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/template/HRDSystem.jsp`;
export const ATTENDANCE_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/report/studentAttendanceDetails.jsp`;
export const MARKS_CREDITS_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/report/studentMarksCredits.jsp`;
export const INTERNAL_MARKS_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/report/studentInternalMarkDetails.jsp`;
export const INTERNAL_MARKS_INNER_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/report/studentInternalMarkDetailsInner.jsp`;
export const EXAM_TIMETABLE_URL = `${PORTAL_ORIGIN}/srmiststudentportal/students/transaction/StudentExamTimeTable.jsp`;

export const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Minimum time the login page must have been open before the form is posted.
 * The portal rejects faster submissions (1.9 s fails, 2.1 s succeeds), so keep
 * a small safety margin above the 2 s boundary.
 */
const MIN_LOGIN_PAGE_MS = 2_500;

export type AttendanceRow = {
  code: string;
  name: string;
  attended: number;
  total: number;
  percentage: number;
  category?: string;
  slot?: string;
};

export type GradeCourse = {
  semester: number;
  monthYear: string;
  code: string;
  name: string;
  credit: number;
  grade: string;
};

export type SemesterGradeSummary = {
  semester: number;
  sgpa: number;
  courses: GradeCourse[];
};

export type InternalMarkComponent = {
  title: string;
  markObtained: number;
  maxMark: number;
  enteredOn?: string;
};

export type InternalMarkRow = {
  code: string;
  name: string;
  markObtained: number | null;
  maxMark: number | null;
  rawMarkText: string;
  subjectId?: string;
  /** Portal callback captured from the View Details control for backend diagnostics. */
  detailCall?: string;
  components?: InternalMarkComponent[];
};

export type MarksReport = {
  cgpa: number;
  creditsEarned: number;
  creditsRegistered: number;
  creditsRequired: number;
  semesters: SemesterGradeSummary[];
};

export type ExamTimetableRow = {
  semester: string;
  code: string;
  name: string;
  monthYear?: string;
  dateSession: string;
  examDate?: string;
  hall: string;
  room?: string;
  floor?: string;
  venue?: string;
  seat: string;
  scheduled: boolean;
};

export type UnifiedSubjectRecord = {
  code: string;
  name: string;
  attendance?: {
    attended: number;
    total: number;
    percentage: number;
  };
  internalMarks?: {
    markObtained: number | null;
    maxMark: number | null;
    rawText: string;
    components?: InternalMarkComponent[];
  };
  completedGrade?: {
    semester: number;
    grade: string;
    credit: number;
  };
};

export type StudentPortalData = {
  attendance: AttendanceRow[];
  attendanceOutput: string;
  marks: MarksReport;
  marksOutput: string;
  internalMarks: InternalMarkRow[];
  internalMarksOutput: string;
  examTimetable: ExamTimetableRow[];
  examTimetableOutput: string;
  unifiedSubjects: UnifiedSubjectRecord[];
  sessionEntries: [string, string][];
};

export interface AuthenticatedPortalSession {
  cookies: [string, string][];
  authenticatedAt: number;
  lastUsedAt: number;
}

export interface StoredPortalSession {
  cookies: [string, string][];
  nonce: string;
  domainFieldName: string;
  captchaFieldName: string;
  randomDelimiter: string;
  challengeId: string;
  fpNonce: string;
  dname: string;
  dataSrc: string;
  loadTime: number;
  captchaImageBase64?: string;
  /**
   * Server-issued token that the portal requires on the login POST. It encodes
   * the fingerprint nonce, a server secret, a timestamp and a signature, and is
   * bound to the JSESSIONID that fetched the login page.
   */
  secureToken?: string;
  /** Decoy CAPTCHA text embedded in the page for the portal's anti-phishing view. Not the real answer. */
  captchaText?: string;
}

export class PortalAuthError extends Error {
  code: string;
  requiresCaptcha: boolean;

  constructor(message: string, code = "LOGIN_FAILED", requiresCaptcha = true) {
    super(message);
    this.name = "PortalAuthError";
    this.code = code;
    this.requiresCaptcha = requiresCaptcha;
  }
}

export function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseNum(value: string): number {
  const parsed = Number.parseFloat(value.replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function errMsg(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  return cause === undefined ? error.message : `${error.message}: ${errMsg(cause)}`;
}

async function fetchPortal(url: string, init: RequestInit, stage: string): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw new Error(`${stage} request failed`, { cause: error });
  }
}

export function errCode(error: unknown): string {
  return error instanceof PortalAuthError ? error.code : "UNKNOWN_ERROR";
}

function classifyLoginError(message: string): string {
  if (/captcha/i.test(message)) return "INVALID_CAPTCHA";
  if (/password|credential|username|user\s*id|net\s*id|login/i.test(message)) {
    return "INVALID_CREDENTIALS";
  }
  return "LOGIN_FAILED";
}

/**
 * The portal now serves a Google-identity sign-in page at youLogin.jsp. The
 * legacy `LoginServlet` page is still reachable and still accepts the
 * username/password/CAPTCHA form, which is what the scraper drives. The Google
 * page is identified by its title because the legacy page also embeds the
 * Google widget as an alternative sign-in option.
 */
function isGoogleLoginPage(html: string): boolean {
  return /<title[^>]*>\s*Student Portal Sign In\s*<\/title>/i.test(html);
}

function isPortalLoggedOut(html: string, location: string): boolean {
  return (
    location.includes("youLogin.jsp") ||
    location.includes("LoginServlet") ||
    /loginManager\/youLogin\.jsp/i.test(html) ||
    /name=["'](?:username|password|captcha)["']/i.test(html) ||
    isGoogleLoginPage(html)
  );
}

function extractPortalLoginError(html: string): string {
  const $ = loadHtml(html);
  const selectors = [
    ".error",
    ".errors",
    ".alert",
    ".alert-danger",
    "#error",
    "#err",
    "[class*='error']",
    "[id*='error']",
    "font[color='red']",
  ];

  for (const selector of selectors) {
    const text = cleanText($(selector).first().text());
    if (text) return text;
  }

  const alertMatch = html.match(/alert\((['"`])([\s\S]*?)\1\)/i);
  if (alertMatch?.[2]) return cleanText(alertMatch[2]);

  const bodyText = cleanText($("body").text());
  const knownMessages = [
    /invalid\s+captcha[^.!\n]*/i,
    /captcha\s+(?:is\s+)?(?:invalid|wrong|incorrect)[^.!\n]*/i,
    /invalid\s+(?:username|password|credentials)[^.!\n]*/i,
    /incorrect\s+(?:username|password|credentials)[^.!\n]*/i,
    /user\s+(?:does\s+not\s+exist|not\s+found)[^.!\n]*/i,
  ];

  for (const pattern of knownMessages) {
    const match = bodyText.match(pattern);
    if (match?.[0]) return cleanText(match[0]);
  }

  return "Invalid credentials or incorrect captcha";
}

export function bytesToBase64(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

export class CookieJar {
  private cookies = new Map<string, string>();

  constructor(entries?: [string, string][]) {
    if (entries) {
      for (const [k, v] of entries) this.cookies.set(k, v);
    }
  }

  setFromHeader(headerValue: string | null | string[]): void {
    if (!headerValue) return;
    const parts = Array.isArray(headerValue) ? headerValue : [headerValue];
    for (const part of parts) {
      const singleCookies = part.split(/,(?=\s*[A-Za-z0-9_$-]+=)/);
      for (const c of singleCookies) {
        const [cookiePair] = c.split(";");
        const eqIdx = cookiePair.indexOf("=");
        if (eqIdx !== -1) {
          const name = cookiePair.slice(0, eqIdx).trim();
          const value = cookiePair.slice(eqIdx + 1).trim();
          if (name) this.cookies.set(name, value);
        }
      }
    }
  }

  getHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  getEntries(): [string, string][] {
    return Array.from(this.cookies.entries());
  }
}

export function parseAttendanceTable(html: string): AttendanceRow[] {
  const $ = loadHtml(html);
  const rows: AttendanceRow[] = [];

  const tables = $("table");
  for (const table of tables) {
    const $table = $(table);
    const headers = $table
      .find("tr th, tr:first-child td")
      .map((_, el) => cleanText($(el).text()))
      .get();
    if (headers.length < 4) continue;

    const codeIdx = headers.findIndex((h) => /code/i.test(h));
    const nameIdx = headers.findIndex((h) => /desc|subject|name/i.test(h));
    const attIdx = headers.findIndex((h) => /att\.?\s*hours|attended|present/i.test(h));
    const totIdx = headers.findIndex((h) => /max\.?\s*hours|total|conduct/i.test(h));
    const pctIdx = headers.findIndex((h) => /%|percent/i.test(h));

    if (codeIdx === -1 || nameIdx === -1) continue;

    $table.find("tr").each((_, row) => {
      const cells = $(row)
        .find("td")
        .map((_, el) => cleanText($(el).text()))
        .get();
      if (cells.length < Math.max(codeIdx, nameIdx, attIdx, totIdx) + 1) return;

      const code = cells[codeIdx] || "";
      const name = cells[nameIdx] || "";
      if (!code || !name || code.toLowerCase() === "code" || /subject\s*code/i.test(code)) return;

      const attended = Math.round(parseNum(cells[attIdx] || "0"));
      const total = Math.round(parseNum(cells[totIdx] || "0"));
      const rawPct = parseNum(cells[pctIdx] || "0");
      const percentage = Number.isFinite(rawPct) && rawPct > 0 ? Math.round(rawPct * 100) / 100 : (total > 0 ? Math.round((attended / total) * 10000) / 100 : 0);

      if (!isNaN(attended) && !isNaN(total)) {
        rows.push({ code, name, attended, total, percentage });
      }
    });

    if (rows.length > 0) break;
  }
  return rows;
}

export function parseMarksTable(html: string): MarksReport {
  const $ = loadHtml(html);
  const semestersMap = new Map<number, SemesterGradeSummary>();
  let cgpa = 0;
  let creditsEarned = 0;
  let creditsRegistered = 0;
  let creditsRequired = 0;

  const tables = $("table");
  for (const table of tables) {
    const $table = $(table);
    const rows = $table.find("tr");

    rows.each((_, row) => {
      const cells = $(row)
        .find("td")
        .map((_, el) => cleanText($(el).text()))
        .get();
      if (cells.length < 2) return;

      if (cells[0].toUpperCase() === "SGPA" || cells[0].toUpperCase().includes("SGPA")) {
        const val = parseNum(cells[1]);
        if (!isNaN(val)) {
          const lastSem = Array.from(semestersMap.keys()).pop();
          if (lastSem !== undefined) {
            const semData = semestersMap.get(lastSem)!;
            semData.sgpa = val;
          }
        }
        return;
      }

      if (cells[0].toUpperCase() === "CGPA" || cells[0].toUpperCase().includes("CGPA")) {
        const val = parseNum(cells[1]);
        if (!isNaN(val)) cgpa = val;
        return;
      }

      if (cells[0].includes("Credits Earned")) {
        creditsEarned = parseNum(cells[1]) || 0;
        return;
      }
      if (cells[0].includes("Credits Registered")) {
        creditsRegistered = parseNum(cells[1]) || 0;
        return;
      }
      if (cells[0].includes("Credits Required")) {
        creditsRequired = parseNum(cells[1]) || 0;
        return;
      }

      if (cells.length >= 6) {
        const sem = parseInt(cells[0], 10);
        if (!isNaN(sem) && sem > 0) {
          const monthYear = cells[1];
          const code = cells[2];
          const name = cells[3];
          const credit = parseNum(cells[4]) || 0;
          const grade = cells[5];

          if (code && name && code.toUpperCase() !== "CODE") {
            if (!semestersMap.has(sem)) {
              semestersMap.set(sem, { semester: sem, sgpa: 0, courses: [] });
            }
            semestersMap.get(sem)!.courses.push({
              semester: sem,
              monthYear,
              code,
              name,
              credit,
              grade,
            });
          }
        }
      }
    });
  }

  // Sort semesters in chronological ascending order (Semester 1, 2, 3...)
  const sortedSemesters = Array.from(semestersMap.values()).sort((a, b) => a.semester - b.semester);

  return {
    cgpa,
    creditsEarned,
    creditsRegistered,
    creditsRequired,
    semesters: sortedSemesters,
  };
}

export function parseInternalMarksTable(html: string): InternalMarkRow[] {
  const $ = loadHtml(html);
  const rows: InternalMarkRow[] = [];

  const tables = $("table");
  for (const table of tables) {
    const $table = $(table);
    $table.find("tbody tr").each((_, tr) => {
      const text = cleanText($(tr).text());
      if (!text || text.includes("No Record found") || text.toLowerCase().includes("no record")) return;

      const cells = $(tr)
        .find("td")
        .map((_, el) => cleanText($(el).text()))
        .get();
      if (cells.length < 3) return;

      const code = cells[0];
      const name = cells[1];
      const rawMarkText = cells[2];

      if (!code || !name || code.toLowerCase() === "code") return;

      let markObtained: number | null = null;
      let maxMark: number | null = null;

      if (rawMarkText.includes("/")) {
        const parts = rawMarkText.split("/");
        markObtained = parseNum(parts[0]);
        maxMark = parseNum(parts[1]);
      } else {
        markObtained = parseNum(rawMarkText);
      }

      // Check for component click handler
      const onclick = $(tr).find("[onclick*='funViewComponentWiseMarks']").attr("onclick") || "";
      const subjectIdMatch = onclick.match(/funViewComponentWiseMarks\(['"]?([^'",]+)['"]?/);
      const subjectId = subjectIdMatch ? subjectIdMatch[1] : undefined;

      rows.push({
        code,
        name,
        markObtained: Number.isFinite(markObtained) ? markObtained : null,
        maxMark: Number.isFinite(maxMark) ? maxMark : null,
        rawMarkText,
        subjectId,
        ...(onclick ? { detailCall: onclick } : {}),
      });
    });

    if (rows.length > 0) break;
  }

  return rows;
}

export function parseInternalMarkComponents(html: string): InternalMarkComponent[] {
  const $ = loadHtml(html);
  const components: InternalMarkComponent[] = [];

  $("table").each((_, table) => {
    const $table = $(table);
    const headers = $table
      .find("tr:first-child th, tr:first-child td")
      .map((__, el) => cleanText($(el).text()).toLowerCase())
      .get();

    const titleIdx = headers.findIndex((h) => /component|assessment|test|exam|description|title|name/i.test(h));
    const enteredOnIdx = headers.findIndex((h) => /entered\s*on|date|submitted\s*on/i.test(h));
    const obtainedIdx = headers.findIndex((h) => /obtained|scored|score|marks\s*obtained|mark\s*obtained/i.test(h));
    const maxIdx = headers.findIndex((h) => /max|total|out\s*of|maximum/i.test(h));

    $table.find("tr").each((__, row) => {
      const cells = $(row)
        .find("td")
        .map((___, el) => cleanText($(el).text()))
        .get();
      if (cells.length < 2) return;

      const joined = cells.join(" ");
      if (/no\s+record/i.test(joined)) return;

      const title = cells[titleIdx >= 0 ? titleIdx : 0] || "";
      if (!title || /^\d+$/.test(title)) return;
      const enteredOn = enteredOnIdx >= 0 ? cells[enteredOnIdx] || undefined : undefined;

      let markObtained = NaN;
      let maxMark = NaN;
      const fractionCell = cells.find((cell) => /\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/.test(cell));

      if (fractionCell) {
        const [obtainedText, maxText] = fractionCell.split("/");
        markObtained = parseNum(obtainedText);
        maxMark = parseNum(maxText);
      } else if (obtainedIdx >= 0 || maxIdx >= 0) {
        markObtained = parseNum(cells[obtainedIdx >= 0 ? obtainedIdx : cells.length - 2] || "");
        maxMark = parseNum(cells[maxIdx >= 0 ? maxIdx : cells.length - 1] || "");
      } else {
        const numericCells = cells
          .map((cell, index) => ({ index, value: parseNum(cell) }))
          .filter((cell) => Number.isFinite(cell.value) && cell.index !== (titleIdx >= 0 ? titleIdx : 0));
        if (numericCells.length >= 2) {
          markObtained = numericCells[numericCells.length - 2].value;
          maxMark = numericCells[numericCells.length - 1].value;
        } else if (numericCells.length === 1) {
          markObtained = numericCells[0].value;
          maxMark = 0;
        }
      }

      if (!Number.isFinite(markObtained)) return;
      components.push({
        title,
        markObtained,
        maxMark: Number.isFinite(maxMark) ? maxMark : 0,
        ...(enteredOn ? { enteredOn } : {}),
      });
    });
  });

  const seen = new Set<string>();
  return components.filter((component) => {
    const key = `${component.enteredOn || ""}|${component.title}|${component.markObtained}|${component.maxMark}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function fetchInternalMarkComponents(
  jar: CookieJar,
  row: InternalMarkRow,
  hiddenFields: Record<string, string>
): Promise<InternalMarkComponent[]> {
  const subjectId = row.subjectId!;
  
  // Extract status parameter from detailCall: funViewComponentWiseMarks(argSubjectId, argSubjectCode, argSubjectDesc, argStatus)
  const statusMatch = row.detailCall?.match(
    /funViewComponentWiseMarks\s*\(\s*['"]?[^'",]+['"]?\s*,\s*['"]?[^'",]+['"]?\s*,\s*['"]?[^'",]+['"]?\s*,\s*['"]?([^'",)]+)['"]?\s*\)/
  );
  const status = statusMatch ? statusMatch[1].trim() : "2";

  // The portal's funViewComponentWiseMarks sends:
  // appParameter.push({name: "iden", value: 1});
  // appParameter.push({name: "hdnSubjectId", value: argSubjectId});
  // appParameter.push({name: "status", value: argStatus});
  const attempts: Record<string, string>[] = [
    { iden: "1", hdnSubjectId: subjectId, status },
    { iden: "1", hdnSubjectId: subjectId, status: "2" },
    { iden: "1", hdnSubjectId: subjectId },
  ];

  for (const attempt of attempts) {
    const body = new URLSearchParams(attempt);

    const res = await fetchPortal(INTERNAL_MARKS_INNER_URL, {
      method: "POST",
      headers: {
        Cookie: jar.getHeader(),
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "User-Agent": USER_AGENT,
        Referer: INTERNAL_MARKS_URL,
        Origin: PORTAL_ORIGIN,
        "X-Requested-With": "XMLHttpRequest",
        Accept: "text/html, */*; q=0.01",
      },
      body: body.toString(),
      redirect: "manual",
    }, "Internal mark component details");

    jar.setFromHeader(res.headers.get("set-cookie"));
    const html = await res.text().catch(() => "");
    if (!res.ok || !html || /youLogin\.jsp|name=["']password["']/i.test(html)) continue;

    const components = parseInternalMarkComponents(html);
    if (components.length > 0) return components;
  }

  return [];
}

async function attachInternalMarkComponents(
  jar: CookieJar,
  internalMarks: InternalMarkRow[],
  hiddenFields: Record<string, string>
): Promise<InternalMarkRow[]> {
  const enriched: InternalMarkRow[] = [];
  for (const row of internalMarks) {
    if (!row.subjectId) {
      enriched.push(row);
      continue;
    }

    try {
      const components = await fetchInternalMarkComponents(jar, row, hiddenFields);
      enriched.push(components.length > 0 ? { ...row, components } : row);
    } catch {
      enriched.push(row);
    }
  }
  return enriched;
}

export function normalizeAttendanceOutput(attendance: AttendanceRow[], sourceUrl: string): string {
  const lines = attendance.map(
    (r) => `${r.code.padEnd(12)} | ${r.name.padEnd(45)} | ${String(r.attended).padStart(2)}/${String(r.total).padStart(2)} hrs (${r.percentage.toFixed(2)}%)`
  );
  return `=== CURRENT ATTENDANCE ===\nSource: ${sourceUrl}\n${lines.join("\n")}\nTotal Subjects: ${attendance.length}`;
}

export function normalizeMarksOutput(marks: MarksReport): string {
  const sections: string[] = ["=== COMPLETED SEMESTERS GRADE & CGPA REPORT ==="];
  sections.push(`Cumulative CGPA: ${marks.cgpa > 0 ? marks.cgpa.toFixed(2) : "N/A"} | Credits Earned: ${marks.creditsEarned}/${marks.creditsRequired}\n`);

  for (const sem of marks.semesters) {
    sections.push(`--- Semester ${sem.semester} (SGPA: ${sem.sgpa > 0 ? sem.sgpa.toFixed(3) : "N/A"}) ---`);
    for (const c of sem.courses) {
      sections.push(`${c.code.padEnd(12)} | ${c.name.padEnd(50)} | ${c.credit} Credits | Grade: ${c.grade}`);
    }
    sections.push("");
  }

  return sections.join("\n").trim();
}

export function normalizeInternalMarksOutput(internalMarks: InternalMarkRow[]): string {
  if (internalMarks.length === 0) {
    return `=== INTERNAL MARK DETAILS ===\nStatus: No internal marks published yet for current semester.`;
  }

  const lines = internalMarks.flatMap((r) => {
    const summary = `${r.code.padEnd(12)} | ${r.name.padEnd(45)} | Mark: ${r.rawMarkText}`;
    if (!r.components?.length) return [summary];
    const details = r.components.map((c) => `  - ${c.enteredOn ? `${c.enteredOn} | ` : ""}${c.title}: ${c.markObtained}/${c.maxMark || "N/A"}`);
    return [summary, ...details];
  });
  return `=== INTERNAL MARK DETAILS ===\n${lines.join("\n")}\nTotal Subjects: ${internalMarks.length}`;
}

function extractCellLines($: any, cell: any): string[] {
  const html = $(cell).html() || "";
  const withLineBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:div|p|li|span|section|article|address)>/gi, "\n")
    .replace(/<(?:div|p|li|span|section|article|address)\b[^>]*>/gi, "\n");
  return loadHtml(`<div>${withLineBreaks}</div>`)
    .text()
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export function parseExamTimetable(html: string): ExamTimetableRow[] {
  const $ = loadHtml(html);
  const rows: ExamTimetableRow[] = [];
  let monthYear = "";
  $("tr").each((_index, element) => {
    const cells = $(element).children("td, th");
    const values = cells.map((_cellIndex, cell) => $(cell).text().replace(/\s+/g, " ").trim()).get();
    if (!values.length) return;
    const joined = values.join(" ");
    if (/^(?:[A-Z][a-z]+\s*[-–,]?\s*20\d{2})$/i.test(joined)) {
      monthYear = joined;
      return;
    }
    if (/subject\s*code/i.test(joined) && /date\s*&\s*session/i.test(joined)) return;
    if (values.length < 3 || !/\b\d{2}[A-Z]{3}\d{3}[A-Z]?\b/i.test(values.join(" "))) return;

    const codeIndex = values.findIndex((value) => /^[A-Z0-9]{7,12}$/i.test(value) && /\d/.test(value));
    if (codeIndex < 0) return;
    const code = values[codeIndex];
    const semester = values.slice(0, codeIndex).filter(Boolean).join(" ");
    const name = values[codeIndex + 1] || "";
    const dateSession = values[codeIndex + 2] || "";
    const hall = values[codeIndex + 3] || "";
    const hallLines = extractCellLines($, cells[codeIndex + 3]);
    const roomIndex = hallLines.findIndex((line) => /^LH\s*-?\s*\d+[A-Z]?$/i.test(line));
    const room = (roomIndex >= 0 ? hallLines[roomIndex] : hall.match(/LH\s*-?\s*\d+/i)?.[0] || "")
      .replace(/\s+/g, "")
      .toUpperCase();
    const floorLevel = /^(GROUND|FIRST|SECOND|THIRD|FOURTH|FIFTH|SIXTH|SEVENTH|EIGHTH|NINTH|TENTH|\d{1,2}(?:ST|ND|RD|TH))(?:\s+FLOOR)?$/i;
    let floorLineIndexes: number[] = [];
    let floorText = "";
    for (let lineIndex = 0; lineIndex < hallLines.length; lineIndex += 1) {
      const combined = `${hallLines[lineIndex]} ${hallLines[lineIndex + 1] || ""}`.trim();
      const single = hallLines[lineIndex];
      if (floorLevel.test(single) || floorLevel.test(combined)) {
        floorText = floorLevel.exec(single)?.[1] || floorLevel.exec(combined)?.[1] || "";
        floorLineIndexes = floorLevel.test(single) ? [lineIndex] : [lineIndex, lineIndex + 1];
        break;
      }
    }
    const floor = floorText ? `${floorText.toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase())} Floor` : "";
    const venue = hallLines
      .filter((_line, lineIndex) => lineIndex !== roomIndex && !floorLineIndexes.includes(lineIndex))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const seat = values[codeIndex + 4] || "";
    const scheduled = Boolean(dateSession && !/^(?:-\s*-|--|—|-)$/.test(dateSession));
    const dateMatch = dateSession.match(/\b(\d{1,2})-([A-Z]{3})-(20\d{2})\b/i);
    const monthNumber = dateMatch ? new Date(`${dateMatch[2]} 1, 2000`).getMonth() + 1 : 0;
    const examDate = dateMatch && monthNumber
      ? `${dateMatch[3]}-${String(monthNumber).padStart(2, "0")}-${String(Number(dateMatch[1])).padStart(2, "0")}`
      : undefined;
    rows.push({ semester, code, name, monthYear, dateSession: scheduled ? dateSession : "", examDate, hall, room, floor, venue, seat, scheduled });
  });
  return rows;
}

export function normalizeExamTimetableOutput(rows: ExamTimetableRow[]): string {
  if (!rows.length) return "=== EXAM TIMETABLE ===\nNo exam timetable rows were returned by the portal.";
  return `=== EXAM TIMETABLE ===\n${rows.map((row) => `${row.code} | ${row.name} | ${row.dateSession || "No end-sem exam scheduled"}${row.hall ? ` | Hall: ${row.hall}` : ""}${row.seat ? ` | Seat: ${row.seat}` : ""}`).join("\n")}\nTotal subjects: ${rows.length}`;
}

export class DirectSrmScraper {
  private static async scrapeAuthenticatedSession(jar: CookieJar): Promise<StudentPortalData> {
    const hrdRes = await fetchPortal(HRD_SYSTEM_URL, {
      headers: {
        Cookie: jar.getHeader(),
        "User-Agent": USER_AGENT,
        Referer: HOME_URL,
      },
      redirect: "manual",
    }, "Authenticated portal page");

    jar.setFromHeader(hrdRes.headers.get("set-cookie"));
    const hrdLocation = hrdRes.headers.get("location") || "";
    const hrdHtml = await hrdRes.text();

    if (isPortalLoggedOut(hrdHtml, hrdLocation)) {
      throw new Error("Authenticated portal session expired");
    }

    const hiddenFields: Record<string, string> = {};
    const hiddenMatches = hrdHtml.matchAll(
      /<input[^>]+type="hidden"[^>]+name="([^"]+)"[^>]+value="([^"]*)"/gi
    );
    for (const m of hiddenMatches) {
      hiddenFields[m[1]] = m[2];
    }

    const attFormData = new URLSearchParams({
      ...hiddenFields,
      ddlReportType: "Student",
      ddlAttendanceFor: "Student",
      btnSubmit: "Submit",
      __EVENTTARGET: "",
      __EVENTARGUMENT: "",
      __LASTFOCUS: "",
    });

    const attPromise = fetchPortal(ATTENDANCE_URL, {
      method: "POST",
      headers: {
        Cookie: jar.getHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
        Referer: HRD_SYSTEM_URL,
      },
      body: attFormData.toString(),
      redirect: "manual",
    }, "Attendance report").then(async (res) => {
      jar.setFromHeader(res.headers.get("set-cookie"));
      return res.text();
    });

    const marksPromise = fetchPortal(MARKS_CREDITS_URL, {
      method: "POST",
      headers: {
        Cookie: jar.getHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
        Referer: HRD_SYSTEM_URL,
      },
      body: new URLSearchParams({
        iden: "8",
        filter: "",
        hdnFormDetails: hiddenFields.hdnFormDetails || "1",
        csrfPreventionSalt: hiddenFields.csrfPreventionSalt || "",
      }).toString(),
      redirect: "manual",
    }, "Semester marks report").then(async (res) => {
      jar.setFromHeader(res.headers.get("set-cookie"));
      return res.text();
    });

    const internalMarksPromise = fetchPortal(INTERNAL_MARKS_URL, {
      method: "POST",
      headers: {
        Cookie: jar.getHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
        Referer: HRD_SYSTEM_URL,
      },
      body: new URLSearchParams({
        iden: "13",
        filter: "",
        hdnFormDetails: hiddenFields.hdnFormDetails || "1",
        csrfPreventionSalt: hiddenFields.csrfPreventionSalt || "",
      }).toString(),
      redirect: "manual",
    }, "Internal marks report").then(async (res) => {
      jar.setFromHeader(res.headers.get("set-cookie"));
      return res.text();
    });

    const examTimetablePromise = fetchPortal(EXAM_TIMETABLE_URL, {
      method: "POST",
      headers: {
        Cookie: jar.getHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
        Referer: HRD_SYSTEM_URL,
      },
      body: new URLSearchParams({
        ...hiddenFields,
        iden: "126",
        filter: "",
        hdnFormDetails: hiddenFields.hdnFormDetails || "1",
        csrfPreventionSalt: hiddenFields.csrfPreventionSalt || "",
      }).toString(),
      redirect: "manual",
    }, "Exam timetable report").then(async (res) => {
      jar.setFromHeader(res.headers.get("set-cookie"));
      return res.text();
    });

    const [attHtml, marksHtml, internalHtml, examHtml] = await Promise.all([
      attPromise,
      marksPromise,
      internalMarksPromise,
      examTimetablePromise,
    ]);

    const attendance = parseAttendanceTable(attHtml);
    const marks = parseMarksTable(marksHtml);
    const internalMarks = await attachInternalMarkComponents(
      jar,
      parseInternalMarksTable(internalHtml),
      hiddenFields
    );
    const examTimetable = parseExamTimetable(examHtml);

    const unifiedMap = new Map<string, UnifiedSubjectRecord>();

    for (const att of attendance) {
      unifiedMap.set(att.code, {
        code: att.code,
        name: att.name,
        attendance: {
          attended: att.attended,
          total: att.total,
          percentage: att.percentage,
        },
      });
    }

    for (const intMark of internalMarks) {
      if (unifiedMap.has(intMark.code)) {
        const item = unifiedMap.get(intMark.code)!;
        item.internalMarks = {
          markObtained: intMark.markObtained,
          maxMark: intMark.maxMark,
          rawText: intMark.rawMarkText,
          components: intMark.components,
        };
      } else {
        unifiedMap.set(intMark.code, {
          code: intMark.code,
          name: intMark.name,
          internalMarks: {
            markObtained: intMark.markObtained,
            maxMark: intMark.maxMark,
            rawText: intMark.rawMarkText,
            components: intMark.components,
          },
        });
      }
    }

    const attendanceOutput = normalizeAttendanceOutput(attendance, ATTENDANCE_URL);
    const marksOutput = normalizeMarksOutput(marks);
    const internalMarksOutput = normalizeInternalMarksOutput(internalMarks);
    const examTimetableOutput = normalizeExamTimetableOutput(examTimetable);

    return {
      attendance,
      attendanceOutput,
      marks,
      marksOutput,
      internalMarks,
      internalMarksOutput,
      examTimetable,
      examTimetableOutput,
      unifiedSubjects: Array.from(unifiedMap.values()),
      sessionEntries: jar.getEntries(),
    };
  }

  static async scrapeWithAuthenticatedSession(
    session: AuthenticatedPortalSession | [string, string][]
  ): Promise<StudentPortalData> {
    const cookies = Array.isArray(session) ? session : session.cookies;
    return this.scrapeAuthenticatedSession(new CookieJar(cookies));
  }

  /**
   * Cheap authenticated request used to keep the portal session warm without
   * pulling every report. Returns the (possibly rotated) cookies so callers can
   * persist them.
   */
  static async pingAuthenticatedSession(
    session: AuthenticatedPortalSession | [string, string][]
  ): Promise<{ valid: boolean; cookies: [string, string][] }> {
    const cookies = Array.isArray(session) ? session : session.cookies;
    const jar = new CookieJar(cookies);

    try {
      const res = await fetchPortal(HRD_SYSTEM_URL, {
        headers: {
          Cookie: jar.getHeader(),
          "User-Agent": USER_AGENT,
          Referer: HOME_URL,
        },
        redirect: "manual",
      }, "Session keep-alive");

      jar.setFromHeader(res.headers.get("set-cookie"));
      const location = res.headers.get("location") || "";
      if (location.includes("youLogin.jsp") || location.includes("LoginServlet")) {
        return { valid: false, cookies: jar.getEntries() };
      }

      const html = await res.text().catch(() => "");
      const valid =
        !/loginManager\/youLogin\.jsp/i.test(html) &&
        !/name=["'](?:password|captcha)["']/i.test(html) &&
        !isGoogleLoginPage(html);

      return { valid, cookies: jar.getEntries() };
    } catch {
      return { valid: false, cookies: jar.getEntries() };
    }
  }

  static async fetchCaptchaSession(): Promise<StoredPortalSession> {
    const jar = new CookieJar();
    const loadTime = Date.now();

    // youLogin.jsp is now a Google-only page. LoginServlet still renders the
    // legacy username/password/CAPTCHA form and is what the scraper posts to.
    const loginRes = await fetchPortal(LOGIN_SERVLET_URL, {
      headers: { "User-Agent": USER_AGENT },
    }, "Portal login page");

    jar.setFromHeader(loginRes.headers.get("set-cookie"));
    const html = await loginRes.text();

    if (isGoogleLoginPage(html) && !/data-src="/i.test(html)) {
      throw new Error("Legacy portal login form unavailable: portal now redirects to Google sign-in");
    }

    const nonce = html.match(/nonce:\s*'([^']+)'/)?.[1] || "";
    const domainFieldName = html.match(/domainFieldName\s*=\s*'([^']+)'/)?.[1] || "";
    const captchaFieldName = html.match(/captchaFieldName\s*=\s*'([^']+)'/)?.[1] || "";
    const randomDelimiter = html.match(/randomDelimiter\s*=\s*'([^']+)'/)?.[1] || "";

    const challengeId = html.match(/id="challengeId"\s+value="([^"]+)"/)?.[1] || "";
    const fpNonce = html.match(/id="fpNonce"\s+value="([^"]+)"/)?.[1] || "";
    const dname = html.match(/id="?dname"?\s+value="([^"]+)"/)?.[1] || "";
    const dataSrc = html.match(/data-src="([^"]+)"/)?.[1] || "";
    const secureToken = html.match(/name="secureToken"\s+value="([^"]+)"/)?.[1] || "";
    const captchaText = html.match(/captchaText\s*=\s*'([^']+)'/)?.[1] || "";

    if (!dataSrc) {
      throw new Error("Captcha data-src not found on login page");
    }

    const domainProof = btoa(`${nonce}:sp.srmist.edu.in`);
    const captchaUrl = `${PORTAL_ORIGIN}${dataSrc}`;

    const captchaRes = await fetchPortal(captchaUrl, {
      headers: {
        Cookie: jar.getHeader(),
        "X-Domain-Proof": domainProof,
        Accept: "image/png, image/jpeg, image/svg+xml, image/*",
        "User-Agent": USER_AGENT,
        Referer: LOGIN_SERVLET_URL,
      },
    }, "Portal CAPTCHA image");

    if (!captchaRes.ok) {
      throw new Error(`Failed to fetch captcha: HTTP ${captchaRes.status}`);
    }

    // The CAPTCHA endpoint rotates the WAF cookie; keep the new value so the
    // login POST carries the same cookies the image was issued against.
    jar.setFromHeader(captchaRes.headers.get("set-cookie"));

    const captchaBuffer = await captchaRes.arrayBuffer();
    const captchaImageBase64 = bytesToBase64(captchaBuffer);

    return {
      cookies: jar.getEntries(),
      nonce,
      domainFieldName,
      captchaFieldName,
      randomDelimiter,
      challengeId,
      fpNonce,
      dname,
      dataSrc,
      loadTime,
      captchaImageBase64,
      secureToken,
      captchaText,
    };
  }

  static async submitLoginAndScrape(
    session: StoredPortalSession,
    netId: string,
    pass: string,
    captcha: string
  ): Promise<StudentPortalData> {
    const jar = new CookieJar(session.cookies);

    // The portal rejects a login that arrives too soon after the page was
    // served. Empirically the cutoff is 2 seconds on the page: 1.9 s fails,
    // 2.1 s succeeds, so wait out the remainder like a human would.
    const elapsed = Date.now() - session.loadTime;
    if (elapsed < MIN_LOGIN_PAGE_MS) {
      await new Promise((resolve) => setTimeout(resolve, MIN_LOGIN_PAGE_MS - elapsed));
    }

    const reversedHost = "sp.srmist.edu.in".split("").reverse().join("");
    const domainValue = btoa(reversedHost);

    // Only the fields the legacy login form actually submits are sent. The
    // bot-detection telemetry payload, the captchaFieldName trap field and the
    // malformed dname input are deliberately omitted: sending them made the
    // portal answer 403 with an empty body.
    const formData = new URLSearchParams();
    formData.append("username", netId);
    formData.append("password", pass);
    formData.append("captcha", captcha);
    formData.append("challengeId", session.challengeId);
    formData.append("fpNonce", session.fpNonce);
    formData.append("fpPayload", "");
    formData.append("fpToken", "");
    if (session.secureToken) formData.append("secureToken", session.secureToken);
    if (session.domainFieldName) formData.append(session.domainFieldName, domainValue);

    const loginRes = await fetchPortal(LOGIN_SERVLET_URL, {
      method: "POST",
      headers: {
        Cookie: jar.getHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
        Referer: LOGIN_SERVLET_URL,
        Origin: PORTAL_ORIGIN,
      },
      body: formData.toString(),
      redirect: "manual",
    }, "Portal login submission");

    jar.setFromHeader(loginRes.headers.get("set-cookie"));
    const loc = loginRes.headers.get("location") || "";

    // A successful legacy login redirects to the logged-in area. Anything else
    // — 403 from the WAF, 200 with the form re-rendered, or a redirect to
    // youLogin.jsp — is a rejected login.
    if (loginRes.status === 403) {
      throw new PortalAuthError(
        "The portal blocked the login request (HTTP 403). Please try again.",
        "LOGIN_BLOCKED",
        true
      );
    }

    if (loginRes.status >= 400 || !loc || loc.includes("youLogin.jsp")) {
      const responseHtml = await loginRes.text().catch(() => "");
      const errorText = extractPortalLoginError(responseHtml);
      throw new PortalAuthError(errorText, classifyLoginError(errorText), true);
    }

    return this.scrapeAuthenticatedSession(jar);
  }
}
