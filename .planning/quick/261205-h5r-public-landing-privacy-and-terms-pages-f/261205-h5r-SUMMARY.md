---
phase: quick-261205-h5r
plan: 01
subsystem: api
tags: [express, html, gdpr, oauth-consent, telegram]

requires: []
provides:
  - "GET /, /privacy, /terms bilingual (Greek + English) public HTML pages, served from a new Express router"
  - "Accurate, codebase-verified GDPR privacy disclosure usable as the Google OAuth consent screen's Branding-page privacy policy URL"
affects: [google-oauth-consent-publishing]

tech-stack:
  added: []
  patterns:
    - "Inline HTML template-string pages with a shared pageShell/sendHtmlPage helper (mirrors src/google/callback.ts's sendPage response shape, but public max-age=3600 caching instead of no-store)"

key-files:
  created:
    - src/routes/public-pages.ts
    - tests/public-pages.test.ts
  modified:
    - src/server.ts

key-decisions:
  - "Reused GOOGLE_CALENDAR_SCOPE from src/google/constants.ts verbatim on the /privacy page instead of retyping the scope string, so the page can never silently drift from the real OAuth scope requested."
  - "publicPagesRouter mounted after app.get('/healthz', ...) and before the catch-all error middleware in src/server.ts, with no other existing line touched."

requirements-completed: []

coverage:
  - id: D1
    description: "GET /, /privacy, /terms each return 200 with Content-Type text/html; charset=utf-8 and bilingual Greek+English content"
    verification:
      - kind: integration
        ref: "tests/public-pages.test.ts#GET / returns the bilingual landing page"
        status: pass
      - kind: integration
        ref: "tests/public-pages.test.ts#GET /privacy returns the bilingual privacy policy, including the real Google Calendar scope"
        status: pass
      - kind: integration
        ref: "tests/public-pages.test.ts#GET /terms returns the bilingual terms of service"
        status: pass
    human_judgment: false
  - id: D2
    description: "/privacy page renders the real GOOGLE_CALENDAR_SCOPE constant (not a hardcoded/drifted string)"
    verification:
      - kind: integration
        ref: "tests/public-pages.test.ts#GET /privacy returns the bilingual privacy policy, including the real Google Calendar scope"
        status: pass
    human_judgment: false
  - id: D3
    description: "New router is strictly additive — /webhooks/telegram, the OAuth callback, and /healthz are unaffected"
    verification:
      - kind: integration
        ref: "tests/telegram-webhook.test.ts (46 tests, all passing)"
        status: pass
      - kind: integration
        ref: "tests/public-pages.test.ts#GET /healthz still returns the unchanged JSON health response (route-ordering regression guard)"
        status: pass
    human_judgment: false
  - id: D4
    description: "Privacy policy copy is factually accurate against the live schema/code (Telegram-ID-not-phone-number nuance, real third parties, real revocation routes, no-automatic-purge wording, explicit non-claims)"
    verification: []
    human_judgment: true
    rationale: "Textual accuracy of legal/GDPR disclosure copy against business intent and real-world compliance expectations requires human sign-off; automated tests only prove the scope constant and Greek keyword presence, not the full semantic accuracy of every claim."

duration: 3min
completed: 2026-12-05
status: complete
---

# Phase quick-261205-h5r Plan 01: Public landing, privacy, and terms pages Summary

**Three bilingual (Greek + English) server-rendered HTML pages (`/`, `/privacy`, `/terms`) added to the Express app via a new additive router, with `/privacy` sourcing the real `GOOGLE_CALENDAR_SCOPE` constant so it can never drift from the actual OAuth scope requested — unblocking Google OAuth consent screen publishing.**

## Performance

- **Duration:** 3 min
- **Started:** 2026-12-05T10:28:40Z
- **Completed:** 2026-12-05T10:31:59Z
- **Tasks:** 2
- **Files modified:** 3

## Accomplishments
- New `src/routes/public-pages.ts` module exporting `publicPagesRouter`, built entirely from plain inline HTML template strings (no templating engine, no new npm dependency, no `express.static`)
- `/privacy` content fact-checked against `src/database/schema.ts`, `src/calendar/sync.ts`, `src/telegram/handlers/calendar-connect.ts`, and `src/telegram/handlers/admin-menu.ts` as specified in the plan's context — covers the `clientPhone`-is-actually-Telegram-ID nuance, real third parties (Telegram, Gemini, Google Calendar, Neon, fly.io), real in-bot/Google-Account revocation routes, and honest "no automatic retention purge" wording
- `src/server.ts` mounts the router strictly additively — after `/healthz`, before the error middleware — with no existing line changed
- `tests/public-pages.test.ts`: 4 passing supertest assertions (landing, privacy w/ real scope constant, terms, `/healthz` regression guard)

## Task Commits

Each task was committed atomically:

1. **Task 1: Create the public pages module and mount it in server.ts** - `75d40e9` (feat)
2. **Task 2: Add supertest coverage for the three new pages and the /healthz regression guard** - `207ff05` (test)

**Plan metadata:** pending (docs commit handled by orchestrator)

## Files Created/Modified
- `src/routes/public-pages.ts` - New Express router exporting `publicPagesRouter` with `GET /`, `/privacy`, `/terms` handlers; `pageShell`/`sendHtmlPage`/body-builder helpers
- `src/server.ts` - Imports and mounts `publicPagesRouter` after `/healthz`, before error middleware (2 lines added, nothing else touched)
- `tests/public-pages.test.ts` - New supertest suite: 4 tests covering the 3 new pages plus a `/healthz` route-ordering regression guard

## Decisions Made
- Imported `GOOGLE_CALENDAR_SCOPE` from `src/google/constants.ts` rather than hand-typing the scope string on the privacy page, per the plan's explicit requirement — verified via the `tests/public-pages.test.ts` assertion that checks the imported constant (not a string literal) appears in the rendered response body.
- Used `Cache-Control: public, max-age=3600` (not `no-store`) on the new pages, since — unlike `src/google/callback.ts`'s single-use OAuth result pages — these are genuinely public, static, cacheable content, per the plan's explicit guidance.

## Deviations from Plan

None - plan executed exactly as written, with one minor self-correction during verification (see Issues Encountered).

## Issues Encountered
- Task 2's first test run failed: the landing-page test asserted the Greek word `'κρατήσεων'`, which does not literally appear in the landing copy written in Task 1 (the copy uses `'κράτηση'`/`'ραντεβού'` instead). Fixed by changing the test assertion to `'ραντεβού'`, which is a literal substring of the actual rendered landing page body. Re-ran the single test file afterward — all 4 tests pass. This was a same-task correction before commit, not a deviation from the plan's design.

## User Setup Required

None - no external service configuration required by this plan. (Separately, and outside this plan's scope: once deployed, a human must still manually fill in the Google Cloud Console OAuth consent screen's Branding page with the live `https://randevuclaw.fly.dev/` and `https://randevuclaw.fly.dev/privacy` URLs and submit for publishing — that action is outside a quick-task's scope and is not automated here.)

## Next Phase Readiness
- The three public pages are code-complete, tested, and additive-only; `/webhooks/telegram`, the OAuth callback, and `/healthz` are verified unaffected (46/46 pre-existing webhook tests pass, plus a dedicated new `/healthz` regression test).
- Deployment via `fly deploy` (manual, per project memory — push to main is not auto-deployed) is required before the live URLs are reachable for Google Cloud Console's Branding page.

---
*Phase: quick-261205-h5r*
*Completed: 2026-12-05*

## Self-Check: PASSED

- FOUND: src/routes/public-pages.ts
- FOUND: tests/public-pages.test.ts
- FOUND: .planning/quick/261205-h5r-public-landing-privacy-and-terms-pages-f/261205-h5r-SUMMARY.md
- FOUND: 75d40e9
- FOUND: 207ff05
