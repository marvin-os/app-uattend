#!/usr/bin/env node
"use strict";

/**
 * uattend.js — minimal uAttend (WorkWell Technologies) API CLI
 * (https://api.workwelltech.com).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar, which swaps the `x-api-key: proxy-internal`
 * sentinel for the real key from the vaulted uattend-api-key. This script
 * never sees or stores a credential — do not add credential handling here.
 *
 * API facts this script leans on (WorkWell's published OpenAPI, uAttend API
 * v1 — copies live in the app repo's docs):
 *   - exactly three endpoints, ALL `POST` with a JSON body, all read-only:
 *       POST /user           {UserId?, Name?, PayrollNumber?}        → {Users: [...]}
 *       POST /reports/punch  {StartDate, EndDate, UserIds?, UsePaging, PageSize?, PageNumber?}
 *                                                                    → {Response{Success,Keys,Messages}, PunchReportLineItems: [...], ...}
 *       POST /timecards      {UserId, Date?}                         → one pay-period timecard object
 *   - EndDate may be at most 3 months after StartDate — longer ranges are
 *     split into sequential windows here;
 *   - PageNumber is 0-indexed; the API gives no "last page" marker when
 *     paging, so the walk stops on a short or empty page;
 *   - errors are AWS API Gateway style: HTTP 400/401/403/404/429/500 with
 *     {"message": "..."}; 429 = back off (retried here with exponential delay).
 *
 * Usage: node uattend.js <command> [args] [--flags]   (see --help)
 */

const pkg = { name: "MarvinOS-uAttend", version: "0.1.0" };

const BASE_URL = "https://api.workwelltech.com";
const AUTH_HEADER = "x-api-key";
const AUTH_SENTINEL = "proxy-internal";
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;
const MAX_PAGES = 10000;
const MAX_WINDOW_DAYS = 90; // and never more than 3 calendar months (API rule)
const MAX_RETRIES_429 = 5;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const PAYCODE_NAMES = { 1: "Regular", 2: "Vacation", 3: "Sick", 4: "Holiday", 5: "Other", 6: "Break", 7: "Lunch" };

const HELP = `uattend — uAttend (WorkWell Technologies) API CLI (auth injected by mbx-proxy)

Usage: node uattend.js <command> [args] [--flags]

Commands (all read-only — the uAttend API has no writes)
  users [--name <q>] [--payroll <n>] [--id <n>] [--inactive]
                                   List users (default hides inactive; --inactive includes them).
                                   --name is a partial/full name match, --payroll an exact payroll number.
  user <userId>                    One user by numeric id
  punches --from <yyyy-mm-dd> --to <yyyy-mm-dd> [--user <id> ...] [--page-size 100]
                                   Raw punch records (one row per in/out pair) for a date range.
                                   Ranges longer than 3 months are split into sequential windows
                                   automatically; every page of every window is read. Summary
                                   line with the count and total hours.
  timecard <userId> [--date <yyyy-mm-dd>]
                                   Pay-period timecard: totals by pay code (REG/OT1/OT2/VAC/SIC/HOL/OTH),
                                   approval + lock state, accruals, daily punch pairs. --date picks the
                                   pay period containing that date (default: the current one).
  hours --from <yyyy-mm-dd> --to <yyyy-mm-dd> [--user <id> ...]
                                   Hours worked per user over a range (aggregated from punches).
  whoami | ping                    POST /user {} and report the user count — proves the connection.

Conventions
  --json       print the raw API response(s) instead of a table
  --compact    single-line JSON (with --json)
  --user       repeatable (or comma-separated): restrict punches / hours to these user ids
  --page-size  punches page size (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE})
  Dates are yyyy-mm-dd. All times are the account's local time as uAttend reports them.

Exit codes
  0 ok · 1 API error (4xx/5xx other than auth/rate-limit, or Response.Success=false) · 2 usage error ·
  3 network error · 4 auth (401/403/407: connect on the uAttend App page, or the key is wrong / IP-restricted) ·
  6 rate limited (429 after ${MAX_RETRIES_429} retries)

Examples
  node uattend.js ping
  node uattend.js users --name "smith"
  node uattend.js user 12345 --json
  node uattend.js punches --from 2026-01-01 --to 2026-01-31
  node uattend.js punches --from 2025-01-01 --to 2025-12-31 --user 12345 --json
  node uattend.js timecard 12345 --date 2026-01-15
  node uattend.js hours --from 2026-01-01 --to 2026-01-31
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["json", "compact", "inactive", "help", "h"]);
const REPEATABLE_FLAGS = new Set(["user"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const push = (key, value) => {
    if (REPEATABLE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(value);
    } else {
      flags[key] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      push(key, m[2]);
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      push(key, argv[++i]);
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function fail(msg, code = 2) {
  process.stderr.write(`uattend: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`uattend: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function asList(v) {
  if (v === undefined || v === true) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.flatMap((x) => String(x).split(",")).map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse yyyy-mm-dd into a UTC Date (midnight). Throws on anything else. */
function parseDate(value, label = "date") {
  const s = str(value);
  const m = s ? DATE_RE.exec(s.trim()) : null;
  if (!m) throw new Error(`${label} must be yyyy-mm-dd (got ${JSON.stringify(value)})`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw new Error(`${label} ${s} is not a real calendar date`);
  }
  return d;
}

function fmtDate(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(d, n) {
  return new Date(d.getTime() + n * 86400000);
}

/** Add calendar months, clamping the day (2024-01-31 + 1 → 2024-02-29). */
function addMonths(d, n) {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const day = d.getUTCDate();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, lastDay)));
}

function daysBetween(a, b) {
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

/** Today's date (UTC) as yyyy-mm-dd. */
function today({ now = Date.now() } = {}) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Split [from, to] (yyyy-mm-dd, inclusive) into contiguous windows the
 * uAttend punch report accepts: each window spans at most `maxDays` days
 * AND its end is less than 3 calendar months after its start (the API's
 * "EndDate cannot be more than 3 months after StartDate" rule). Returns
 * [{StartDate, EndDate}] in order; a single window when the range fits.
 */
function chunkDateRange(from, to, { maxDays = MAX_WINDOW_DAYS } = {}) {
  const start = parseDate(from, "--from");
  const end = parseDate(to, "--to");
  if (end < start) throw new Error(`--to (${fmtDate(end)}) must not be before --from (${fmtDate(start)})`);
  const windows = [];
  let cursor = start;
  while (cursor <= end) {
    const byDays = addDays(cursor, maxDays - 1);
    const byMonths = addDays(addMonths(cursor, 3), -1);
    let windowEnd = byDays < byMonths ? byDays : byMonths;
    if (windowEnd > end) windowEnd = end;
    windows.push({ StartDate: fmtDate(cursor), EndDate: fmtDate(windowEnd) });
    cursor = addDays(windowEnd, 1);
  }
  return windows;
}

/** "HH:mm" (hours may exceed 24, e.g. "123:45") → minutes; null when unparsable. */
function parseHHmm(value) {
  if (value === undefined || value === null) return null;
  const m = /^\s*(-)?(\d+):([0-5]?\d)\s*$/.exec(String(value));
  if (!m) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return m[1] ? -minutes : minutes;
}

function fmtHHmm(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "";
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(Math.round(minutes));
  return `${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, "0")}`;
}

function fmtHoursDecimal(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "";
  return (minutes / 60).toFixed(2);
}

/** Sum of `Tot` across punch line items; `unparsed` counts rows without a usable total. */
function totalMinutes(punches) {
  let minutes = 0;
  let unparsed = 0;
  for (const p of punches) {
    const m = parseHHmm(p && p.Tot);
    if (m === null) unparsed++;
    else minutes += m;
  }
  return { minutes, unparsed };
}

/** Per-user aggregation of punch line items (for `hours`). Sorted by UserId. */
function aggregateHours(punches) {
  const byUser = new Map();
  for (const p of punches) {
    if (!p || typeof p !== "object") continue;
    const key = String(p.UserId);
    let row = byUser.get(key);
    if (!row) {
      row = { UserId: p.UserId, Name: [p.FirstName, p.LastName].filter(Boolean).join(" "), PayrollNumber: p.PayrollNumber || "", Punches: 0, Minutes: 0, Unparsed: 0, Days: new Set() };
      byUser.set(key, row);
    }
    row.Punches++;
    const m = parseHHmm(p.Tot);
    if (m === null) row.Unparsed++;
    else row.Minutes += m;
    if (p.PunchDate) row.Days.add(p.PunchDate);
  }
  return [...byUser.values()]
    .sort((a, b) => Number(a.UserId) - Number(b.UserId))
    .map((r) => ({ UserId: r.UserId, Name: r.Name, PayrollNumber: r.PayrollNumber, Days: r.Days.size, Punches: r.Punches, Hours: fmtHoursDecimal(r.Minutes), HHmm: fmtHHmm(r.Minutes), Unparsed: r.Unparsed }));
}

/** Body for POST /user from CLI flags. */
function buildUsersBody(flags) {
  const body = {};
  if (flags.id !== undefined) {
    const n = Number(str(flags.id));
    if (!Number.isInteger(n) || n <= 0) throw new Error("--id must be a positive integer user id");
    body.UserId = n;
  }
  if (str(flags.name) !== undefined) body.Name = String(flags.name);
  if (str(flags.payroll) !== undefined) body.PayrollNumber = String(flags.payroll);
  return body;
}

/** User ids from --user (repeatable / comma-separated) as integers. */
function parseUserIds(v) {
  const ids = asList(v).map((s) => {
    const n = Number(s);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--user must be a positive integer user id (got ${JSON.stringify(s)})`);
    return n;
  });
  return [...new Set(ids)];
}

/** One page's body for POST /reports/punch. */
function buildPunchBody(window, { userIds = [], pageSize = DEFAULT_PAGE_SIZE, pageNumber = 0 } = {}) {
  const body = { StartDate: window.StartDate, EndDate: window.EndDate, UsePaging: true, PageSize: pageSize, PageNumber: pageNumber };
  if (userIds.length) body.UserIds = userIds;
  return body;
}

/** Body for POST /timecards. */
function buildTimecardBody(userId, date) {
  const n = Number(str(userId));
  if (!Number.isInteger(n) || n <= 0) throw new Error("<userId> must be a positive integer");
  const body = { UserId: n };
  if (str(date) !== undefined) body.Date = fmtDate(parseDate(date, "--date"));
  return body;
}

/**
 * Map an HTTP status (+ parsed body) to {exit, kind, message}. kind is
 * auth | rateLimit | notFound | badRequest | server | api.
 */
function classifyHttpError(status, body) {
  const message = body && typeof body === "object" && typeof body.message === "string" ? body.message : undefined;
  const errorCode = body && typeof body === "object" ? String(body.errorCode || body.error || "") : "";
  // mbx-proxy answers for a missing connection: 407 missing_secret, or 403 PROVIDER_WRITE_CONNECTION_REQUIRED
  // (every uAttend call is a POST, which the proxy only lets through once the provider is connected).
  if (status === 407 || /missing_secret|CONNECTION_REQUIRED/i.test(errorCode)) {
    return { exit: 4, kind: "auth", noConnection: true, message: `no uAttend connection — the proxy did not inject the key${message ? ` (${message})` : ""}` };
  }
  if (status === 401) return { exit: 4, kind: "auth", message: message || "Unauthorized — the API key is missing, wrong or revoked" };
  if (status === 403) return { exit: 4, kind: "auth", message: message || "Forbidden — IP restriction on the key, missing permission, or wrong endpoint URL" };
  if (status === 429) return { exit: 6, kind: "rateLimit", message: message || "Too Many Requests" };
  if (status === 404) return { exit: 1, kind: "notFound", message: message || "Not Found — wrong endpoint URL" };
  if (status === 400) return { exit: 1, kind: "badRequest", message: message || "Bad Request — malformed body or missing required field" };
  if (status >= 500) return { exit: 1, kind: "server", message: message || `HTTP ${status}` };
  return { exit: 1, kind: "api", message: message || `HTTP ${status}` };
}

/**
 * The punch report carries an application status: Response{Success, Keys,
 * Messages}. Returns null when fine, else a one-line description.
 */
function responseFailure(body) {
  const r = body && typeof body === "object" ? body.Response : undefined;
  if (!r || typeof r !== "object" || r.Success !== false) return null;
  const msgs = [];
  for (const source of [r.Messages, r.Keys]) {
    if (source && typeof source === "object") {
      for (const [k, v] of Object.entries(source)) msgs.push(`${k}: ${Array.isArray(v) ? v.join("; ") : String(v)}`);
    }
  }
  return msgs.length ? msgs.join(" | ") : "Response.Success is false";
}

function summariseUser(u) {
  return {
    UserId: u.UserId,
    Name: [u.FirstName, u.LastName].filter(Boolean).join(" "),
    Role: u.Role,
    DepartmentId: u.DepartmentId,
    Active: u.IsActive === undefined ? "" : u.IsActive ? "yes" : "no",
    Email: u.Email || "",
    PayrollNumber: u.PayrollNumber || "",
    Phone: u.PhoneNumber || "",
    EmployeeRef: u.EmployeeReferenceID || "",
  };
}

function summarisePunch(p) {
  return {
    Id: p.Id,
    UserId: p.UserId,
    Name: [p.FirstName, p.LastName].filter(Boolean).join(" "),
    Date: p.PunchDate,
    Day: p.DayAbbrev,
    Dept: p.DepartmentCode || p.DepartmentName || "",
    Paycode: PAYCODE_NAMES[p.PaycodeId] || (p.PaycodeId === undefined ? "" : String(p.PaycodeId)),
    In: [p.InDate !== p.PunchDate ? p.InDate : "", p.InTime].filter(Boolean).join(" "),
    Out: [p.OutDate !== p.PunchDate ? p.OutDate : "", p.OutTime].filter(Boolean).join(" "),
    Tot: p.Tot || "",
    InBy: p.InPunchMethod || "",
    OutBy: p.OutPunchMethod || "",
  };
}

/** A compact, printable view of a timecard response. */
function summariseTimecard(tc) {
  const t = (tc && tc.Timecard) || {};
  const totals = {
    REG: t.RegularTime,
    OT1: t.Overtime1Time,
    OT2: t.Overtime2Time,
    VAC: t.VacationTime,
    SIC: t.SickTime,
    HOL: t.HolidayTime,
    OTH: t.OtherTime,
    Total: t.SumOfTotalHours,
  };
  const weeks = [];
  const weekCount = Number(t.WeekCount) || 0;
  for (let i = 1; i <= Math.min(weekCount, 6); i++) weeks.push(t[`Week${i}`]);
  const workdays = (Array.isArray(t.Workdays) ? t.Workdays : []).map((d) => ({
    Date: d.Day3 || d.Day2,
    Day: d.Day1,
    REG: d.RegularTime,
    OT1: d.Overtime1Time,
    OT2: d.Overtime2Time,
    VAC: d.VacationTime,
    SIC: d.SickTime,
    HOL: d.HolidayTime,
    OTH: d.OtherTime,
    Punches: (Array.isArray(d.PunchPairs) ? d.PunchPairs : []).map((p) => ({
      PunchId: p.PunchId,
      Paycode: PAYCODE_NAMES[p.Paycode] || p.Paycode,
      Dept: p.DepartmentName,
      In: [p.InDate, p.InTime].filter(Boolean).join(" "),
      Out: [p.OutDate, p.OutTime].filter(Boolean).join(" "),
      Total: p.TotalHours,
      Note: p.Note || p.Description || "",
    })),
  }));
  return {
    Name: [tc.FirstName || t.FirstName, tc.LastName || t.LastName].filter(Boolean).join(" "),
    PayrollNumber: tc.PayrollNumber || t.PayrollNumber || "",
    Period: { StartDate: tc.StartDate || t.StartDate, EndDate: tc.EndDate || t.EndDate, CurrentPayPeriodStart: tc.CurrentPayPeriodStart, CurrentPayPeriodEnd: tc.CurrentPayPeriodEnd, WeekCount: t.WeekCount },
    Approval: tc.ApprovalVerbiage || "",
    Locked: tc.IsLock === 1 || tc.IsLock === true,
    HomeDepartment: tc.HomeDepartment ? tc.HomeDepartment.DepartmentName : undefined,
    Totals: totals,
    GrossPay: t.TotalGrossPay !== undefined ? { REG: t.RegularGrossPay, OT1: t.Overtime1GrossPay, OT2: t.Overtime2GrossPay, VAC: t.VacationGrossPay, SIC: t.SickGrossPay, HOL: t.HolidayGrossPay, OTH: t.OtherGrossPay, Total: t.TotalGrossPay } : undefined,
    Weeks: weeks,
    Accruals: (Array.isArray(t.Accruals) ? t.Accruals : []).map((a) => ({ Code: a.Code, Accrued: a.Accrued, Used: a.Used, Available: a.Available })),
    Workdays: workdays,
    Tips: Array.isArray(t.Tips) ? t.Tips.length : 0,
    ExtendedPunchDays: Array.isArray(tc.ExtendedPunchData) ? tc.ExtendedPunchData.length : 0,
  };
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Render a fixed-width text table. Returns the string (no trailing newline). */
function formatTable(headers, rows) {
  if (!headers.length) return "(no columns)";
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => cellText(r[i]).length)));
  const line = (cells) => cells.map((c, i) => cellText(c).padEnd(widths[i])).join("  ").replace(/\s+$/, "");
  const out = [line(headers), widths.map((w) => "-".repeat(w)).join("  ")];
  for (const r of rows) out.push(line(r));
  return out.join("\n");
}

function printJson(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function printObjects(objects, flags, footer) {
  const headers = Array.from(objects.reduce((set, o) => (Object.keys(o).forEach((k) => set.add(k)), set), new Set()));
  const rows = objects.map((o) => headers.map((h) => o[h]));
  process.stdout.write(formatTable(headers, rows) + "\n");
  if (footer) process.stdout.write(`\n${footer}\n`);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

// Injectable for tests (stubbed fetch / no real sleeping).
let fetchImpl = (...args) => globalThis.fetch(...args);
let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function setFetch(fn) {
  fetchImpl = fn;
}
function setSleep(fn) {
  sleepImpl = fn;
}

function baseHeaders() {
  return {
    [AUTH_HEADER]: AUTH_SENTINEL,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

function authRemedy(status, message, noConnection) {
  if (status === 407 || noConnection) {
    note(`${status} — no uAttend connection (or the proxy could not inject the key). Ask the user to connect uAttend on the uAttend App page in MarvinOS; the key comes from WorkWell Technologies support. Never ask for the key in chat.`);
    return;
  }
  if (status === 403) {
    note(`403 ${message || ""} — WorkWell may have IP-restricted the key (support needs the MarvinOS egress IPs), the key lacks permission, or the endpoint URL is wrong ("Missing Authentication Token" = wrong path).`);
    return;
  }
  note(`${status} ${message || ""} — the API key was rejected or revoked. Ask the user to reconnect on the uAttend App page in MarvinOS with the key WorkWell Technologies support issued.`);
}

/**
 * POST `path` with a JSON body. Retries 429 with exponential backoff (up to
 * MAX_RETRIES_429 times), exits on auth / network / API errors, and returns
 * the parsed JSON body on 2xx. The key never appears here: the proxy injects it.
 */
async function call(path, body, { retries = MAX_RETRIES_429 } = {}) {
  const url = `${BASE_URL}${path}`;
  const init = { method: "POST", headers: baseHeaders(), body: JSON.stringify(body === undefined ? {} : body) };
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      const cause = e && e.cause && e.cause.code ? ` (${e.cause.code})` : "";
      note(`network error calling ${url}: ${e.message}${cause}`);
      process.exit(3);
    }
    const textBody = await res.text();
    let data;
    try {
      data = textBody ? JSON.parse(textBody) : {};
    } catch {
      data = { raw: textBody.slice(0, 2000) };
    }
    if (res.status === 429 && attempt < retries) {
      const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
      note(`429 rate limited — retrying in ${delay / 1000}s (${attempt + 1}/${retries})`);
      await sleepImpl(delay);
      continue;
    }
    const hint = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-marvinos-proxy-hint") : null;
    if (!res.ok) {
      const cls = classifyHttpError(res.status, data);
      const err = { status: res.status, url, kind: cls.kind, message: cls.message, ...(hint ? { proxyHint: hint } : {}), body: data };
      process.stderr.write(JSON.stringify(err, null, 2) + "\n");
      if (cls.kind === "auth") authRemedy(res.status, cls.message, cls.noConnection);
      if (cls.kind === "rateLimit") note(`429 — still rate limited after ${retries} retries. Wait a minute before trying again; do not loop.`);
      if (cls.kind === "notFound") note("404 — the endpoint path must be exactly /user, /timecards or /reports/punch.");
      process.exit(cls.exit);
    }
    const failure = responseFailure(data);
    if (failure) {
      process.stderr.write(JSON.stringify({ status: res.status, url, kind: "api", message: failure, body: data }, null, 2) + "\n");
      process.exit(1);
    }
    return data;
  }
}

/**
 * Read every page of every window of a punch report. `onPage` (optional) is
 * called with {window, pageNumber, count}. Returns {punches, windows, pages, raw}.
 */
async function fetchAllPunches(windows, { userIds = [], pageSize = DEFAULT_PAGE_SIZE, onPage } = {}) {
  const punches = [];
  const raw = [];
  let pages = 0;
  for (const window of windows) {
    for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
      const body = buildPunchBody(window, { userIds, pageSize, pageNumber });
      const data = await call("/reports/punch", body);
      raw.push(data);
      pages++;
      const items = Array.isArray(data && data.PunchReportLineItems) ? data.PunchReportLineItems : [];
      if (onPage) onPage({ window, pageNumber, count: items.length });
      punches.push(...items);
      if (items.length === 0 || items.length < pageSize) break;
    }
  }
  return { punches, windows, pages, raw };
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

function tryBuild(fn) {
  try {
    return fn();
  } catch (e) {
    return fail(e.message);
  }
}

async function cmdUsers(positional, flags) {
  const body = tryBuild(() => buildUsersBody(flags));
  const data = await call("/user", body);
  const all = Array.isArray(data && data.Users) ? data.Users : [];
  const users = flags.inactive ? all : all.filter((u) => u && u.IsActive !== false);
  if (flags.json) return printJson(flags.inactive ? data : { ...data, Users: users }, flags);
  const hidden = all.length - users.length;
  if (!users.length) return process.stdout.write(`no users${hidden ? ` (${hidden} inactive hidden — add --inactive)` : ""}\n`);
  printObjects(users.map(summariseUser), flags, `${users.length} user(s)${hidden ? ` · ${hidden} inactive hidden (add --inactive)` : ""}`);
}

async function cmdUser(positional, flags) {
  const id = Number(positional[0]);
  if (!Number.isInteger(id) || id <= 0) fail("usage: user <userId>");
  const data = await call("/user", { UserId: id });
  const users = Array.isArray(data && data.Users) ? data.Users : [];
  if (!users.length) fail(`user ${id} not found`, 1);
  if (flags.json) return printJson(data, flags);
  const u = users[0];
  const view = { ...summariseUser(u), EmployeeNote: u.EmployeeReferenceNote || "" };
  const rows = Object.entries(view).map(([k, v]) => [k, v]);
  process.stdout.write(formatTable(["Field", "Value"], rows) + "\n");
}

function punchQuery(flags) {
  if (str(flags.from) === undefined || str(flags.to) === undefined) fail("--from <yyyy-mm-dd> and --to <yyyy-mm-dd> are required");
  const windows = tryBuild(() => chunkDateRange(flags.from, flags.to));
  const userIds = tryBuild(() => parseUserIds(flags.user));
  const pageSize = flags["page-size"] === undefined ? DEFAULT_PAGE_SIZE : Number(flags["page-size"]);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) fail(`--page-size must be 1-${MAX_PAGE_SIZE}`);
  return { windows, userIds, pageSize };
}

async function cmdPunches(positional, flags) {
  const { windows, userIds, pageSize } = punchQuery(flags);
  if (windows.length > 1) note(`range split into ${windows.length} windows (uAttend allows at most 3 months per request): ${windows.map((w) => `${w.StartDate}..${w.EndDate}`).join(", ")}`);
  const result = await fetchAllPunches(windows, { userIds, pageSize });
  const { minutes, unparsed } = totalMinutes(result.punches);
  if (flags.json) return printJson({ From: windows[0].StartDate, To: windows[windows.length - 1].EndDate, Windows: windows, Pages: result.pages, Count: result.punches.length, TotalHours: fmtHHmm(minutes), PunchReportLineItems: result.punches }, flags);
  if (!result.punches.length) return process.stdout.write(`no punches between ${windows[0].StartDate} and ${windows[windows.length - 1].EndDate}${userIds.length ? ` for user(s) ${userIds.join(", ")}` : ""}\n`);
  const hours = unparsed ? `${fmtHHmm(minutes)} (${unparsed} row(s) without a total)` : fmtHHmm(minutes);
  printObjects(result.punches.map(summarisePunch), flags, `${result.punches.length} punch(es) · ${windows.length} window(s), ${result.pages} page(s) · total ${hours} (${fmtHoursDecimal(minutes)} h)`);
}

async function cmdHours(positional, flags) {
  const { windows, userIds, pageSize } = punchQuery(flags);
  const result = await fetchAllPunches(windows, { userIds, pageSize });
  const rows = aggregateHours(result.punches);
  const { minutes } = totalMinutes(result.punches);
  if (flags.json) return printJson({ From: windows[0].StartDate, To: windows[windows.length - 1].EndDate, Users: rows, TotalHours: fmtHHmm(minutes) }, flags);
  if (!rows.length) return process.stdout.write(`no punches between ${windows[0].StartDate} and ${windows[windows.length - 1].EndDate}\n`);
  printObjects(rows, flags, `${rows.length} user(s) · ${result.punches.length} punch(es) · total ${fmtHHmm(minutes)} (${fmtHoursDecimal(minutes)} h) from ${windows[0].StartDate} to ${windows[windows.length - 1].EndDate}`);
}

async function cmdTimecard(positional, flags) {
  if (!positional[0]) fail("usage: timecard <userId> [--date yyyy-mm-dd]");
  const body = tryBuild(() => buildTimecardBody(positional[0], flags.date));
  const data = await call("/timecards", body);
  if (flags.json) return printJson(data, flags);
  const s = summariseTimecard(data);
  const out = [];
  out.push(`${s.Name || `user ${body.UserId}`}${s.PayrollNumber ? ` (payroll ${s.PayrollNumber})` : ""}${s.HomeDepartment ? ` · ${s.HomeDepartment}` : ""}`);
  out.push(`Pay period ${s.Period.StartDate || "?"} → ${s.Period.EndDate || "?"}${s.Period.WeekCount ? ` (${s.Period.WeekCount} week(s))` : ""} · approval: ${s.Approval || "n/a"} · locked: ${s.Locked ? "yes" : "no"}`);
  out.push("");
  out.push(formatTable(["Paycode", "Hours"], Object.entries(s.Totals).map(([k, v]) => [k, v === undefined ? "" : v])));
  if (s.Weeks.length) out.push("", formatTable(s.Weeks.map((_, i) => `Week${i + 1}`), [s.Weeks]));
  if (s.Accruals.length) out.push("", formatTable(["Accrual", "Accrued", "Used", "Available"], s.Accruals.map((a) => [a.Code, a.Accrued, a.Used, a.Available])));
  const punchRows = [];
  for (const d of s.Workdays) {
    if (!d.Punches.length) punchRows.push([d.Date, d.Day, "", "", "", "", d.REG, d.OT1]);
    for (const p of d.Punches) punchRows.push([d.Date, d.Day, p.Paycode, p.Dept, p.In, p.Out, p.Total, p.Note]);
  }
  if (punchRows.length) out.push("", formatTable(["Date", "Day", "Paycode", "Dept", "In", "Out", "Total", "Note"], punchRows));
  else out.push("", "(no workdays with punches in this pay period)");
  process.stdout.write(out.join("\n") + "\n");
}

async function cmdPing(positional, flags) {
  const data = await call("/user", {});
  const users = Array.isArray(data && data.Users) ? data.Users : [];
  const active = users.filter((u) => u && u.IsActive !== false).length;
  if (flags.json) return printJson({ ok: true, users: users.length, active }, flags);
  process.stdout.write(`ok — uAttend connection works: ${users.length} user(s) in the account (${active} active)\n`);
}

const COMMANDS = {
  users: cmdUsers,
  user: cmdUser,
  punches: cmdPunches,
  hours: cmdHours,
  timecard: cmdTimecard,
  whoami: cmdPing,
  ping: cmdPing,
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional.shift();
  if (!command || flags.help || flags.h || command === "help") {
    process.stdout.write(HELP);
    process.exit(command || flags.help || flags.h ? 0 : 2);
  }
  const fn = COMMANDS[command];
  if (!fn) fail(`unknown command "${command}" (see --help)`);
  await fn(positional, flags);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  parseArgs,
  parseDate,
  addMonths,
  daysBetween,
  today,
  chunkDateRange,
  parseHHmm,
  fmtHHmm,
  fmtHoursDecimal,
  totalMinutes,
  aggregateHours,
  buildUsersBody,
  parseUserIds,
  buildPunchBody,
  buildTimecardBody,
  classifyHttpError,
  responseFailure,
  summariseUser,
  summarisePunch,
  summariseTimecard,
  formatTable,
  setFetch,
  setSleep,
  call,
  fetchAllPunches,
  main,
  COMMANDS,
  BASE_URL,
  AUTH_HEADER,
  AUTH_SENTINEL,
  DEFAULT_PAGE_SIZE,
  MAX_WINDOW_DAYS,
  MAX_RETRIES_429,
};
