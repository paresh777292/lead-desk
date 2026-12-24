# Incidents

## Bug 1: Late-night leads missing from the morning summary

### Reported symptom
Leads submitted late at night (between 00:00 and 05:30 IST) were missing from the 9:00 AM IST morning summary email.

### How I investigated
I read `server/lib/digest.js` (`digestWindow` and `runDigest`), checked how `created_at` is stored in `server/migrations/001_init.sql`, and checked how `POST /api/internal/digest` calls `runDigest` in `server/app.js`. I also checked `README.md` under "Production" and verified AWS Lambda's documented default `TZ` setting.

To reproduce the issue on my laptop (whose default timezone offset is `-330` minutes, i.e. IST, which hides the bug), I ran `digestWindow(new Date('2026-12-24T03:30:00Z'))` with `TZ=UTC` and again with `TZ=Asia/Kolkata`. I also checked that setting `process.env.TZ = 'UTC'` inside Node (`v24.18.0` on Windows) changes `new Date('2026-12-23T00:00:00')` from `2026-12-22T18:30:00.000Z` to `2026-12-23T00:00:00.000Z`.

### Evidence (before the fix)
- `server/lib/digest.js:7-9`:
  ```js
  // The server runs in the Mumbai region, so local midnight is IST midnight.
  const start = new Date(`${ymd}T00:00:00`);
  const end = new Date(`${ymd}T23:59:59.999+05:30`);
  ```
- `server/migrations/001_init.sql:19`:
  `created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` (always UTC ISO-8601 with milliseconds and trailing `Z`).
- `server/app.js:108-111`:
  `POST /api/internal/digest` calls `runDigest(db, mailer, clock())`.
- `README.md:74`:
  States the API runs on AWS Lambda in Mumbai (ap-south-1), "so the server clock is in IST."
- Direct check with `now = 2026-12-24T03:30:00Z` (9:00 AM IST on 2026-12-24):
  - `TZ=UTC`: `2026-12-23 2026-12-23T00:00:00.000Z 2026-12-23T18:29:59.999Z`
  - `TZ=Asia/Kolkata`: `2026-12-23 2026-12-22T18:30:00.000Z 2026-12-23T18:29:59.999Z`
- AWS Lambda documentation states that the default `TZ` environment variable is `:UTC`, regardless of region.

### Root cause
`digestWindow` parsed `start` without a timezone offset (`${ymd}T00:00:00`), so JavaScript interpreted it in the server's local timezone. `end` already had an explicit `+05:30` offset. The code comment assumed Lambda in Mumbai uses IST, but Lambda defaults `TZ` to `:UTC`. On UTC, `start` became `00:00:00Z` (which is `05:30:00 IST`), shrinking the window by 5.5 hours so leads created between `00:00:00.000 IST` and `05:29:59.999 IST` fell outside every morning summary.

### Fix
In `server/lib/digest.js:7-8`, I added `+05:30` to `start` and corrected the comment:
```js
// AWS Lambda defaults TZ to :UTC regardless of region, so specify +05:30 explicitly.
const start = new Date(`${ymd}T00:00:00+05:30`);
```

### Regression test
Added `test/digest.test.js` using `process.env.TZ = 'UTC'` at the top of the file and reusing `startTestServer` from `test/helpers.js` with an in-memory database:
1. Inserts a lead at `2026-12-23T00:30:00+05:30` and asserts `POST /api/internal/digest` at `2026-12-24T09:00:00+05:30` includes it in both the response and the `outbox` email.
2. Inserts leads at `2026-12-22T23:59:59.999+05:30` (excluded), `2026-12-23T00:00:00.000+05:30` (included), `2026-12-23T23:59:59.999+05:30` (included), and `2026-12-24T00:00:00.000+05:30` (excluded).
3. Checks `digestWindow` across a non-leap month boundary (`2026-03-01` -> `2026-02-28`), a leap-year month boundary (`2024-03-01` -> `2024-02-29`), and a year boundary (`2027-01-01` -> `2026-12-31`).

### Observed test results
- **Before the fix** (`node --test test/digest.test.js`): 0 passed, 3 failed (all on bug assertions):
  - `00:30 IST` test failed: `AssertionError: 0 !== 1`.
  - Boundary test failed: actual `['end@mail.example']`, expected `['start@mail.example', 'end@mail.example']`.
  - Month/year boundary test failed on `non-leap month boundary`: actual `'2026-02-28T00:00:00.000Z'`, expected `'2026-02-27T18:30:00.000Z'`.
- **After the fix:**
  - `node --test test/digest.test.js`: 3 passed, 0 failed (`duration_ms 2852.9602`).
  - `npm test`: 7 passed, 0 failed (`duration_ms 5596.1031`).
  - Direct `digestWindow(new Date('2026-12-24T03:30:00Z'))` check after fix:
    - `TZ=UTC`: `2026-12-23 2026-12-22T18:30:00.000Z 2026-12-23T18:29:59.999Z`
    - `TZ=Asia/Kolkata`: `2026-12-23 2026-12-22T18:30:00.000Z 2026-12-23T18:29:59.999Z`

### Edge cases and limitations
- Leads that were already missed on earlier days are not resent automatically; this fix only affects future digest runs.
- `README.md:74` still says the Lambda server clock is in IST; I left it unchanged to keep this commit focused on the digest fix.
- `runDigest` compares `created_at` strings lexicographically against `start.toISOString()` and `end.toISOString()`. This works accurately when `created_at` uses fixed-width UTC ISO-8601 with milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`, which the table default produces), but any row inserted manually with a non-UTC offset or missing milliseconds would compare incorrectly.
- India does not observe daylight saving time, so the fixed `+05:30` offset is exact year-round.

## Bug 2: "Leads today" counter drops to zero on the live site

### Reported symptom
On the live site, the "Leads today" card on the dashboard sometimes drops to zero (even after leads have come in), while locally on a single laptop process it seems to work.

### How I investigated
I inspected `leadsToday`, `counterDay`, `POST /api/leads`, and `GET /api/stats` in `server/app.js`, the dashboard polling code in `web/src/Dashboard.jsx`, and the deployment notes in `README.md` under "Production". I also checked `server/lib/digest.js` to see how IST day boundaries were already calculated after Bug 1.

To reproduce the multi-instance behaviour without touching `data/lead-desk.db`, I created two `createApp` instances sharing the same in-memory SQLite database, sent one `POST /api/leads` to the first instance, and called `GET /api/stats` on both.

### Evidence (before the fix)
- `server/app.js:12-14`:
  ```js
  // Counter for the dashboard. Reset when the day changes.
  let leadsToday = 0;
  let counterDay = clock().toDateString();
  ```
- `server/app.js:53-57`:
  ```js
  if (clock().toDateString() !== counterDay) {
    counterDay = clock().toDateString();
    leadsToday = 0;
  }
  leadsToday += 1;
  ```
- `server/app.js:62-64`:
  `GET /api/stats` returned `{ leadsToday }` directly from that in-memory variable without querying the database or checking whether the day had changed.
- `web/src/Dashboard.jsx:9-14`:
  Polls `/api/stats` every 10 seconds, so a browser can hit different Lambda copies over time.
- `README.md:75-76`:
  Lambda runs several copies of the API simultaneously, routes each request to any copy, and freezes/shuts down idle copies. The database is a hosted SQLite service (~10 ms per query).
- Two-instance reproduction (on one shared in-memory DB):
  `instance 1 stats: { leadsToday: 1 } instance 2 stats: { leadsToday: 0 }`

### Root cause
There were three defects in the in-memory counter:
1. `leadsToday` lived in process memory inside `createApp`. On Lambda, each copy keeps its own separate counter, and every cold start begins at `0`. Locally, there is only one long-lived Node process, which hid the bug.
2. `counterDay` used `clock().toDateString()`, which uses the server's local timezone. On Lambda (`TZ=:UTC`), the day rolled over at `00:00 UTC` (`05:30 IST`) instead of IST midnight.
3. `GET /api/stats` never checked whether the day had changed, so after midnight it would keep returning the previous day's count until the next `POST /api/leads` ran.

### Fix
1. In `server/lib/digest.js`, I extracted a shared `istDayBounds(date = new Date())` helper that computes the full IST day (`00:00:00.000+05:30` to `23:59:59.999+05:30`) using the same explicit `+05:30` offset from Bug 1, and updated `digestWindow` to call `istDayBounds(new Date(now.getTime() - 24 * 60 * 60 * 1000))`.
2. In `server/app.js`, I removed `leadsToday`, `counterDay`, and the increment/reset logic from `POST /api/leads`, and updated `GET /api/stats` to run:
   ```js
   const { start, end } = istDayBounds(clock());
   const { leadsToday } = db
     .prepare('SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at <= ?')
     .get(start.toISOString(), end.toISOString());
   res.json({ leadsToday });
   ```

### Regression test
I added an optional `db` parameter to `startTestServer` in `test/helpers.js` so multiple app instances can share one in-memory database, then added `test/stats.test.js` with `process.env.TZ = 'UTC'` at the top of the file:
1. Starts two app instances on the same in-memory DB, posts one lead to instance `a`, and asserts both `a` and `b` report `leadsToday: 1`.
2. Uses a fixed clock at `2026-12-24T00:30:00+05:30` (still `2026-12-23` in UTC), inserts leads with explicit `created_at` values at yesterday `23:59:59.999 IST` (excluded), today `00:00:00.000 IST` (included), today `23:59:59.999 IST` (included), and tomorrow `00:00:00.000 IST` (excluded), and asserts `leadsToday: 2`.
3. Inserts a lead for `2026-12-24T10:00:00+05:30`, confirms the count is `1`, closes the server and starts a new instance on the same DB (simulating restart/cold start), confirms it still returns `1` at `2026-12-24T23:59:59.999+05:30`, and confirms it returns `0` at `2026-12-25T00:00:00.000+05:30` with no new posts.

### Observed test results
- **Before the fix** (`node --test test/stats.test.js`): 0 passed, 3 failed (all on bug assertions):
  - Two-instance test failed: `statsB.body.leadsToday` was `0 !== 1`.
  - IST day boundary test failed: `0 !== 2`.
  - Restart/rollover test failed: `0 !== 1`.
- **After the fix:**
  - `node --test test/stats.test.js`: 3 passed, 0 failed (`duration_ms 3649.7803`).
  - `npm test`: 10 passed, 0 failed (`duration_ms 8606.9999`).
  - Read-only check against `data/lead-desk.db` for IST day `2026-12-24` (`2026-12-23T18:30:00.000Z` to `2026-12-24T18:29:59.999Z`): `11` leads.

### Edge cases and limitations
- The count now includes every lead in the database created during the current IST day, including seeded rows (for example, `11` on my local `data/lead-desk.db` on `2026-12-24`). Previously the counter started at `0` on server start and only counted new posts to that process.
- `leads(created_at)` does not have an index yet (scheduled to be added as a migration in Bug 3), so SQLite scans `leads` on each `/api/stats` poll.
- `GET /api/stats` has no authentication and returns a global count across all teams; I left auth unchanged here because it is outside Bug 2's scope.
- Like `runDigest`, the range query compares `created_at` strings lexicographically, assuming fixed-width UTC ISO-8601 strings with milliseconds.
- SQLite's `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))` ignores the injected `clock`, so boundary tests insert explicit `created_at` timestamps.
