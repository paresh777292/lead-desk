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
