---
phase: 261205-jfc
plan: 1
subsystem: telegram-bot
tags: [telegram, pagination, admin-menu, inline-keyboard]

requires: []
provides:
  - "CLIENT_LIST_PAGE_SIZE constant and paginateClientList/buildPageNavRow shared helpers in admin-menu.ts"
  - "showClientsList pagination (menu:clients:page:<N> dispatcher arm)"
  - "showNotifyClientList pagination (menu:notify:select_page:<N> dispatcher arm)"
affects: [admin-menu, telegram-webhooks]

tech-stack:
  added: []
  patterns:
    - "Shared pagination helper (paginateClientList/buildPageNavRow) reused across multiple admin list views to prevent drift"
    - "Page number carried via the existing menu: callback regex's trailing numeric id — no new parsing or MenuCallbackResult shape needed"

key-files:
  created: []
  modified:
    - src/telegram/handlers/admin-menu.ts
    - tests/admin-menu.test.ts

key-decisions:
  - "Fresh message per page tap (not in-place edit) — editTelegramMessageReplyMarkup only ever touches reply_markup, never message text, and pagination's header text must change per page"
  - "No result.id === undefined error branch on the new clients:page / notify:select_page dispatcher cases — a missing/stale page id degrades gracefully to page 1 via paginateClientList's clamp"

requirements-completed: [R1, R2, R3, R4]

coverage:
  - id: D1
    description: "showClientsList paginates at CLIENT_LIST_PAGE_SIZE=20, renders accurate range+total header, shows only existing nav directions, and clamps out-of-range pages"
    requirement: "R1"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#showClientsList — pagination (quick 261205-jfc)"
        status: pass
    human_judgment: false
  - id: D2
    description: "showNotifyClientList paginates the same way, filtering to active-membership clients on the full list before paginating"
    requirement: "R2"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#showNotifyClientList — pagination (quick 261205-jfc)"
        status: pass
    human_judgment: false
  - id: D3
    description: "clients:page and notify:select_page dispatcher arms wired in handleMenuCallback, routing the parsed page id through to the paginated render"
    requirement: "R3"
    verification:
      - kind: unit
        ref: "tests/admin-menu.test.ts#handleMenuCallback 'clients:page'/'notify:select_page' routing tests"
        status: pass
    human_judgment: false
  - id: D4
    description: "Test coverage for both lists: page 1/2 slices, nav-button presence/absence, exact header text, out-of-range clamp, and dispatcher wiring"
    requirement: "R4"
    verification:
      - kind: unit
        ref: "npx jest --testPathPattern=\"tests/admin-menu.test.ts\" -t \"pagination\" (11/11 passed)"
        status: pass
    human_judgment: false

duration: 10min
completed: 2026-12-05
status: complete
---

# Quick Task 261205-jfc: Paginate Admin Client Lists Summary

**Replaced the hard 20-row cap on both admin client lists (Πελάτες and the notify-clients picker) with real Greek-labeled pagination, closing the gap that left roughly half of a 37-client business unreachable.**

## Performance

- **Duration:** ~10 min
- **Tasks:** 3 completed
- **Files modified:** 2 (`src/telegram/handlers/admin-menu.ts`, `tests/admin-menu.test.ts`)

## Accomplishments
- Added `CLIENT_LIST_PAGE_SIZE` (20) plus shared `paginateClientList`/`buildPageNavRow` helpers so both lists can never drift out of step on page size or clamping behavior
- `showClientsList` now accepts an optional `page` parameter, renders a `Πελάτες (21-37 από 37):`-style header, and shows only the nav direction that actually exists
- `showNotifyClientList` paginates the same way, filtering to active-membership clients on the FULL list before paging so no client silently disappears from a later page
- Wired `menu:clients:page:<N>` and `menu:notify:select_page:<N>` dispatcher arms, both degrading gracefully to page 1 on a missing/stale id instead of erroring
- 11 new unit tests cover page 1/2 slices, nav-button presence/absence, exact header text, out-of-range clamp, and dispatcher routing for both lists

## Task Commits

Each task was committed atomically:

1. **Task 1: Shared pagination helpers + paginate showClientsList (R1, R3)** - `6aee97f` (feat)
2. **Task 2: Paginate showNotifyClientList (R2, R3)** - `6f62931` (feat)
3. **Task 3: Pagination test coverage for both lists (R4)** - `a7a2dfd` (test)

## Files Created/Modified
- `src/telegram/handlers/admin-menu.ts` - Added `CLIENT_LIST_PAGE_SIZE`, `paginateClientList`, `buildPageNavRow`; rewrote `showClientsList`/`showNotifyClientList` to accept an optional `page` param and use the new helpers; added `clients:page`/`notify:select_page` dispatcher cases
- `tests/admin-menu.test.ts` - Added `showClientsList — pagination (quick 261205-jfc)` and `showNotifyClientList — pagination (quick 261205-jfc)` describe blocks (11 tests total)

## Decisions Made
- Fresh message per page tap rather than in-place edit — `editTelegramMessageReplyMarkup` only ever touches `reply_markup`, never message text, and pagination's header must change per page (range + total). This required zero changes to `src/webhooks/telegram.ts`: the existing unconditional keyboard-clear-then-send-new-message flow for every `menu:` callback already handles it.
- No new callback parsing needed — the existing `menu:` regex (`^menu:([\w:]+?)(?::(\d+))?$`) already captures a trailing numeric id with a lazy multi-segment action group, the same mechanism `menu:clients:balance:<id>` already used.
- The new `clients:page`/`notify:select_page` dispatcher cases deliberately have no `result.id === undefined` error branch (unlike id-requiring cases like `clients:balance`) — a missing/malformed page degrades to page 1 via `paginateClientList`'s clamp, consistent with the "never error on a stale page" requirement.

## Deviations from Plan

None - plan executed exactly as written.

## Issues Encountered

None.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- The owner can now reach every client in both lists regardless of total count; no further follow-up work identified by this task.
- `npx tsc --noEmit` clean; `npx jest --testPathPattern="tests/admin-menu.test.ts" -t "pagination"` passes 11/11 with zero failures.

---
*Phase: 261205-jfc*
*Completed: 2026-12-05*

## Self-Check: PASSED

- FOUND: commit 6aee97f (Task 1)
- FOUND: commit 6f62931 (Task 2)
- FOUND: commit a7a2dfd (Task 3)
- FOUND: src/telegram/handlers/admin-menu.ts
- FOUND: tests/admin-menu.test.ts
