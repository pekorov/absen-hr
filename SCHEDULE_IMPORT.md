# Screenshot and Google Sheets schedule import

Implemented on top of absen-hr commit `21dd53f47cfa95299f3524b8e3aae56b62b11eeb`.

## What changed

Under **Admin → Schedule**, the existing Excel/CSV importer remains unchanged. A new card accepts:
- A PNG/JPEG/WebP screenshot, pasted directly or uploaded (keep the visible dark table grid, branch/date headers and left-hand shift-hour column).
- A normal Google Sheets URL, selecting the correct sheet tab via its `gid` and a cell range.
- Copied spreadsheet cells (tab-separated), as a fallback.

The importer understands the branch-by-date matrix shown in the original schedule: each branch occupies a table, dates are column headers, the first column contains default start/end times, and each occupied cell has an employee name with optional hours in parentheses. Parenthesized hours override the row. Dates without a year use the selected starting year, with December-to-January rollover. All extracted cells can be edited, unmatched employee/branch selections resolved, and missing shifts added. Verify every entry against the original before review. A unique first-name suggestion is explicitly marked; employees are matched against active payroll names, login names and IDs. If OCR struggles, edit the source grid or use Paste cells / Sheets.

## Safe storage & compatibility

- Each employee-day still uses the existing Redis key `sched:YYYY-MM-DD:employee-id`. New imports store a validated time snapshot, e.g. `@time:09:00-15:00` or `@time:12:00-16:00+16:00-22:00`. Named codes such as M, Md, E, Shift 1, including named double shifts, are resolved as before.
- No changes to the `shifts` setup map, employee details, salary rates, payroll settings, attendance records or leave records are made by the new import. The reserved `@time:` prefix cannot be assigned to a new Setup code.
- The existing central shift resolver handles both kinds of schedule, so clock-in lateness, early/automatic clock-out, the employee schedule, shift swaps, attendance export and payroll use the correct daily hours. All existing payroll formulas, paid-hours cap (default 9), leave, late deductions, overtime and salary types remain untouched. A custom double shift retains the app's existing one-clock-in/out model: hours are summed without gaps, capped by the existing payroll rule.
- Missing days are left unchanged by default. Only use “Mark missing days OFF” if the source contains every relevant branch and the complete date range; it applies to included employees and detected dates only.
- An explicit review is required before import; existing schedules are unchecked by default, past dates need additional approval, already-imported rows are unchanged and rows with attendance or approved leave are locked. A single Upstash Redis Lua operation rechecks the selected rows before writing and records an audit event. The legacy Excel importer continues to behave as before (including its existing replacement behavior).
- Branches are checked against employee location permissions; the feature does not introduce per-day GPS enforcement or change the profile's existing allowed locations. If a person works at both branches on one date, the review warns that the existing system uses one clock-in/out.

## Google Sheets setup (recommended for private schedules)

Do not make employee schedules public just to import them. Use a dedicated schedule-only spreadsheet with a Google service account that has **Viewer** access, not editor access. The Sheets integration is read-only; it imports on demand when an admin clicks Load schedule, not continuously.

1. In Google Cloud Console create/select a project, enable the **Google Sheets API**, and create a service account. Create its JSON key in accordance with your organization's policies. Keep the JSON key secret and never commit it to GitHub.
2. Share the intended schedule spreadsheet with the service account's email as **Viewer**. Do not grant domain-wide delegation or share payroll/other private spreadsheets with this account.
3. In the existing Cloudflare Pages project settings, under Functions / Variables and Secrets, add these server-side secrets/variables for the appropriate preview or production environment:
   - `GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON`: the entire service-account JSON as a secret.
   - `GOOGLE_SHEETS_ALLOWED_IDS`: comma-separated permitted spreadsheet IDs (the portion between `/d/` and `/edit` in the normal URL). Required for private service-account mode; restrict it to the schedule-only files.
4. Redeploy the Pages project after setting the secrets. In Schedule select Google Sheets link, paste the link from the exact tab, set the range (e.g. A1:H25), and click Load schedule. Choose the year of the first displayed date. Review and confirm.

For a sheet that is **already public**, the importer can read the Google CSV export without a service account; an optional allowlist restricts that mode too. If private integration is not configured, the screenshot and Paste cells options still work. Private service-account credentials are never sent to the browser.

References:
- https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get
- https://developers.google.com/identity/protocols/oauth2/service-account

## Deployment

Create a feature branch, apply the changed files preserving their relative paths, then review the diff. Do not remove any existing files or change the website's Cloudflare Pages settings/output directory; the new static files are under `public/`, Functions under `functions/`. No database migration or new Redis database is necessary. Keep the entire `public/vendor/ocr/` directory: local Tesseract.js v7, its worker, WebAssembly and local English recognition data are used only when a screenshot is read. Images are processed on-device, not sent to another service.

If applying the update ZIP, extract it from the **root of your checkout**, not inside the public directory. If you have newer local changes after the baseline commit, review them and merge instead of overwriting blindly.

Use a Cloudflare preview deployment **with an isolated test Upstash database and test Google sheet** before merging to main. Verify admin sign-in, screenshot/paste/Sheets import, a future-dated clock-in/out, a shift swap, and hourly/daily/monthly payroll in the preview. Never test imports against the live staff DB. Then merge once approved.

## Test results and remaining validation

Run: `node --test tests/schedule-import.test.mjs` (Node.js 22+). Ten automated tests cover time snapshots, pre-existing shift codes, payroll types/caps, overnight shifts, swaps, grid parsing, Google URL/range validation, mocked public/private Sheets reads (including JWT verification), role checks, and guarded import preview/commit. The commit Lua was additionally executed locally with a Redis-call mock. No production database or Google account was accessed.

The original screenshot was tested locally with the same Tesseract engine and image-cell processing: both blocks and all 41 occupied shift cells (dates, names, and hours) were recovered on that example. One unused time label was misread, so OCR still requires review. The screenshot itself and real staff data are not included in the update.

A full browser/Cloudflare preview smoke test is still required (the headless browser binary could not be installed in this environment). Actual Google credentials, production configuration, and live Redis weren't tested. Do not consider this a production deployment until those tests pass.
