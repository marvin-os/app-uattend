---
name: uattend
description: "uAttend (WorkWell Technologies time & attendance) via the WorkWell API — list employees, pull raw punch records for any date range, read a user's pay-period timecard (hours by pay code, overtime, vacation/sick/holiday, approval and lock state, accrual balances, daily punch pairs) and total up hours worked per person. Use when the user asks who clocked in/out and when, how many hours someone worked, overtime in a period, a timecard's approval status, PTO balances, or wants punch/attendance data for payroll. Read-only — the uAttend API has no writes. Auth is injected by the proxy — no key handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "⏱️",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> uAttend connection: the vaulted `uattend-api-key`. `uattend.js` sends
> `x-api-key: proxy-internal` — a non-secret sentinel — and the proxy swaps
> in the real key on outbound HTTPS to `api.workwelltech.com`. The key never
> reaches the sandbox, by design.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste their API key into chat, and never put a key
>   in a header, env var or file yourself — just run the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing
>   connection. The key is **not self-service**: a uAttend account admin
>   requests it from **WorkWell Technologies support**
>   (https://uattend.zendesk.com/hc/en-us), telling them the integrating
>   system (MarvinOS), the intended use (read-only reporting) and the call
>   frequency (low). It is account-scoped, active immediately and grants
>   access to every user, punch and timecard. The user pastes it on the
>   **uAttend App page** in MarvinOS (Connect). `uattend.js` prints the
>   `X-MarvinOS-Proxy-Hint` header as `proxyHint`.
> - `401` = the key is wrong or was rotated → reconnect. `403` = WorkWell
>   has **IP-restricted** the key (support needs the MarvinOS egress IPs), the
>   key lacks permission, or the path is wrong (`Missing Authentication
>   Token`). Both exit 4. `429` = rate limited: the CLI already retries with
>   exponential backoff (1 s → 16 s, 5 tries) and exits 6 if it is still
>   throttled — wait a minute, do not loop.
> - To find out whether it works: **just run `ping`.**

# uattend

Read a uAttend account from the sandbox. The CLI is dependency-free and runs
with `node` from this skill's directory (the `dir:` that `marvin-caps skills`
prints for `uattend`):

```bash
node uattend.js <command> [args] [--flags]
node uattend.js --help
```

## When to use

✅ "Who is on the clock / who clocked in today?", "how many hours did Ada
work last week?", "show me Ada's punches for March", "who has overtime this
pay period?", "is Bob's timecard approved?", "how much vacation does Ada
have left?", "total hours per employee for January for payroll", "list the
employees in uAttend", "what's Ada's payroll number?".

❌ Anything that changes uAttend (adding punches, editing timecards,
approving, creating users, schedules) — the API is read-only and so is this
skill; the user does that in the uAttend web app (trackmytime.com). Payroll
*processing*, PTO requests, device/time-clock administration — not exposed.

## The auth model

One **API key per uAttend account**, issued by WorkWell Technologies
support to an account administrator and vaulted once in MarvinOS as
`uattend-api-key` (connection field `apiKey`, shared with the organization
by default). Every call is a `POST` to `https://api.workwelltech.com` with
the key in the `x-api-key` header — the proxy adds it; the sandbox only
ever sends the `proxy-internal` sentinel. There are no scopes: the key
reads the whole account.

## Workflow

1. **Confirm the connection.** `node uattend.js ping` → `ok — uAttend
   connection works: N user(s) in the account (M active)`. 407/401/403 → see
   the preamble.
2. **Find the person.** `users --name "ada"` (partial match) or `users
   --payroll 1042`; `user <id>` for one record. Inactive users are hidden
   unless `--inactive`. User ids are the integers every other command takes.
3. **Punches.** `punches --from 2026-01-01 --to 2026-01-31 [--user <id>]`
   — one row per in/out pair: date, department, pay code, in/out time,
   total (`HH:mm`), how the punch was made (Time Clock / Smartphone App /
   Website / Manual Edit). The summary line has the count and total hours.
4. **Hours per person.** `hours --from … --to … [--user …]` aggregates
   the same punches per user: days with punches, punch count, hours
   (decimal and `HH:mm`).
5. **Timecard.** `timecard <userId> [--date yyyy-mm-dd]` — the pay period
   containing `--date` (default: the current one): totals by pay code
   (REG / OT1 / OT2 / VAC / SIC / HOL / OTH), weekly totals, approval
   verbiage, locked flag, accrual balances (VAC / SIC … accrued / used /
   available) and every workday's punch pairs. For a specific pay period you
   do not know the dates of, pick any date inside it.
6. **Times.** uAttend reports local times of the account/time clock as
   strings (`InTime` "08:02 AM"); dates are `yyyy-mm-dd`. Durations are
   `HH:mm` strings (hours can exceed 24: `"123:45"`). Do not assume a
   timezone; quote the values as given.

## The 3-month rule

`POST /reports/punch` refuses an `EndDate` more than **3 months** after
`StartDate`. `punches` and `hours` accept any range and **split it into
sequential windows** (each ≤ 90 days and < 3 calendar months, contiguous,
no overlap), then page through every window (`PageSize` 100 by default,
`PageNumber` 0-indexed, stopping on a short/empty page). A year of punches
for one user is 4–5 windows; keep `--user` on wide ranges when you can, the
account-wide report is large. The split is announced on stderr.

## Commands

```bash
# Connection
node uattend.js ping                                    # POST /user {} → user count
node uattend.js whoami                                  # same

# People
node uattend.js users                                   # active users (table)
node uattend.js users --inactive                        # include inactive users
node uattend.js users --name "smith"                    # partial/full name match
node uattend.js users --payroll 1042                    # exact payroll number
node uattend.js users --id 12345 --json                 # one user, raw JSON
node uattend.js user 12345                              # one user (field/value table)

# Punches — one row per in/out pair; ranges > 3 months are auto-split
node uattend.js punches --from 2026-01-01 --to 2026-01-31
node uattend.js punches --from 2026-01-01 --to 2026-01-31 --user 12345 --user 67890
node uattend.js punches --from 2025-01-01 --to 2025-12-31 --user 12345 --page-size 500 --json

# Hours worked per user over a range (aggregated from punches)
node uattend.js hours --from 2026-01-01 --to 2026-01-31
node uattend.js hours --from 2026-01-05 --to 2026-01-18 --user 12345,67890 --json

# Timecard — pay period containing --date (default: current pay period)
node uattend.js timecard 12345
node uattend.js timecard 12345 --date 2026-01-15
node uattend.js timecard 12345 --date 2026-01-15 --json   # full response incl. ExtendedPunchData, Jobs, Departments
```

Flags: `--json` prints the raw API response (for `punches` / `hours`: all
windows merged, plus `Windows`, `Pages`, `Count`, `TotalHours`) instead of
the table; `--compact` single-line JSON; `--user` is repeatable or
comma-separated; `--page-size` 1–1000 (default 100).

Exit codes: `0` ok · `1` API error (400/404/5xx, or a 200 whose
`Response.Success` is `false` — the `Messages` are printed) · `2` usage ·
`3` network · `4` auth (401/403/407 → Connect on the App page, or the key is
wrong / IP-restricted) · `6` rate limited (429 after 5 retries).

## Notes

- Everything is a `POST` on the wire (the JSON body is the query), but all
  three endpoints are read-only — nothing here needs confirmation.
- `PaycodeId` on punches: 1 Regular, 2 Vacation, 3 Sick, 4 Holiday, 5
  Other; `Paycode` on timecard punch pairs additionally 6 Break, 7 Lunch.
- `Tot` / `TotalHours` are `HH:mm` strings; the CLI sums them for the
  summary lines and flags rows it could not parse.
- The punch report's `Total` field is only filled when paging is off; the
  CLI always pages, so counts come from the rows actually read.
- This same connection also feeds the warehouse sync (`users`, `punches`
  with a rolling date window, and `timecards` — the current pay period per
  user). Historical / bulk questions are often better answered from the
  warehouse; live questions ("who is clocked in right now") with `punches
  --from <today> --to <today>`.
- Output is a compact table by default; use `--json` when a field you need
  is not in the table (e.g. `InPunchLocation`, `EmployeeReferenceNote`,
  `ExtendedPunchData`).
