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

## Bug 3: Leads list takes several seconds to load

### Reported symptom
Loading the leads list takes several seconds once a few hundred leads exist in the database.

### How I investigated
I inspected `GET /api/leads` in `server/app.js`, the frontend list component `web/src/LeadList.jsx`, and the indexes defined in `server/migrations/001`–`003` (plus `sqlite_master` on `data/lead-desk.db`, opened read-only).

I wrapped `db.prepare` to count actual SQLite statement executions (`get`, `all`, and `run`, not just `prepare` calls) for 5 leads and 50 leads, and ran `EXPLAIN QUERY PLAN` on the read-only seeded database before making any changes.

### Evidence (before the fix)
- `server/app.js:60-73` (lines `66-79` in `5f0bd3d`):
  After running `SELECT * FROM leads WHERE ${scope.where} ORDER BY created_at DESC`, the handler looped over every returned lead and executed:
  - `SELECT name FROM users WHERE id = ?` (whenever `lead.owner_id` was non-null)
  - `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` (once for every lead)
- `web/src/LeadList.jsx:8-10`:
  Calls `api('/leads')` once inside `useEffect(..., [])`, so the frontend is not causing repeated requests.
- Statement execution counts (including the `requireUser` lookup):
  - `5` leads: `10` statements
  - `50` leads: `85` statements
  - `data/lead-desk.db` (`400` leads, `267` with non-null `owner_id`): `669` statements for an admin. At ~10 ms per hosted SQLite round trip (`README.md:76`), that is roughly `6.7 s` per page load.
- `sqlite_master` indexes in `data/lead-desk.db` before the fix: only the auto-indexes on `schema_migrations(name)` and `users(email)` existed. Neither `notes(lead_id)` nor `leads(created_at)` had an index.
- `EXPLAIN QUERY PLAN` (read-only on `data/lead-desk.db`, before the fix):
  - `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` -> `SCAN notes`
  - `SELECT COUNT(*) FROM leads WHERE created_at >= ? AND created_at <= ?` -> `SCAN leads`
  - `SELECT * FROM leads WHERE 1 = 1 ORDER BY created_at DESC` -> `SCAN leads` and `USE TEMP B-TREE FOR ORDER BY`

### Root cause
`GET /api/leads` had an N+1 query pattern: instead of fetching owner names and note counts in the same query as the leads, it made up to two extra database round trips per row. Over a hosted SQLite connection (~10 ms per query), hundreds of round trips add up to several seconds. In addition, `notes(lead_id)` had no index, so each per-lead count scanned the entire `notes` table, and `leads(created_at)` had no index for ordering, `GET /api/stats`, or `runDigest`.

### Fix
1. Updated `GET /api/leads` in `server/app.js` to run one SQL query using `LEFT JOIN users` and a correlated note-count subquery, keeping the table name `leads` untouched so `leadScope` continues to work:
   ```sql
   SELECT
     leads.*,
     users.name AS owner_name,
     (SELECT COUNT(*) FROM notes WHERE notes.lead_id = leads.id) AS notes_count
   FROM leads
   LEFT JOIN users ON users.id = leads.owner_id
   WHERE ${scope.where}
   ORDER BY leads.created_at DESC
   ```
   I did not add pagination because it would change response behaviour and is unnecessary for a few hundred rows.
2. Added `server/migrations/004_indexes.sql` (without modifying `001`–`003`):
   ```sql
   CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes (lead_id);
   CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads (created_at);
   ```

### Regression test
Added `test/leads-list.test.js` reusing `startTestServer` and `addUser` from `test/helpers.js` with in-memory databases (no timing assertions):
1. Wraps `db.prepare` to count `get`, `all`, and `run` executions and asserts `GET /api/leads` executes the same constant count (`2`: 1 for `requireUser`, 1 for the leads query) for `0`, `5`, and `50` leads.
2. Checks exact `owner_name`, `notes_count`, `created_at DESC` ordering, and member scoping across edge cases: unassigned with no notes (`owner_name: null`, `notes_count: 0`), owned with 3 notes (`notes_count: 3`), another member's lead on the same team, and another team's lead.
3. Checks `sqlite_master` to confirm `idx_notes_lead_id` (on `notes`) and `idx_leads_created_at` (on `leads`) were created by the migration.

### Observed test results
- **Before the fix** (`node --test test/leads-list.test.js`): 1 passed, 2 failed:
  - Constant statement count test failed (`10 !== 2`, because `five` ran 10 statements instead of 2).
  - Response shape/order/scoping test passed (confirming it matched existing behaviour).
  - Index test failed: actual `[]`, expected `idx_leads_created_at` and `idx_notes_lead_id`.
- **After the fix:**
  - `node --test test/leads-list.test.js`: 3 passed, 0 failed (`duration_ms 1069.2252`).
  - `npm test`: 13 passed, 0 failed (`duration_ms 7185.5696`).
  - `EXPLAIN QUERY PLAN` on a fresh `:memory:` DB with `001`–`004` applied:
    - `GET /api/leads` (admin):
      - `SCAN leads USING INDEX idx_leads_created_at`
      - `SEARCH users USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN`
      - `CORRELATED SCALAR SUBQUERY 1` -> `SEARCH notes USING COVERING INDEX idx_notes_lead_id (lead_id=?)`
    - `GET /api/stats` / `runDigest` range filter:
      - `SEARCH leads USING COVERING INDEX idx_leads_created_at (created_at>? AND created_at<?)`
    - `notes` lookup by `lead_id`:
      - `SEARCH notes USING COVERING INDEX idx_notes_lead_id (lead_id=?)`

### Edge cases and limitations
- Leads with no owner return `owner_name: null`; leads with no notes return `notes_count: 0`; empty lists return `[]` and still run 2 statements.
- Because the app still has no pagination, returning very large tables (tens of thousands of rows) would eventually need pagination, though one query is plenty for a few hundred rows.
- `server/migrations/004_indexes.sql` must be applied in production before deploying the updated code (the `GET /api/leads` query works without it, but without `idx_notes_lead_id` and `idx_leads_created_at` SQLite falls back to scans and a temp B-tree).
- Manager scoping is still incorrect (`1 = 1` in `server/lib/access.js`); that is tracked separately as Bug 4.

## Bug 4: A sales manager sees Accounts leads

### Reported symptom
A sales manager can see leads that belong to the Accounts team.

### How I investigated
I inspected `leadScope` in `server/lib/access.js` and read every route handler in `server/app.js` that reads or writes leads or notes (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`, `POST /api/leads`, `GET /api/stats`, `GET /api/users`, and `POST /api/internal/digest`). I also checked `currentUser` and `requireUser` in `server/app.js`.

I wrote regression tests in `test/access.test.js` covering list, detail, and add-note routes for every role and team, and ran them before changing production code.

### Evidence (before the fix)
- `server/lib/access.js:1-11`:
  ```js
  // Who can see which leads.
  //   admin   - every lead
  //   manager - every lead in their team
  //   member  - leads in their team that are assigned to them or unassigned
  export function leadScope(user) {
    if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };
    return {
      where: 'leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)',
      params: [user.team, user.id],
    };
  }
  ```
- `server/app.js:78-79`:
  `GET /api/leads/:id` ran `SELECT * FROM leads WHERE id = ?` with no `leadScope`.
- `server/app.js:93-96`:
  `POST /api/leads/:id/notes` ran `SELECT id FROM leads WHERE id = ?` with no `leadScope`.

### Root cause
There were two authorization holes:
1. `leadScope` treated `manager` identically to `admin`, returning `1 = 1` instead of restricting managers to `leads.team = ?` as its own comment specifies.
2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` checked only that the caller was signed in (`requireUser`) and looked up the lead solely by `id`, never applying `leadScope`. Any signed-in user (manager or member) could read or add notes to any lead by ID, even across teams or assigned to someone else.

### Fix
1. In `server/lib/access.js`, separated `manager` from `admin`:
   ```js
   if (user.role === 'admin') return { where: '1 = 1', params: [] };
   if (user.role === 'manager') return { where: 'leads.team = ?', params: [user.team] };
   ```
2. In `server/app.js`, applied `leadScope(req.user)` wrapped in parentheses to both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404` when no scoped lead matches:
   - `GET /api/leads/:id`: `SELECT * FROM leads WHERE leads.id = ? AND (${scope.where})`
   - `POST /api/leads/:id/notes`: `SELECT id FROM leads WHERE leads.id = ? AND (${scope.where})`
   Wrapping `${scope.where}` in parentheses protects SQL operator precedence if `leadScope` ever gains a top-level `OR`. Enforcement stays strictly on the backend (no frontend filtering was added).

### Regression test
Added `test/access.test.js` reusing `startTestServer` and `addUser` from `test/helpers.js` with an in-memory database containing an admin (sales), a sales manager, an accounts manager, two sales members, and an accounts member, plus five leads (sales owned by each member, sales unassigned, accounts owned, accounts unassigned):
1. `GET /api/leads`: verifies exact visible lead IDs for all 5 role/team combinations.
2. `GET /api/leads/:id`: verifies `200` for allowed leads and `404` for hidden leads across all roles.
3. `POST /api/leads/:id/notes`: verifies `201` (and note count increments) for allowed leads, and `404` (with note count unchanged) for hidden leads across all roles.
4. Edge cases: missing/unknown `x-user-id` returns `401` on all three routes; nonexistent lead ID (`99999`) and non-numeric ID (`not-a-number`) return `404`.

### Observed test results
- **Before the fix** (`node --test test/access.test.js`): 1 passed, 3 failed (all on authorization assertions):
  - `GET /api/leads` failed for `manager (sales)`: actual `[1, 2, 3, 4, 5]`, expected `[1, 2, 3]`.
  - `GET /api/leads/:id` failed for `manager (sales)` on Accounts lead `4`: `200 !== 404`.
  - `POST /api/leads/:id/notes` failed for `manager (sales)` on Accounts lead `4`: `201 !== 404`.
  - Edge-case test passed.
- **After the fix:**
  - `node --test test/access.test.js`: 4 passed, 0 failed (`duration_ms 3250.383`).
  - `npm test`: 17 passed, 0 failed (`duration_ms 13343.3394`).

### Edge cases and limitations
- Out-of-scope leads return `404`, matching nonexistent IDs so the API does not reveal whether a lead ID exists.
- `POST /api/leads/:id/notes` validates non-empty note text (`400`) before checking scoped lead access (`404`); no note is written either way.
- If a user record ever had an unexpected `role` value, `leadScope` falls through to the strictest branch (member scope: own team, assigned to them or unassigned).
- **Pre-existing security risks (documented, not redesigned — ask before changing):**
  1. `currentUser` (`server/app.js:12-16`) trusts the client-supplied `x-user-id` header directly with no real authentication, so any caller can impersonate any user (including an admin).
  2. `GET /api/users` (`server/app.js:27-29`) and `GET /api/stats` (`server/app.js:52-58`) have no authentication and are publicly accessible.
  3. `POST /api/internal/digest` (now `server/app.js:112-114`) has no authentication and returns lead names and emails across all teams, bypassing team scoping. `web/src/Dashboard.jsx:19` calls it directly from the browser.

## Bug 5: Notes are empty after the migration

### Reported symptom
After running the latest database migration (`003_notes_content.sql`), existing notes on every lead show up empty.

### How I investigated
I read `server/migrations/002_notes.sql`, `server/migrations/003_notes_content.sql`, the migration runner `migrate` in `server/db.js`, the note read/write queries in `server/app.js`, and `server/seed.js`. I also opened `data/lead-desk.db` read-only and counted non-null `body` vs `content` rows plus sampled the first three rows.

### Evidence (before the fix)
- `server/migrations/002_notes.sql:5`: `body TEXT NOT NULL`.
- `server/migrations/003_notes_content.sql:3-4`:
  ```sql
  ALTER TABLE notes ADD COLUMN content TEXT;
  UPDATE notes SET content = body WHERE content IS NOT NULL;
  ```
- `server/app.js:89-93`: `GET /api/leads/:id` selects `notes.content AS text`.
- `server/app.js:108-110`: `POST /api/leads/:id/notes` writes both `body` and `content` for newly created notes.
- `server/seed.js:36` and `53`: runs `migrate(db)` first (line `4`), then runs `INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?)`, omitting `content`.
- Read-only inspection of `data/lead-desk.db`:
  - `total: 399`, `non_null_body: 399`, `non_null_content: 0`
  - Sample rows (`id: 1`, `2`, `3`): `body` contains `'Follow-up 1: called, waiting on a reply.'` / `'Follow-up 2: called, waiting on a reply.'`, while `content` is `null`.

### Root cause
`003_notes_content.sql` added a nullable `content` column (which SQLite initializes to `NULL` for every existing row) and then ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. That condition matched zero rows, so no existing note text was copied into `content`, even though all text remained intact in `body`. Because `GET /api/leads/:id` reads `notes.content`, every old note appeared empty.

Separately, `server/seed.js` runs after all migrations and only inserted `body`, leaving `content` as `NULL` on every fresh seeded database.

### Fix
1. Added `server/migrations/005_backfill_notes_content.sql` (without editing `001`–`004` or dropping `body`):
   ```sql
   UPDATE notes SET content = body WHERE content IS NULL;
   ```
   This copies `body` into `content` only for rows where `content` is `NULL`, preserving every note's `lead_id` and leaving newer rows with non-null `content` untouched.
2. Updated `server/seed.js:36` and `53-56` to insert the note text into both `body` and `content`, so fresh seeded installs have populated notes immediately.

### Regression test
Added `test/notes-migration.test.js` using temporary directories and temporary/in-memory databases (never `data/lead-desk.db`):
1. Copies only `001_init.sql` and `002_notes.sql` into a temp dir, runs `migrate`, inserts a user, lead, and legacy note with `body`, then runs the real `migrate(db)`. Asserts `GET /api/leads/:id` returns the note text and that `lead_id`, `body`, and `content` all match.
2. Migrates through `004_indexes.sql`, inserts one note with `content = NULL` and one note with `content = 'Updated content'` (different from `body = 'Original body'`), runs the real `migrate(db)`, asserts only the `NULL` row is backfilled and the custom row is untouched, then runs `migrate(db)` a second time and asserts `[]` with both rows unchanged.
3. Runs `server/seed.js` against a fresh temp database via `DB_PATH` and asserts every seeded note has non-null `content` equal to `body`.

### Observed test results
- **Before the fix** (`node --test test/notes-migration.test.js`): 0 passed, 3 failed (all on bug assertions):
  - Legacy migration test failed: `GET /api/leads/:id` returned `text: null` instead of `'Legacy follow-up note'`.
  - Preservation/idempotency test failed: `expected a new migration to run`.
  - Fresh seed test failed: `0 !== 399` non-null `content` rows.
- **After the fix:**
  - `node --test test/notes-migration.test.js`: 3 passed, 0 failed (`duration_ms 4935.1096`).
  - `npm test`: 20 passed, 0 failed (`duration_ms 19486.4975`).

### Edge cases and limitations
- `server/migrations/003_notes_content.sql` was not edited because it has already run in production; production needs `005_backfill_notes_content.sql` applied before deploying (or alongside the release, since the app code already expects `content`).
- `body` is kept for safety and backward compatibility, as noted in `003_notes_content.sql`.
- If a note was legitimately saved as an empty string `''` (not `NULL`), `WHERE content IS NULL` leaves it untouched (though `POST /api/leads/:id/notes` rejects blank text anyway).
- Because `data/lead-desk.db` was not modified during these tests, existing local seeded databases will show note text once `npm run migrate` is run against them (planned for the final check on a copy).

## Bug 6: Duplicate thank-you message and duplicate lead

### Reported symptom
Some users (especially on slow mobile connections) receive the thank-you email twice, and their lead appears twice in Lead Desk.

### How I investigated
I inspected `web/src/EnquiryForm.jsx`, `web/src/api.js`, `POST /api/leads` in `server/app.js`, `server/lib/mailer.js`, and the `leads` schema in `server/migrations/001_init.sql`. I also checked `data/lead-desk.db` read-only for existing duplicate `submission_id` values (none in local seed data).

I wrote regression tests in `test/duplicates.test.js` covering concurrent duplicate posts, sequential retries, distinct/missing/blank `submission_id`s, mailer failure, and migration deduplication, and ran them before changing production code.

### Evidence (before the fix)
- `web/src/EnquiryForm.jsx:6-44`:
  Already generates a `submissionId` per enquiry (`useState(() => crypto.randomUUID())`) and keeps it until the request succeeds, but `<button type="submit">Send</button>` (line `39`) never disables while sending, so repeated taps fire duplicate requests.
- `server/app.js:32-50`:
  Called `await mailer.send(...)` (lines `39-43`) **before** inserting the lead (lines `45-47`), never checked `submission_id`, and inserted unconditionally.
- `server/lib/mailer.js:3-6`:
  Waits `25 ms` before writing to `outbox`, widening the window for double taps and concurrent retries.
- `server/migrations/001_init.sql:18`:
  `submission_id TEXT` had no `UNIQUE` constraint or unique index.
- `data/lead-desk.db` (read-only): `dup_submission_ids: []`.

### Root cause
Both frontend and backend contributed:
1. The frontend kept the Send button enabled while a submission was already in flight, making duplicate submissions easy on slow connections.
2. The backend had no database-enforced uniqueness or idempotency check on `submission_id`, and sent the thank-you email *before* inserting the lead. Because Lambda runs multiple copies concurrently, an in-memory set or check-then-insert query cannot safely prevent races.

### Fix
1. Added `server/migrations/006_unique_submission_id.sql` (without editing `001`–`005`):
   - First clears `submission_id = NULL` on all but the earliest row (`MIN(id)`) for each duplicated non-null `submission_id` so every existing lead row is preserved and the index creation cannot fail on production data that already has duplicates.
   - Then creates a partial unique index:
     ```sql
     CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
       ON leads (submission_id)
       WHERE submission_id IS NOT NULL;
     ```
2. Updated `POST /api/leads` in `server/app.js`:
   - Normalizes non-string or blank/whitespace `submission_id` values to `null` so omitted or empty IDs never collide with one another.
   - Inserts first atomically using `INSERT INTO leads (...) VALUES (...) ON CONFLICT DO NOTHING`.
   - If `result.changes === 0`, queries `SELECT id FROM leads WHERE submission_id = ?` and returns `200 { id: existing.id }` without sending another email.
   - If inserted (`result.changes === 1`), sends the thank-you email to `email.trim()` inside a `try/catch`, logs any mailer failure via `console.error`, and still returns `201 { id }`.
   - *Trade-off:* If the email provider fails after the lead is saved, the thank-you email is not retried automatically. Returning `201` avoids misleading users into thinking their lead was lost (and because the lead row already exists with that `submission_id`, a retry would return `200` without resending the email anyway).
3. Updated `web/src/EnquiryForm.jsx` as a second layer:
   - Added a `sending` boolean state, returned early if already sending, disabled `<button type="submit" disabled={sending}>` (label changes to `Sending...`), and reset `sending` to `false` in `finally` so the button re-enables on both error and success (keeping the same `submissionId` on failure for safe retries, and generating a new UUID only after success).

### Regression test
Added `test/duplicates.test.js` using in-memory databases and temporary migration directories:
1. Two concurrent `POST /api/leads` requests with the same `submission_id` return `[200, 201]` with the same `id`, creating `1` lead and `1` `outbox` row.
2. A later retry with the same `submission_id` (even with an edited `message`) returns `200` with the original `id`, keeps the first message, and sends no second email.
3. Distinct `submission_id`s, omitted `submission_id`s, and blank/whitespace `submission_id`s all create separate leads (`6` leads, `6` `outbox` rows, `6` distinct IDs).
4. If `mailer.send` throws after insert, the error is logged, the lead stays saved (`1` lead, `0` `outbox` rows), and the API still returns `201 { id }`.
5. Running `006_unique_submission_id.sql` on a DB pre-populated with three rows sharing `'dup-id'`, one unique ID, and one `NULL` keeps all `5` lead rows, retains `'dup-id'` only on the earliest row (`MIN(id)`), nulls the other two, blocks inserting a new duplicate `'dup-id'`, allows multiple `NULL`s, and is idempotent on re-run.

### Observed test results
- **Before the fix** (`node --test test/duplicates.test.js`): 1 passed, 4 failed:
  - Concurrent test failed: statuses `[201, 201]` instead of `[200, 201]`.
  - Retry test failed: `201 !== 200`.
  - Mailer failure test failed: `500 !== 201` (Express returned an error page after throwing; re-run with `.catch(() => null)` confirmed the assertion failure directly).
  - Migration test failed: `expected a new migration to run`.
  - Distinct/missing/blank IDs test passed.
- **After the fix:**
  - `node --test test/duplicates.test.js`: 5 passed, 0 failed (`duration_ms 2314.2046`; mailer failure test logged `Failed to send thank-you email for lead 1: Error: SMTP down` as expected).
  - `npm test`: 25 passed, 0 failed (`duration_ms 12780.502`).
  - `npm run build`: succeeded (`✓ built in 5.21s`).

### Edge cases and limitations
- Pre-existing duplicate lead rows remain in the `leads` table; migration `006` clears only their duplicate `submission_id` values so no lead data is deleted.
- Clients that send no `submission_id` (or send an empty/whitespace string) are not deduplicated.
- If a user edits the form after a lost response (where the first request actually succeeded) and retries with the same `submission_id`, the first saved version is kept.
- If the mailer fails after inserting a lead, the error is logged but the email is not retried automatically (reliable retries would require a durable job queue/outbox worker).
- Migration `006_unique_submission_id.sql` picks the duplicate row to keep by `MIN(id)` (insertion order).
- **Production deployment order:** `server/migrations/006_unique_submission_id.sql` must be applied before deploying the new `POST /api/leads` code; without the unique index, `ON CONFLICT DO NOTHING` will not catch duplicate `submission_id`s.
- **Manual check for the frontend Send button (no frontend test runner in this repo):**
  1. Open the app, go to "Enquiry form", fill in valid fields, and open DevTools Network tab with throttling set to "Slow 3G".
  2. Click "Send" and confirm the button immediately disables and reads `Sending...`, preventing a second click while the request is pending.
  3. Block `/api/leads` (or stop the API) and click "Send" to confirm the error message appears and the button re-enables (`Send`) so you can retry with the same `submission_id`.
  4. Restore the network, click "Send", and confirm the button resets to `Send`, the form clears, and only one lead and one `outbox` row were created.
