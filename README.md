# uAttend App for MarvinOS

Connect a [uAttend](https://uattend.com) (WorkWell Technologies) time &
attendance account to MarvinOS: the `uattend` skill — a dependency-free
Node CLI (`skills/uattend/uattend.js`) over the WorkWell API
(`https://api.workwelltech.com`) — plus a **declared data source** that syncs
users, punches and timecards into the warehouse with no code in the core
repo.

Built so Greg can test warehouse data syncs against a real account; generic
so any organization with a uAttend account can install it.

## What it covers

- **Skill (live API, agent-driven, read-only):** list / search users, one
  user, raw punch records for any date range (one row per in/out pair, with
  pay code, department, in/out time and method, total), hours worked per
  user over a range, and a user's pay-period timecard (totals by pay code
  REG / OT1 / OT2 / VAC / SIC / HOL / OTH, weekly totals, approval verbiage,
  lock flag, accrual balances, daily punch pairs). `--json` for the raw
  response, a compact table otherwise. **The uAttend API has no writes**, so
  neither does the skill.
- **Warehouse sync (declared source):** see
  [What syncs to the warehouse](#what-syncs-to-the-warehouse).

Auth is one **account-scoped API key** issued by WorkWell Technologies
support, sent as `x-api-key: <key>`, saved as a single connection field
`apiKey` shared org-wide by default (one key per uAttend account). On the
wire `mbx-proxy` injects the real header; the CLI sends
`x-api-key: proxy-internal` and never handles a credential.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin):

```
app-manifest.json                 # app metadata (slug uattend), one API_KEY auth method, dataSources[engine: declared]
skills/uattend/
├── SKILL.md                      # agent instructions (YAML frontmatter)
├── marvinos-manifest.json        # setup.secrets + routes[] (x-api-key {{secret}}) + requiredConnections
└── uattend.js                    # the CLI
connections/uattend/
└── marvinos-connection.json      # connection recipe (api_key method: apiKey, POST /user {} test probe, guidance)
sources/uattend/
└── marvinos-source.json          # the declared data source (3 POST resources, body paging, date windows)
```

Everything else (`scripts/`, `tests/`, `package.json`, this README,
`LICENSE`) is repo tooling and is not part of the app bundle.
`scripts/vendor/source-declaration-schema.js` is a copy of Apollo's
declaration validator (pinned to a core commit in its header) **plus a
minimal, marked extension** for the keys the core engine PR adds — see
[Dependency on the core engine PR](#dependency-on-the-core-engine-pr).

**Naming:** the app slug, the recipe `providerKey`, the declared `source`
and the skill name are all **`uattend`** (the declared-source identity must
match `[a-z][a-z0-9_]*` — no hyphen). `scripts/validate.js` enforces it.

## The uAttend API (what the bundle is built on)

Confirmed from WorkWell's published OpenAPI (the three specs live next to
the build brief in the workspace; summarised in
`skills/uattend/marvinos-manifest.json`):

- Base URL `https://api.workwelltech.com`; header `x-api-key: <key>`.
- Exactly **three endpoints, all `POST` with a JSON body, all read-only**:

  | Endpoint              | Body                                                                                    | Returns |
  |-----------------------|-----------------------------------------------------------------------------------------|---------|
  | `POST /user`          | `{}` = all users; optional `UserId` (int), `Name` (partial), `PayrollNumber`            | `{Users: [{UserId, FirstName, LastName, Role, DepartmentId, IsActive, Email, PayrollNumber, PhoneNumber, EmployeeReferenceID, EmployeeReferenceNote}]}` |
  | `POST /reports/punch` | `{StartDate, EndDate (yyyy-mm-dd, ≤ 3 months apart), UserIds?, UsePaging, PageSize?, PageNumber? (0-indexed)}` | `{Response{Success, Keys, Messages}, UsePaging, PageSize, PageNumber, Total, UserIds, PunchReportLineItems: [{Id, UserId, DepartmentId, PaycodeId, PunchDay, PunchDate, DayAbbrev, DepartmentCode, DepartmentName, FirstName, LastName, PayrollNumber, InDate, InTime, OutDate, OutTime, Tot, In/OutPunchLocation, In/OutPunchMethod}]}` |
  | `POST /timecards`     | `{UserId, Date?}` → the pay period containing `Date` (default: current)                | one timecard object: `PayrollNumber, ApprovalVerbiage, IsLock, FirstName, LastName, StartDate, EndDate, CurrentPayPeriod*, Timecard{WeekCount, Week1..6, *Time totals, *GrossPay, Workdays[{… PunchPairs[]}], Tips[], Accruals[]}, ExtendedPunchData[], Jobs[], Departments[], ExpenseCodes[], HomeDepartment` |

- Errors are AWS API Gateway style — HTTP 400 / 401 / 403 / 404 / 429 / 500
  with `{"message": "..."}`. 401 = key missing/wrong/revoked; 403 = IP
  restriction on the key, missing permission, or wrong URL (`Missing
  Authentication Token`); 429 = back off.
- Durations are `"HH:mm"` strings; dates `yyyy-mm-dd`; punch times 12-hour
  strings in the account's local time.

## Getting the API key from WorkWell

The key is **not self-service** — there is no API page in the uAttend web
app. A uAttend **account administrator**:

1. Opens a support request with WorkWell Technologies
   (https://uattend.zendesk.com/hc/en-us → *Submit a request*, or the
   account representative) asking for an API key for the account.
2. Tells them: the integrating system is **MarvinOS**; the intended use is
   **read-only reporting / warehouse sync** of users, punches and timecards;
   the call frequency is **low** (a handful of requests per sync run, a few
   runs per day, plus occasional on-demand queries).
3. If WorkWell offers or requires **IP restriction**, passes on the MarvinOS
   egress IP addresses (ask your MarvinOS administrator) — otherwise every
   call answers 403.
4. Receives the key — it is active immediately and grants access to **all**
   data in the account. Treat it like an admin password; ask support to
   rotate it if exposed.

## Connecting

1. uAttend App page in MarvinOS → **Connect** → paste the API key → Save →
   **Test**. The test is `POST https://api.workwelltech.com/user` with body
   `{}` and the key injected, expecting HTTP 200 (`{"Users": [...]}`).
2. Test-failure meanings: `401` ⇒ key wrong or rotated; `403` ⇒ IP
   restriction (give WorkWell the egress IPs) or wrong path; `429` ⇒ wait
   and retry; TLS/timeout ⇒ api.workwelltech.com unreachable from the
   worker (not expected — it is a public API).

The recipe's `test` block uses `method: POST` + `body: {}`, which the core
connection-recipe schema supports (`connection-recipe-schema.js` `$defs.test`:
`method` ∈ GET/POST/HEAD, `body` sent as JSON on POST).

## Skill usage

```bash
node skills/uattend/uattend.js ping                                        # POST /user {} → user count
node skills/uattend/uattend.js users [--name smith] [--payroll 1042] [--id 12345] [--inactive]
node skills/uattend/uattend.js user 12345
node skills/uattend/uattend.js punches --from 2026-01-01 --to 2026-01-31 [--user 12345 --user 67890] [--page-size 100]
node skills/uattend/uattend.js hours --from 2026-01-01 --to 2026-01-31 [--user 12345]
node skills/uattend/uattend.js timecard 12345 [--date 2026-01-15]
node skills/uattend/uattend.js --help
```

`--json` prints the raw response(s); otherwise a compact table with a
summary line (count + total hours where computable). `punches` / `hours`
accept any range: it is split into sequential windows (≤ 90 days and < 3
calendar months each, contiguous) and every page of every window is read
(`PageSize` 100 by default, `PageNumber` from 0, stop on a short/empty
page). 429 is retried with exponential backoff (1 → 16 s, 5 tries). Exit
codes: 0 ok · 1 API error · 2 usage · 3 network · 4 auth (401/403/407) ·
6 rate limited. Full agent instructions: `skills/uattend/SKILL.md`.

Inside the sandbox the CLI needs nothing but `node`: `NODE_USE_ENV_PROXY=1`
and `HTTPS_PROXY` are set, so Node's `fetch` goes through `mbx-proxy`, which
replaces the `x-api-key: proxy-internal` sentinel with the vaulted key.

## What syncs to the warehouse

The sync is **declared**, not coded: `sources/uattend/marvinos-source.json`
tells the generic connector what to read. Base URL
`https://api.workwelltech.com`, `x-api-key` header from the connection's
`apiKey`, every resource a `POST` with a JSON body (`defaults.method:
POST`), at most 1 request in flight and 2 per second.

| Resource    | Endpoint              | Body                                                             | Records at              | Key      | Mode | Notes |
|-------------|-----------------------|------------------------------------------------------------------|-------------------------|----------|------|-------|
| `users`     | `POST /user`          | `{}`                                                             | `/Users`                | `UserId` | snapshot (single request) | every user incl. inactive, role, department, payroll number, contact |
| `punches`   | `POST /reports/punch` | `{UsePaging: true, PageNumber, PageSize: 100, StartDate, EndDate}` | `/PunchReportLineItems` | `Id`     | merge (date window) | one row per in/out pair; pay code, department, in/out date+time+method+location, `Tot` |
| `timecards` | `POST /timecards`     | `{UserId: {parent.UserId}, Date: {run.today}}`                   | whole response (`shape: object`) | `UserId` | snapshot, fan-out child of `users` | the **current** pay period per user: totals by pay code, approval, lock, accruals, workdays with punch pairs |

### Sync behaviour

- **Window chunking.** `/reports/punch` refuses `EndDate` more than 3
  months after `StartDate`, so `punches` declares
  `incremental.range {startParam: StartDate, endParam: EndDate, format:
  date, in: body, maxSpanDays: 90, historyStartDays: 730}`: the engine
  splits the run's window into consecutive ≤ 90-day chunks, one full
  0-indexed page walk per chunk, and a *full* read (first run, reconcile,
  declaration change) starts 730 days back.
- **Lookback.** `lookbackMinutes: 10080` (7 days): each incremental run
  re-reads the last week so edited / late punches (`Manual Edit`) are
  picked up; rows are keyed by `Id` so re-reads upsert.
- **Reconcile.** `reconcileDays: 30`: every 30 days the engine re-reads the
  full `historyStartDays` history to catch deletions and old edits.
- **Paging.** `pagination {style: page, in: body, pageParam: PageNumber,
  sizeParam: PageSize, size: 100, firstPage: 0}` — the API has no
  last-page marker when paging, so the walk ends on an empty page.
- **Timecards** fan out from `users` (one request per user per run,
  `Date: {run.today}` → the current pay period) and are replaced each run.
  Historical pay periods are not synced (no list endpoint); use the skill's
  `timecard <id> --date` for a specific past period.
- No `responseStatus` is declared: only `/reports/punch` carries
  `Response.Success`; `/user` and `/timecards` do not, and `responseStatus`
  is declaration-wide. Punch-report body errors (e.g. a bad range) are
  therefore not detected by the engine beyond an empty result — the
  declaration keeps every request inside the API's rules so none should
  occur. Per-resource `responseStatus` is a possible core follow-up.

## Dependency on the core engine PR

The declaration uses keys that the generic declared engine **does not have
yet**: `method`, `body`, `pagination.in`, `incremental.range` (with
`format: date`, `maxSpanDays`, `historyStartDays`), `{parent.<field>}` and
`{run.today}` inside a body. They are being added in **marvin-os/marvin
branch `feat/declared-source-post-body-windows`** (PR *feat(declared): POST
method, JSON body templates, body-placed pagination and date-range
windows*). Until that PR is merged and deployed:

- release ingestion in core will **reject** `sources/uattend/marvinos-source.json`
  (unknown keys) — the skill and the connection still work;
- the key names / semantics may still move; the coordinator reconciles this
  file with the merged PR.

`scripts/vendor/source-declaration-schema.js` is the core validator at the
commit noted in its header **plus a minimal extension** (every added block
is marked `POST-BODY-WINDOWS`) that mirrors the PR's rules so `npm run
validate` passes offline. **Once the PR merges, re-vendor:** copy
`services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js`
over `scripts/vendor/source-declaration-schema.js` verbatim (keep the
header, drop the extension), bump the commit, run `npm run validate && npm
test`, and adjust `marvinos-source.json` to the final key names if they
differ.

## Dev notes

```bash
npm run validate     # node scripts/validate.js — manifests, recipe, skill manifest, cross-file consistency,
                     #   sources/uattend/marvinos-source.json through the vendored validator, uAttend invariants
npm test             # node --test — declaration + extension rules, recipe regexes, x-api-key wiring, date chunking,
                     #   pagination loop, error mapping / 429 backoff, table formatting, CLI usage (stubbed fetch)
node skills/uattend/uattend.js --help
node skills/uattend/uattend.js ping   # needs the sandbox proxy for auth
```

The core repo's own validators also accept the files (checked at build
time against `connection-recipe-schema.js`, `app-manifest-schema.js` and
`data-source-manifest.js` on `development`).

### GitHub-registered app

Like `app-unifi-access`, this repository lives **outside** the core
monorepo and is registered with MarvinOS from GitHub.

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit). Promote by
fast-forwarding: `git checkout staging && git merge --ff-only development`.
No `.github/workflows` — the registry token lacks the `workflows` scope.

## License

MIT — see [LICENSE](LICENSE).
