# Brief: Inbound Google Calendar sync (owner edits → DB)

## 1. Problem

Calendar sync today is one-way only: DB → Google.

- `sync.ts` only calls `events.insert` / `events.update` / `events.delete`.
- `poller.ts` sweeps rows where `calendar_sync_status='pending'` and pushes them out.
- Nothing ever reads Google back.

Consequences, all currently silent:

| Owner action in Google Calendar | Current result |
|---|---|
| Drag event to new time | DB unchanged; client sees old time; next DB-side edit overwrites the drag (`sync.ts:125` sends full `requestBody`) |
| Delete event | Booking stays active, slot stays held, client never told; event silently recreated if the booking later goes pending |
| Edit title/description | Overwritten on next sync |

The calendar is a mirror that lies. Fix that first; make it a control surface second.

## 2. Goal

Owner-initiated delete and time move in Google Calendar become the source of truth for the
booking — with validation, client notification, and automatic revert when the edit is illegal.

## 3. Mechanism (decided — do not re-litigate)

**Incremental list with `syncToken`, polled on the existing interval. NOT `events.watch` push.**

Why: push notifications carry no body — only headers (`X-Goog-Resource-State`), so you must call
`events.list(syncToken)` afterwards anyway. Push is a latency optimization on top of this, not a
replacement. It also needs per-business channels, ~30-day max TTL, and a renewal cron with
silent-desync failure modes. Defer it.

Per business per tick: `calendar.events.list({ calendarId: 'primary', syncToken })`. Google
returns only what changed. Deletions arrive as entries with `status: 'cancelled'`. Response
carries `nextSyncToken` — persist it. On HTTP 410 GONE the token is dead: clear it, bounded full
resync (D-07).

Scope `https://www.googleapis.com/auth/calendar.events` (`constants.ts:13`) already covers list.
No re-consent, no re-OAuth, no new Google Cloud setup. **Confirm before writing code.**

Cost: ~288 calls/business/day at 5-min interval. Negligible.

## 4. Existing code to reuse — read these first

| Path | Why it matters |
|---|---|
| `poller.ts` | Sweep shape to copy: per-business try/catch, skip when `!business.googleRefreshToken`, plain `setInterval`, registered at `server.ts:40` |
| `sync.ts:35-52` | `getCalendarClientForBusiness` + `createCalendar` (8s timeout, `retry: false`) — reuse verbatim, do not build a second client factory |
| `errors.ts` | `isGoogleAuthRevokedError`, `isGoogleNotFoundError`, `describeGoogleError`. Never log raw gaxios errors — they embed secrets. |
| `owner-nudge.ts` | `handleGoogleAuthRevoked` — call on revocation, same as `sync.ts:160` |
| `availability.ts:43-109` | `checkAvailability` — slot validation. Slots are computed, never stored |
| `function-executor.ts:373-400` | Canonical cancel sequence: `updateBookingStatus('cancelled')` → `findMembershipByBooking` → `restoreCredit` → `deleteBookingFromCalendar` → notify client → notify owner. Reuse this order. |
| `schema.ts:239-247` | `unique_active_slot_per_business` partial unique index — the DB-level conflict guard |
| `timezone.ts` | All date math. Google returns RFC3339 with offset; DB stores Athens-local `YYYY-MM-DD` + `HH:MM` strings. Never parse naively. |

## 5. Key insight: slots need no migration

There is no slot table. `checkAvailability` recomputes free slots on every read: business hours →
hourly candidates → subtract overlapping active bookings (`availability.ts:84-94`).

Applying a reschedule is one UPDATE of `calendar_date`/`calendar_time` on one booking row. Old
slot frees, new one fills, automatically. **Do not add slot bookkeeping.**

## 6. Schema changes

Add to `businesses`:
- `google_sync_token text` — nullable. Last `nextSyncToken` for this business's primary calendar. Null = never synced / invalidated.
- `google_sync_token_updated_at timestamp` — nullable. Staleness diagnostics.

Add to `bookings`:
- `calendar_event_etag text` — nullable. The etag Google returned for the bot's own last write. Core of the echo guard (D-01).

Follow the existing convention in `migrations/` — sequential numbering, plain SQL. Nullable, no
default — safe on a populated table.

## 7. Decisions (implement exactly)

**D-01 — Echo guard.** The bot's own writes come back in the next sync delta. Without a guard:
infinite write loop burning Google quota. Two layers, both required:
1. On every bot write (`events.insert`/`update` in `sync.ts`), set
   `extendedProperties.private.bookingId = String(booking.id)` and persist the returned `etag`
   into `bookings.calendar_event_etag`.
2. On every inbound change, if incoming etag equals stored `calendar_event_etag` → skip, it's our
   own echo.

Use `extendedProperties.private.bookingId` as primary identity lookup, falling back to
`google_calendar_event_id`. Events matching neither are the owner's personal appointments: ignore
silently, nothing above debug log.

**D-02 — Delete → cancel.** Incoming `status === 'cancelled'` on a bot-owned event: run the
`function-executor.ts:373-400` cancel sequence. Cancellation cutoff does **not** apply (owner is
the authority). Credit is restored. Notify client in Greek; confirm to owner in Greek.

**D-03 — Time move → reschedule.** Incoming `start.dateTime` converts to an Athens-local
date/time differing from the row: validate, then UPDATE `calendar_date`/`calendar_time` in place.
Do **not** create a new booking row — `rescheduled_from_booking_id` is audit-only, and an in-place
move keeps `google_calendar_event_id` valid where a new row would not.

**D-04 — Validation + revert.** Google Calendar has no "rejected" state. The only honest feedback
is writing the event back. Reject + revert when the new time is:
- in the past (Athens wall clock)
- outside business hours for that weekday (`findBusinessHoursForDay`)
- colliding with another active booking — rely on the unique index throwing, don't pre-check and race
- not on the whole hour (D-05)
- a class booking (D-06)

On reject: write the event back to the stored date/time, DM the owner in Greek with the reason,
tell the client nothing. Nothing happened to them.

**D-05 — Non-hour times.** Slot grid is whole hours only (`availability.ts:37` emits `HH:00`). A
drag to 10:15 is invalid → revert with "Μόνο ώρες ακριβώς (π.χ. 10:00)." Do not silently snap —
snapping hides owner error.

**D-06 — Class bookings are rejected.** When `session_instance_id IS NOT NULL` the booking is one
seat in a class of N, and N separate Google events exist. Moving one seat would split the class.
Always revert: "Για αλλαγή ώρας μαθήματος χρησιμοποίησε το μενού." Ships in the first commit —
without it an owner drag quietly corrupts a class.

**D-07 — 410 GONE.** Clear `google_sync_token`, then bounded full resync: `events.list` with
`timeMin = today`, `timeMax = today + 60 days`, `showDeleted: true`, `singleEvents: true`,
paginate, store final `nextSyncToken`. Never unbounded — an owner with a 10-year calendar would
blow the poll budget.

**D-08 — Duration edge drags ignored.** Duration comes from `service.duration_min`. Read only
`start`; ignore `end`.

**D-09 — Title/description edits ignored.** Cosmetic; next bot write overwrites them anyway.

**D-10 — Never throws.** Mirrors `sync.ts`'s contract. Per-business and per-event try/catch; one
bad event never aborts the sweep. On `isGoogleAuthRevokedError` call
`handleGoogleAuthRevoked(business)` and break out of that business for the rest of the tick.

**D-11 — First-run safety.** A business with `google_sync_token = NULL` does an **establish-only**
pass: fetch and store the token, apply nothing. Otherwise the first poll after deploy reads the
owner's entire existing calendar as fresh changes.

## 8. Shape to build

New file `src/calendar/inbound.ts`:
- `fetchCalendarChanges(business): Promise<{ changes: CalendarChange[]; nextSyncToken: string | null; needsFullResync: boolean }>`
- `classifyChange(change, booking): 'echo' | 'ignore' | 'cancel' | 'reschedule' | 'noop'` — pure function, no I/O. **This is where the test value is.**
- `applyCancellation(booking, business)` — delegates to the reused cancel sequence
- `applyReschedule(booking, business, newDate, newTime)` — validate → UPDATE → notify, or revert
- `revertEvent(booking, business)` — rewrite the event to the DB's stored time
- `runInboundSyncSweep(): Promise<number>` — per-business loop, `poller.ts` shape
- `startInboundCalendarPoller(intervalMs = 5 * 60 * 1000)` — register in `server.ts` next to line 40

New queries in `queries.ts` — match the file's style (`getConn()`, businessId-scoped, doc comment
stating the tenant guard):
- `getGoogleSyncToken(businessId)` / `setGoogleSyncToken(businessId, token)`
- `findBookingByGoogleEventId(businessId, eventId)` — businessId-scoped; **this IS the cross-tenant guard**
- `updateBookingSlot(businessId, bookingId, date, time)` — must surface the unique-violation error to the caller, not swallow it
- `setCalendarEventEtag(bookingId, etag)`

## 9. Rollout — two commits, in this order

**Commit 1 — observe only.** Fetch + classify + echo guard + sync-token persistence + D-11
establish pass. On a detected cancel or reschedule, send the owner a Telegram summary
("Μετακίνησες τη Maria 10:00 → 12:00. Εφαρμογή;") and **mutate nothing**. Ships safely, reveals
real-world edit frequency and shape.

**Commit 2 — apply.** Auto-apply D-02 and D-03 with D-04 revert and client notification.

**Do not collapse these.** Commit 1 is the safety net that tells you whether the classifier is
right before it's allowed to write.

## 10. Tests

Jest, `tests/`, mirror `calendar-poller.test.ts` and `calendar-sync.test.ts` (mocked googleapis,
no network).

- Echo: incoming etag == stored etag → `'echo'`, zero mutations
- Foreign event (no bookingId prop, no event-id match) → `'ignore'`
- `status: 'cancelled'` → cancel sequence runs, credit restored, client notified
- Legal free-slot move → row updated, client notified, event NOT rewritten
- Move onto occupied slot → unique violation caught, event reverted, owner notified, client NOT notified
- Move to past slot → reverted
- Move outside business hours → reverted
- Move to 10:15 → reverted (D-05)
- Class booking (`session_instance_id` set) → reverted (D-06)
- 410 GONE → token cleared, bounded full resync, token re-stored
- `google_sync_token = NULL` → establish-only, zero mutations (D-11)
- One throwing event does not abort the rest of the sweep
- Revoked auth → `handleGoogleAuthRevoked` called, business skipped
- DST boundary: event on the Athens DST change date converts correctly

## 11. Hard constraints

- Run tests with `--testPathPattern` and a specific file. **Never the full suite — it crashes the machine.**
- Deploy is manual: `fly deploy`. Pushing to main does not deploy.
- Never log raw Google/gaxios errors. `describeGoogleError` only.
- Never log `google_refresh_token` or `google_sync_token`.
- Every new query businessId-scoped, with the tenant-guard rationale in the doc comment, as surrounding queries do.
- Greek for all client- and owner-facing strings.
- `event-content.ts` stays pure — no DB, no logger imports.

## 12. Out of scope

- `events.watch` push notifications
- Approving pending bookings from the calendar (no event exists for them yet)
- Telegram deep links in event descriptions — separate follow-up; a static link can't express a target time, so it only covers fixed verbs (approve, no-show)
- Writing to client calendars — `client-link.ts:42` D-03 says the bot never touches them. Unchanged.
