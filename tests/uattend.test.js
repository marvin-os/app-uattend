"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const ua = require(path.join(ROOT, "skills", "uattend", "uattend.js"));
const { validateSourceDeclaration, declarationHash, diffDeclarations } = require(path.join(ROOT, "scripts", "vendor", "source-declaration-schema.js"));

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const app = readJson("app-manifest.json");
const recipe = readJson("connections/uattend/marvinos-connection.json");
const declaration = readJson("sources/uattend/marvinos-source.json");
const skill = readJson("skills/uattend/marvinos-manifest.json");
const ctx = { appSlug: app.slug, recipe, builtinSources: ["shopify", "stripe", "ehub", "easypost", "quickbooks", "declaredrest"] };
const clone = (v) => JSON.parse(JSON.stringify(v));

const CLI = path.join(ROOT, "skills", "uattend", "uattend.js");
const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", ...env } });

// ---------------------------------------------------------------------------
// manifests parse + cross-file consistency
// ---------------------------------------------------------------------------

test("identity: app slug == source == connectionProviderKey == recipe providerKey == skill == 'uattend' (no hyphen)", () => {
  assert.equal(app.slug, "uattend");
  assert.match(app.slug, /^[a-z][a-z0-9_]*$/);
  assert.equal(declaration.source, "uattend");
  assert.equal(declaration.connectionProviderKey, "uattend");
  assert.equal(recipe.providerKey, "uattend");
  assert.deepEqual(app.dataSources, [{ source: "uattend", connectionProviderKey: "uattend", engine: "declared" }]);
  assert.deepEqual(app.skills.map((s) => s.name), ["uattend"]);
  assert.equal(skill.name, "uattend");
  assert.equal(skill.requiredConnections[0].providerKey, "uattend");
  assert.equal(app.ownerOrg.slug, "uattend");
  assert.equal(app.ownerOrg.name, "uAttend (WorkWell Technologies)");
  assert.equal(app.category, "INTEGRATION");
  assert.deepEqual(app.allowedAuthModes, ["shared", "per_user"]);
  assert.equal(app.defaultAuthMode, "shared");
  assert.equal(app.logoUrl, "https://www.google.com/s2/favicons?domain=uattend.com&sz=64");
  assert.deepEqual(app.skills[0].tags, ["integration", "time-tracking", "attendance", "payroll", "hr", "uattend", "workwell"]);
  assert.equal(app.skills[0].enabledByDefault, false);
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(path.join(ROOT, "skills/uattend/SKILL.md"), "utf8"));
  assert.match(fm[1], /^name:\s*uattend$/m);
});

test("skill route: x-api-key {{secret}} over https://api.workwelltech.com, one vaulted key, resolveOrder user→organization, three READ-ONLY POSTs", () => {
  const route = skill.routes[0];
  assert.equal(route.baseUrl, "https://api.workwelltech.com");
  assert.equal(route.auth.type, "apiKey");
  assert.equal(route.auth.headerName, "x-api-key");
  assert.equal(route.auth.template, "{{secret}}");
  assert.equal(route.auth.secretName, "uattend-api-key");
  assert.equal(route.auth.connectionField, "apiKey");
  assert.deepEqual(route.auth.resolveOrder, ["user", "organization"]);
  assert.deepEqual(skill.setup.secrets.map((s) => s.name), ["uattend-api-key"]);
  assert.equal(skill.setup.secrets[0].openclawDummyValue, "proxy-internal");
  assert.deepEqual(app.authenticationMethods.map((m) => [m.type, m.secretName]), [["API_KEY", "uattend-api-key"]]);
  assert.deepEqual(skill.requires.apis, ["api.workwelltech.com"]);
  const fields = skill.requiredConnections[0].fieldShape.fields;
  assert.deepEqual(fields.map((f) => [f.name, f.sensitive, f.required, f.secretName]), [["apiKey", true, true, "uattend-api-key"]]);
  assert.deepEqual(route.endpoints.map((e) => `${e.method} ${e.path}`), ["POST /user", "POST /reports/punch", "POST /timecards"]);
  for (const e of route.endpoints) assert.match(e.description, /^READ-ONLY POST:/, e.path);
});

// ---------------------------------------------------------------------------
// connection recipe
// ---------------------------------------------------------------------------

test("recipe: one api_key method, admin audience, org-shared, single sensitive apiKey field, support-request prerequisite", () => {
  assert.equal(recipe.methods.length, 1);
  const m = recipe.methods[0];
  assert.equal(m.id, "api-key");
  assert.equal(m.authType, "api_key");
  assert.equal(m.audience, "admin");
  assert.equal(m.reconnect, "api_key");
  assert.equal(recipe.sharing.default, "organization");
  assert.deepEqual(m.fields.map((f) => [f.name, f.sensitive, f.required]), [["apiKey", true, true]]);
  const p = m.prerequisites.find((x) => x.id === "request-api-key");
  assert.ok(p, "request-api-key prerequisite present");
  assert.equal(p.tier, "organization");
  const text = JSON.stringify(p) + recipe.agentGuidance;
  for (const needle of ["WorkWell Technologies support", "integrating", "how often", "active immediately", "all data", "IP", "egress"]) assert.match(text, new RegExp(needle, "i"), needle);
  assert.match(recipe.agentGuidance, /Never ask the user to paste/);
});

test("recipe apiKey format: opaque, 16-256 non-space chars, surrounding whitespace tolerated", () => {
  const re = new RegExp(recipe.methods[0].fields[0].format);
  assert.match("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", re);
  assert.match("  AbCdEfGhIjKlMnOpQrStUvWxYz  ", re);
  assert.doesNotMatch("short", re);
  assert.doesNotMatch("has space in the middle of it ok", re);
  assert.doesNotMatch("x".repeat(257), re);
  assert.doesNotMatch("", re);
});

test("recipe test probe: POST /user with body {} on https://api.workwelltech.com expecting 200 (status only)", () => {
  const t = recipe.methods[0].test;
  assert.equal(t.method, "POST");
  assert.equal(t.path, "/user");
  assert.equal(t.baseUrl, "https://api.workwelltech.com");
  assert.deepEqual(t.body, {});
  assert.equal(t.expect.status, 200);
  assert.equal(t.expect.connectedAs, undefined, "a user list has no 'me'");
});

// ---------------------------------------------------------------------------
// source declaration (vendored validator + POST/body/window extension)
// ---------------------------------------------------------------------------

test("declaration validates against the vendored validator and the recipe", () => {
  assert.deepEqual(validateSourceDeclaration(declaration, ctx), []);
  assert.equal(typeof declarationHash(declaration), "string");
  assert.deepEqual(diffDeclarations(declaration, declaration), []);
});

test("declaration: x-api-key header auth, POST defaults, three resources matching the OpenAPI", () => {
  assert.equal(declaration.baseUrl, "https://api.workwelltech.com");
  assert.deepEqual(declaration.auth, { scheme: "header", name: "x-api-key", value: "fields.apiKey" });
  assert.deepEqual(declaration.defaults, { method: "POST", body: {} });
  assert.deepEqual(declaration.limits, { maxInFlight: 1, requestsPerSecond: 2 });
  assert.equal(declaration.responseStatus, undefined, "only /reports/punch carries Response.Success — a top-level responseStatus would fail /user and /timecards");
  const byName = Object.fromEntries(declaration.resources.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName), ["users", "punches", "timecards"]);
  // users-api.openapi.yml L120-127: GetUsersResponse.Users[]; L74: UserId
  assert.equal(byName.users.path, "/user");
  assert.equal(byName.users.recordsAt, "/Users");
  assert.equal(byName.users.primaryKey, "UserId");
  assert.deepEqual(byName.users.pagination, { style: "link" });
  // punch-reports-api.openapi.yml L224-228: PunchReportResponse.PunchReportLineItems[]; L134: Id; L108-129: request body
  assert.equal(byName.punches.path, "/reports/punch");
  assert.equal(byName.punches.recordsAt, "/PunchReportLineItems");
  assert.equal(byName.punches.primaryKey, "Id");
  assert.deepEqual(byName.punches.body, { UsePaging: true });
  assert.deepEqual(byName.punches.pagination, { style: "page", in: "body", pageParam: "PageNumber", sizeParam: "PageSize", size: 100, firstPage: 0 });
  assert.deepEqual(byName.punches.incremental.range, { startParam: "StartDate", endParam: "EndDate", format: "date", in: "body", maxSpanDays: 89, historyStartDays: 730 });
  assert.ok(byName.punches.incremental.range.maxSpanDays <= 90, "EndDate at most 3 months after StartDate");
  assert.equal(byName.punches.incremental.lookbackMinutes, 10080);
  assert.equal(byName.punches.incremental.reconcileDays, 30);
  // timecards-api.openapi.yml L318-329: GetTimecardRequest {UserId, Date?}; L243: one object per call
  assert.equal(byName.timecards.path, "/timecards");
  assert.equal(byName.timecards.shape, "object");
  assert.equal(byName.timecards.primaryKey, "UserId");
  assert.equal(byName.timecards.parentKey, "UserId");
  assert.deepEqual(byName.timecards.parent, { resource: "users", field: "UserId" });
  assert.deepEqual(byName.timecards.body, { UserId: "{parent.UserId}", Date: "{run.today}" });
});

test("validator extension: body only on POST, no secrets in a body, in:body never on link, maxSpanDays positive, format date, parent placeholder may live in the body", () => {
  const errs = (mutate) => {
    const d = clone(declaration);
    mutate(d);
    return validateSourceDeclaration(d, ctx);
  };
  // body on a GET resource / GET defaults
  assert.ok(errs((d) => (d.resources[0].method = "GET")).some((e) => /resources\[0\]\.body: only allowed with method "POST"/.test(e)));
  assert.ok(errs((d) => (d.defaults = { body: {} })).some((e) => /\$\.defaults\.body: only allowed with \$\.defaults\.method "POST"/.test(e)));
  assert.ok(errs((d) => (d.defaults.method = "PATCH")).some((e) => /\$\.defaults\.method: must be one of GET, POST/.test(e)));
  // a sensitive recipe field templated into a body
  assert.ok(errs((d) => (d.resources[0].body = { key: "{fields.apiKey}" })).some((e) => /sensitive recipe field and cannot appear in a request body/.test(e)));
  // unknown / misplaced placeholders
  assert.ok(errs((d) => (d.resources[0].body = { x: "{nope}" })).some((e) => /placeholder \\{nope\\} is not one of/.test(e)));
  assert.ok(errs((d) => (d.resources[0].body = { x: "{parent.UserId}" })).some((e) => /only allowed as \\{parent\\.<field>\\} of this resource's parent/.test(e)));
  assert.ok(errs((d) => (d.resources[0].body = { x: "{window.start}" })).some((e) => /only allowed on a resource with incremental\\.range/.test(e)));
  assert.deepEqual(errs((d) => (d.resources[1].body = { UsePaging: true, From: "{window.start}", To: "{window.end}", Today: "{run.today}", Nested: { Ids: [1, "{run.today}"] } })), []);
  // pagination.in
  assert.ok(errs((d) => (d.resources[0].pagination = { style: "link", in: "body" })).some((e) => /pagination\\.in: "body" is not allowed with the link style/.test(e)));
  assert.ok(errs((d) => (d.resources[1].pagination.in = "header")).some((e) => /pagination\.in: must be one of query, body/.test(e)));
  assert.ok(errs((d) => (d.resources[1].method = "GET")).some((e) => /pagination\.in: "body" needs method "POST"/.test(e)));
  assert.ok(errs((d) => (d.resources[1].method = "GET")).some((e) => /incremental\.range\.in: "body" needs method "POST"/.test(e)));
  // incremental.range
  assert.ok(errs((d) => (d.resources[1].incremental.range.maxSpanDays = 0)).some((e) => /maxSpanDays: must be an integer >= 1/.test(e)));
  assert.ok(errs((d) => (d.resources[1].incremental.range.maxSpanDays = "90")).some((e) => /maxSpanDays: must be an integer >= 1/.test(e)));
  assert.ok(errs((d) => (d.resources[1].incremental.range.historyStartDays = -1)).some((e) => /historyStartDays: must be an integer >= 1/.test(e)));
  assert.ok(errs((d) => (d.resources[1].incremental.range.format = "epoch")).some((e) => /range\.format: must be one of iso8601, unix, date/.test(e)));
  assert.ok(errs((d) => (d.resources[1].incremental.param = "since")).some((e) => /incremental: must set exactly one of param, range/.test(e)));
  assert.ok(errs((d) => (d.resources[1].incremental.range.endParam = "StartDate")).some((e) => /endParam: must differ from startParam/.test(e)));
  assert.ok(errs((d) => (d.resources[1].incremental.range.extra = 1)).some((e) => /range\.extra: unknown key/.test(e)));
  // the single-param form still works and accepts format "date"
  assert.deepEqual(errs((d) => (d.resources[1].incremental = { param: "since", field: "PunchDate", format: "date" })), []);
  assert.deepEqual(errs((d) => (d.resources[1].incremental = { param: "since", field: "PunchDate", format: "iso8601" })), []);
  // parent placeholder: body carries it, so the path need not; drop it and the path rule bites
  assert.ok(errs((d) => (d.resources[2].body = { Date: "{run.today}" })).some((e) => /path: must use \\{parent\\.UserId\\} \\(or the body or query must\\)/.test(e)));
  assert.deepEqual(errs((d) => ((d.resources[2].body = {}), (d.resources[2].path = "/timecards/{parent.UserId}"))), []);
  // unchanged core rules
  assert.ok(errs((d) => (d.resources[2].shape = "array")).some((e) => /needs pagination/.test(e)));
  assert.ok(errs((d) => (d.source = "u-attend")).some((e) => /\$\.source: must match/.test(e)));
  assert.ok(errs((d) => (d.auth = { scheme: "header", name: "x-api-key", value: "fields.nope" })).some((e) => /fields\.nope does not exist/.test(e)));
  assert.ok(errs((d) => (d.resources[0].bogus = 1)).some((e) => /bogus: unknown key/.test(e)));
});

test("validator extension keeps the existing GET vocabulary byte-for-byte: the core declaredrest fixture still validates when present", () => {
  const fixture = path.join(ROOT, "..", "marvin", "apps", "_fixtures", "declaredrest");
  if (!fs.existsSync(fixture)) return; // only in the workspace checkout
  const d = JSON.parse(fs.readFileSync(path.join(fixture, "sources/declaredrest/marvinos-source.json"), "utf8"));
  const r = JSON.parse(fs.readFileSync(path.join(fixture, "connections/declaredrest/marvinos-connection.json"), "utf8"));
  assert.deepEqual(validateSourceDeclaration(d, { appSlug: "declaredrest", recipe: r, builtinSources: [] }), []);
});

// ---------------------------------------------------------------------------
// CLI — arg parsing
// ---------------------------------------------------------------------------

test("parseArgs: booleans, values, --k=v, repeatable --user, comma lists, -- passthrough", () => {
  const { positional, flags } = ua.parseArgs(["punches", "--from", "2026-01-01", "--to=2026-01-31", "--user", "1", "--user", "2,3", "--json", "--page-size", "50", "--", "--literal"]);
  assert.deepEqual(positional, ["punches", "--literal"]);
  assert.equal(flags.from, "2026-01-01");
  assert.equal(flags.to, "2026-01-31");
  assert.deepEqual(flags.user, ["1", "2,3"]);
  assert.equal(flags.json, true);
  assert.equal(flags["page-size"], "50");
  assert.deepEqual(ua.parseUserIds(flags.user), [1, 2, 3]);
  assert.deepEqual(ua.parseUserIds(undefined), []);
  assert.throws(() => ua.parseUserIds(["abc"]), /positive integer/);
  const u = ua.parseArgs(["users", "--inactive", "--name", "smith"]);
  assert.equal(u.flags.inactive, true);
  assert.equal(u.flags.name, "smith");
});

test("request bodies: users filters, punch page, timecard", () => {
  assert.deepEqual(ua.buildUsersBody({}), {});
  assert.deepEqual(ua.buildUsersBody({ id: "12345", name: "ada", payroll: "1042" }), { UserId: 12345, Name: "ada", PayrollNumber: "1042" });
  assert.throws(() => ua.buildUsersBody({ id: "x" }), /--id must be a positive integer/);
  assert.deepEqual(ua.buildPunchBody({ StartDate: "2026-01-01", EndDate: "2026-01-31" }), { StartDate: "2026-01-01", EndDate: "2026-01-31", UsePaging: true, PageSize: 100, PageNumber: 0 });
  assert.deepEqual(ua.buildPunchBody({ StartDate: "2026-01-01", EndDate: "2026-01-31" }, { userIds: [5], pageSize: 10, pageNumber: 3 }).UserIds, [5]);
  assert.deepEqual(ua.buildTimecardBody("12345"), { UserId: 12345 });
  assert.deepEqual(ua.buildTimecardBody("12345", "2026-01-15"), { UserId: 12345, Date: "2026-01-15" });
  assert.throws(() => ua.buildTimecardBody("abc"), /positive integer/);
  assert.throws(() => ua.buildTimecardBody("1", "01/15/2026"), /yyyy-mm-dd/);
  assert.throws(() => ua.buildTimecardBody("1", "2026-02-30"), /not a real calendar date/);
});

// ---------------------------------------------------------------------------
// CLI — date-range chunking (the 3-month rule)
// ---------------------------------------------------------------------------

test("chunkDateRange: 2024-01-01..2024-07-15 → 3 contiguous windows, each ≤ 90 days and < 3 calendar months", () => {
  const w = ua.chunkDateRange("2024-01-01", "2024-07-15");
  assert.equal(w.length, 3);
  assert.equal(w[0].StartDate, "2024-01-01");
  assert.equal(w[w.length - 1].EndDate, "2024-07-15");
  for (let i = 0; i < w.length; i++) {
    const s = ua.parseDate(w[i].StartDate);
    const e = ua.parseDate(w[i].EndDate);
    assert.ok(e >= s, "window end after start");
    assert.ok(ua.daysBetween(s, e) + 1 <= 90, `window ${i} spans ≤ 90 days`);
    assert.ok(e < ua.addMonths(s, 3), `window ${i} ends before start + 3 months`);
    if (i > 0) assert.equal(ua.daysBetween(ua.parseDate(w[i - 1].EndDate), s), 1, "contiguous, no gap, no overlap");
  }
});

test("chunkDateRange: single window when it fits; Feb start respects the calendar-month cap; one-day ranges; rejects reversed / malformed", () => {
  assert.deepEqual(ua.chunkDateRange("2026-01-01", "2026-01-31"), [{ StartDate: "2026-01-01", EndDate: "2026-01-31" }]);
  assert.deepEqual(ua.chunkDateRange("2026-03-05", "2026-03-05"), [{ StartDate: "2026-03-05", EndDate: "2026-03-05" }]);
  const feb = ua.chunkDateRange("2025-02-01", "2025-05-31");
  assert.equal(feb[0].EndDate, "2025-04-30"); // 89 days, 3 months - 1 day
  assert.equal(feb[1].StartDate, "2025-05-01");
  const year = ua.chunkDateRange("2025-01-01", "2025-12-31");
  assert.ok(year.length >= 4 && year.length <= 5, `a year is 4-5 windows (${year.length})`);
  assert.equal(year[0].StartDate, "2025-01-01");
  assert.equal(year[year.length - 1].EndDate, "2025-12-31");
  assert.throws(() => ua.chunkDateRange("2026-02-01", "2026-01-01"), /must not be before/);
  assert.throws(() => ua.chunkDateRange("Jan 1", "2026-01-01"), /yyyy-mm-dd/);
});

// ---------------------------------------------------------------------------
// CLI — durations, aggregation, table formatting
// ---------------------------------------------------------------------------

test("HH:mm parsing / formatting and per-user aggregation", () => {
  assert.equal(ua.parseHHmm("4:15"), 255);
  assert.equal(ua.parseHHmm("123:45"), 7425);
  assert.equal(ua.parseHHmm("0:00"), 0);
  assert.equal(ua.parseHHmm("-1:30"), -90);
  assert.equal(ua.parseHHmm("abc"), null);
  assert.equal(ua.parseHHmm(undefined), null);
  assert.equal(ua.fmtHHmm(255), "4:15");
  assert.equal(ua.fmtHHmm(7425), "123:45");
  assert.equal(ua.fmtHoursDecimal(255), "4.25");
  const punches = [
    { Id: 1, UserId: 7, FirstName: "Ada", LastName: "L", PayrollNumber: "7", PunchDate: "2026-01-05", Tot: "8:00" },
    { Id: 2, UserId: 7, FirstName: "Ada", LastName: "L", PayrollNumber: "7", PunchDate: "2026-01-06", Tot: "4:30" },
    { Id: 3, UserId: 2, FirstName: "Bob", LastName: "G", PunchDate: "2026-01-05", Tot: "7:45" },
    { Id: 4, UserId: 2, FirstName: "Bob", LastName: "G", PunchDate: "2026-01-05", Tot: null },
  ];
  assert.deepEqual(ua.totalMinutes(punches), { minutes: 1215, unparsed: 1 });
  const rows = ua.aggregateHours(punches);
  assert.deepEqual(rows.map((r) => [r.UserId, r.Name, r.Days, r.Punches, r.Hours, r.HHmm, r.Unparsed]), [
    [2, "Bob G", 1, 2, "7.75", "7:45", 1],
    [7, "Ada L", 2, 2, "12.50", "12:30", 0],
  ]);
});

test("formatTable: padded columns, divider, objects stringified, nulls blank, no trailing spaces", () => {
  const out = ua.formatTable(["Id", "Name", "Tot"], [[1, "Ada Lovelace", "8:00"], [22, null, { a: 1 }]]);
  const lines = out.split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[0], "Id  Name          Tot");
  assert.equal(lines[1], "--  ------------  -------"); // Tot column is as wide as {"a":1}
  assert.equal(lines[2], "1   Ada Lovelace  8:00");
  assert.equal(lines[3], '22                {"a":1}');
  for (const l of lines) assert.doesNotMatch(l, /\s$/);
});

test("summaries: user, punch, timecard", () => {
  assert.deepEqual(ua.summariseUser({ UserId: 1, FirstName: "Ada", LastName: "L", Role: "Employee", DepartmentId: 3, IsActive: true, Email: "a@x", PayrollNumber: "7" }), { UserId: 1, Name: "Ada L", Role: "Employee", DepartmentId: 3, Active: "yes", Email: "a@x", PayrollNumber: "7", Phone: "", EmployeeRef: "" });
  const p = ua.summarisePunch({ Id: 9, UserId: 1, FirstName: "Ada", LastName: "L", PunchDate: "2026-01-05", DayAbbrev: "Mon", DepartmentCode: "OPS", PaycodeId: 1, InDate: "2026-01-05", InTime: "08:00 AM", OutDate: "2026-01-06", OutTime: "01:00 AM", Tot: "17:00", InPunchMethod: "Time Clock", OutPunchMethod: "Website" });
  assert.deepEqual(p, { Id: 9, UserId: 1, Name: "Ada L", Date: "2026-01-05", Day: "Mon", Dept: "OPS", Paycode: "Regular", In: "08:00 AM", Out: "2026-01-06 01:00 AM", Tot: "17:00", InBy: "Time Clock", OutBy: "Website" });
  const tc = ua.summariseTimecard({
    FirstName: "Ada", LastName: "L", PayrollNumber: "7", ApprovalVerbiage: "Approved by Supervisor", IsLock: 1, StartDate: "2026-01-01", EndDate: "2026-01-14",
    HomeDepartment: { DepartmentId: 3, DepartmentName: "Ops" },
    Timecard: { WeekCount: 2, Week1: "40:00", Week2: "38:30", RegularTime: "78:30", Overtime1Time: "0:00", SumOfTotalHours: "78:30", Accruals: [{ Code: "VAC", Accrued: "80:00", Used: "20:00", Available: "60:00" }], Workdays: [{ Day1: "Mon", Day2: "01/05/26", Day3: "2026-01-05", RegularTime: "8:00", PunchPairs: [{ PunchId: "p1", Paycode: "1", DepartmentName: "Ops", InDate: "2026-01-05", InTime: "08:00 AM", OutDate: "2026-01-05", OutTime: "04:00 PM", TotalHours: "8:00", IsLast: 1 }] }] },
  });
  assert.equal(tc.Name, "Ada L");
  assert.equal(tc.Approval, "Approved by Supervisor");
  assert.equal(tc.Locked, true);
  assert.equal(tc.HomeDepartment, "Ops");
  assert.deepEqual(tc.Totals, { REG: "78:30", OT1: "0:00", OT2: undefined, VAC: undefined, SIC: undefined, HOL: undefined, OTH: undefined, Total: "78:30" });
  assert.deepEqual(tc.Weeks, ["40:00", "38:30"]);
  assert.deepEqual(tc.Accruals, [{ Code: "VAC", Accrued: "80:00", Used: "20:00", Available: "60:00" }]);
  assert.equal(tc.Workdays[0].Punches[0].Paycode, "Regular");
  assert.equal(tc.Workdays[0].Punches[0].In, "2026-01-05 08:00 AM");
});

// ---------------------------------------------------------------------------
// CLI — error mapping
// ---------------------------------------------------------------------------

test("classifyHttpError: 401/403/407 → auth exit 4, 429 → exit 6, 400/404/500 → exit 1, message from the API Gateway body", () => {
  assert.deepEqual(ua.classifyHttpError(401, { message: "Unauthorized" }), { exit: 4, kind: "auth", message: "Unauthorized" });
  assert.equal(ua.classifyHttpError(403, { message: "Missing Authentication Token" }).exit, 4);
  assert.equal(ua.classifyHttpError(407, { errorCode: "missing_secret" }).kind, "auth");
  const noConn = ua.classifyHttpError(403, { errorCode: "PROVIDER_WRITE_CONNECTION_REQUIRED", message: "No provider update was sent." });
  assert.deepEqual([noConn.exit, noConn.kind, noConn.noConnection], [4, "auth", true]);
  assert.match(noConn.message, /no uAttend connection/);
  assert.deepEqual(ua.classifyHttpError(429, {}), { exit: 6, kind: "rateLimit", message: "Too Many Requests" });
  assert.equal(ua.classifyHttpError(404, { message: "Not Found" }).kind, "notFound");
  assert.equal(ua.classifyHttpError(400, {}).exit, 1);
  assert.equal(ua.classifyHttpError(500, { message: "boom" }).kind, "server");
  assert.equal(ua.classifyHttpError(502, { raw: "<html>" }).message, "HTTP 502");
});

test("responseFailure: Response.Success=false surfaces Messages/Keys; true or absent is fine", () => {
  assert.equal(ua.responseFailure({ Users: [] }), null);
  assert.equal(ua.responseFailure({ Response: { Success: true }, PunchReportLineItems: [] }), null);
  assert.equal(ua.responseFailure({ Response: { Success: false, Messages: { EndDate: ["EndDate cannot be more than 3 months after StartDate"] } } }), "EndDate: EndDate cannot be more than 3 months after StartDate");
  assert.equal(ua.responseFailure({ Response: { Success: false } }), "Response.Success is false");
});

// ---------------------------------------------------------------------------
// CLI — HTTP (stubbed fetch): sentinel header, pagination loop, 429 backoff, auth exit
// ---------------------------------------------------------------------------

function stubResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function captureExit(fn) {
  const realExit = process.exit;
  const realErr = process.stderr.write;
  let stderr = "";
  process.stderr.write = (s) => ((stderr += s), true);
  let code;
  process.exit = (c) => {
    code = c;
    throw new Error(`__exit:${c}`);
  };
  return fn()
    .then(() => ({ code: undefined, stderr }))
    .catch((e) => {
      if (!/^__exit:/.test(e.message)) throw e;
      return { code, stderr };
    })
    .finally(() => {
      process.exit = realExit;
      process.stderr.write = realErr;
    });
}

test("call: POST with x-api-key: proxy-internal + JSON body, never a real key; returns parsed JSON", async () => {
  const seen = [];
  ua.setFetch(async (url, init) => {
    seen.push({ url, init });
    return stubResponse(200, { Users: [{ UserId: 1 }] });
  });
  const data = await ua.call("/user", {});
  assert.deepEqual(data, { Users: [{ UserId: 1 }] });
  assert.equal(seen[0].url, "https://api.workwelltech.com/user");
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.headers["x-api-key"], "proxy-internal");
  assert.equal(seen[0].init.headers["Content-Type"], "application/json");
  assert.equal(seen[0].init.body, "{}");
  assert.doesNotMatch(JSON.stringify(seen), /Authorization/);
});

test("fetchAllPunches: 0-indexed pages per window, stops on a short page, then on an empty page; windows walked in order", async () => {
  const requests = [];
  const pagesByWindow = {
    "2024-01-01": [Array.from({ length: 2 }, (_, i) => ({ Id: 100 + i, Tot: "1:00" })), Array.from({ length: 2 }, (_, i) => ({ Id: 200 + i, Tot: "1:00" })), []], // full, full, empty
    "2024-03-31": [[{ Id: 300, Tot: "2:00" }]], // short page → stop
    "2024-06-29": [[]], // empty first page
  };
  ua.setFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const pages = pagesByWindow[body.StartDate];
    const items = pages[body.PageNumber] || [];
    return stubResponse(200, { Response: { Success: true }, PageNumber: body.PageNumber, PunchReportLineItems: items });
  });
  const windows = ua.chunkDateRange("2024-01-01", "2024-07-15");
  const result = await ua.fetchAllPunches(windows, { pageSize: 2 });
  assert.equal(result.pages, 5);
  assert.deepEqual(result.punches.map((p) => p.Id), [100, 101, 200, 201, 300]);
  assert.deepEqual(requests.map((r) => [r.StartDate, r.EndDate, r.PageNumber, r.PageSize, r.UsePaging]), [
    ["2024-01-01", "2024-03-30", 0, 2, true],
    ["2024-01-01", "2024-03-30", 1, 2, true],
    ["2024-01-01", "2024-03-30", 2, 2, true],
    ["2024-03-31", "2024-06-28", 0, 2, true],
    ["2024-06-29", "2024-07-15", 0, 2, true],
  ]);
  assert.ok(requests.every((r) => r.UserIds === undefined), "no UserIds filter when none given");
});

test("call: 429 is retried with backoff up to 5 times, then exits 6; 401 exits 4 with a remedy; 200 with Response.Success=false exits 1", async () => {
  const sleeps = [];
  ua.setSleep(async (ms) => sleeps.push(ms));
  let n = 0;
  ua.setFetch(async () => (n++ < 2 ? stubResponse(429, { message: "Too Many Requests" }) : stubResponse(200, { Users: [] })));
  const ok = await captureExit(() => ua.call("/user", {}));
  assert.equal(ok.code, undefined);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(n, 3);

  sleeps.length = 0;
  ua.setFetch(async () => stubResponse(429, { message: "Too Many Requests" }));
  const limited = await captureExit(() => ua.call("/user", {}));
  assert.equal(limited.code, 6);
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000, 16000]);
  assert.match(limited.stderr, /still rate limited after 5 retries/);

  ua.setFetch(async () => stubResponse(401, { message: "Unauthorized" }, { "x-marvinos-proxy-hint": "connect uattend" }));
  const auth = await captureExit(() => ua.call("/user", {}));
  assert.equal(auth.code, 4);
  assert.match(auth.stderr, /"proxyHint": "connect uattend"/);
  assert.match(auth.stderr, /reconnect on the uAttend App page/);
  assert.doesNotMatch(auth.stderr, /proxy-internal/);

  ua.setFetch(async () => stubResponse(403, { message: "Forbidden" }));
  const forbidden = await captureExit(() => ua.call("/user", {}));
  assert.equal(forbidden.code, 4);
  assert.match(forbidden.stderr, /IP-restricted/);

  ua.setFetch(async () => stubResponse(403, { errorCode: "PROVIDER_WRITE_CONNECTION_REQUIRED", message: "No provider update was sent." }));
  const noConn = await captureExit(() => ua.call("/user", {}));
  assert.equal(noConn.code, 4);
  assert.match(noConn.stderr, /no uAttend connection/);
  assert.match(noConn.stderr, /connect uAttend on the uAttend App page/);

  ua.setFetch(async () => stubResponse(200, { Response: { Success: false, Messages: { EndDate: ["bad range"] } }, PunchReportLineItems: [] }));
  const failed = await captureExit(() => ua.call("/reports/punch", {}));
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /EndDate: bad range/);

  ua.setFetch(async () => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  const net = await captureExit(() => ua.call("/user", {}));
  assert.equal(net.code, 3);
  ua.setSleep((ms) => new Promise((r) => setTimeout(r, ms)));
});

// ---------------------------------------------------------------------------
// CLI — process-level behaviour
// ---------------------------------------------------------------------------

test("CLI: --help exits 0 and lists every command; no command exits 2; unknown command exits 2; usage errors exit 2 before any request", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  for (const c of ["users", "user <userId>", "punches", "timecard <userId>", "hours", "whoami | ping"]) assert.match(help.stdout, new RegExp(c.replace(/[<>|]/g, "\\$&")), c);
  assert.equal(run([]).status, 2);
  const unknown = run(["frobnicate"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command/);
  assert.equal(run(["punches"]).status, 2);
  assert.equal(run(["punches", "--from", "2026-02-01", "--to", "2026-01-01"]).status, 2);
  assert.equal(run(["punches", "--from", "2026-01-01", "--to", "2026-01-02", "--page-size", "0"]).status, 2);
  assert.equal(run(["timecard"]).status, 2);
  assert.equal(run(["timecard", "abc"]).status, 2);
  assert.equal(run(["user", "abc"]).status, 2);
  assert.deepEqual(Object.keys(ua.COMMANDS), ["users", "user", "punches", "hours", "timecard", "whoami", "ping"]);
});

test("SKILL.md documents the auth model, every command, the 3-month rule and WorkWell support", () => {
  const md = fs.readFileSync(path.join(ROOT, "skills/uattend/SKILL.md"), "utf8");
  for (const needle of ["proxy-internal", "x-api-key", "WorkWell Technologies support", "3-month", "uattend.js ping", "uattend.js users", "uattend.js user 12345", "uattend.js punches", "uattend.js timecard", "uattend.js hours", "whoami", "--inactive", "--page-size", "407", "429"]) {
    assert.ok(md.includes(needle), `SKILL.md mentions ${needle}`);
  }
});

test("README covers the data model, key request, sync behaviour and the core PR dependency", () => {
  const md = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  for (const needle of ["feat/declared-source-post-body-windows", "re-vendor", "WorkWell", "| `users`", "| `punches`", "| `timecards`", "maxSpanDays", "lookback", "reconcile", "npm run validate", "npm test"]) {
    assert.ok(md.includes(needle), `README mentions ${needle}`);
  }
});
