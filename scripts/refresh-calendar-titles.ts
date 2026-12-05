import { google } from 'googleapis';
import {
  listAllBusinessIds,
  findBusinessById,
  findConfirmedBookingsWithCalendarEvent,
  findServiceById,
} from '../src/database/queries';
import { getClientName } from '../src/billing/queries';
import { syncBookingToCalendar, getCalendarClientForBusiness } from '../src/calendar/sync';
import { formatClientLabel, buildOwnerEventSummary } from '../src/calendar/event-content';
import { GOOGLE_API_TIMEOUT_MS } from '../src/google/constants';
import { describeGoogleError } from '../src/google/errors';
import { isoDateInAthens } from '../src/utils/timezone';
import { logger } from '../src/utils/logger';

// Quick task 261205-i3x (Feature B): one-off script that re-syncs Google
// Calendar event titles for confirmed, future-dated bookings that already
// carry a google_calendar_event_id — mirrors scripts/backfill-client-names.ts's
// dry-run-by-default conventions. Every actual mutation goes through the
// existing syncBookingToCalendar(booking, business, service) path, reused
// unchanged; this script's own calendar.events.get call is read-only, used
// solely to print the old summary in the report.

export interface RefreshChange {
  businessId: number;
  businessName: string;
  bookingId: number;
  calendarDate: string;
  calendarTime: string;
  oldSummary: string | null;
  newSummary: string;
}

export interface RefreshResult {
  updated: number;
  unchanged: number;
  failed: number;
  changes: RefreshChange[];
}

export async function runRefresh(apply: boolean): Promise<RefreshResult> {
  const result: RefreshResult = { updated: 0, unchanged: 0, failed: 0, changes: [] };

  const today = isoDateInAthens(new Date());

  for (const businessId of await listAllBusinessIds()) {
    const business = await findBusinessById(businessId);
    // Eligibility filter: a business with no Google refresh token never
    // calls findConfirmedBookingsWithCalendarEvent at all.
    if (!business || !business.googleRefreshToken) continue;

    // Read-only reporting Calendar client, built once per eligible business.
    // Mirrors (does not duplicate the write logic of) createCalendar in
    // calendar/sync.ts; used ONLY for the read-only events.get preview call
    // below — the only call that ever mutates Calendar is syncBookingToCalendar.
    const client = getCalendarClientForBusiness(business);
    if (!client) continue;
    const calendar = google.calendar({ version: 'v3', auth: client, timeout: GOOGLE_API_TIMEOUT_MS, retry: false });

    const eligible = await findConfirmedBookingsWithCalendarEvent(business.id, today);

    for (const booking of eligible) {
      try {
        const service = await findServiceById(business.id, booking.serviceId);
        if (!service) {
          result.failed++;
          continue;
        }

        // Read the CURRENT title for the report. A failed read must not
        // abort this booking — it just means oldSummary stays null, so the
        // change is still reported/applied using only the new summary.
        let oldSummary: string | null = null;
        try {
          const event = await calendar.events.get({
            calendarId: 'primary',
            eventId: booking.googleCalendarEventId!,
          });
          oldSummary = event.data.summary ?? null;
        } catch (err) {
          logger.warn(
            { err: describeGoogleError(err), bookingId: booking.id },
            'refresh-calendar-titles: could not read existing event (continuing)'
          );
        }

        // Preview new summary using the SAME pure building blocks
        // buildEventBody uses internally in calendar/sync.ts — never a
        // parallel write path, purely a read-only preview computation.
        const clientName = await getClientName(business.id, booking.clientPhone);
        const label = formatClientLabel(clientName, booking.clientPhone);
        const newSummary = buildOwnerEventSummary(service.name, label);

        if (oldSummary === newSummary) {
          result.unchanged++;
          continue;
        }

        result.changes.push({
          businessId: business.id,
          businessName: business.name,
          bookingId: booking.id,
          calendarDate: booking.calendarDate,
          calendarTime: booking.calendarTime,
          oldSummary,
          newSummary,
        });

        if (apply) {
          const ok = await syncBookingToCalendar(booking, business, service);
          if (ok) {
            result.updated++;
          } else {
            result.failed++;
          }
        } else {
          // Dry-run "would update" tally — matches backfill-client-names.ts's
          // own convention of always incrementing `updated` and letting
          // printReport label it WOULD UPDATE vs UPDATED based on apply.
          result.updated++;
        }
      } catch (err) {
        result.failed++;
        logger.warn(
          {
            businessId: business.id,
            bookingId: booking.id,
            err: err instanceof Error ? err.message : String(err),
          },
          'refresh-calendar-titles: skipping booking after error'
        );
      }
    }
  }

  return result;
}

function printReport(apply: boolean, result: RefreshResult): void {
  console.log(
    apply ? 'APPLY mode — events were updated.' : 'DRY-RUN mode — no events were updated. Pass --apply to write.'
  );
  for (const c of result.changes) {
    console.log(
      `  [${apply ? 'UPDATED' : 'WOULD UPDATE'}] business=${c.businessId} (${c.businessName}) booking=${c.bookingId} ${c.calendarDate} ${c.calendarTime}: "${c.oldSummary ?? '(unknown)'}" -> "${c.newSummary}"`
    );
  }
  console.log(
    `Summary: ${result.updated} ${apply ? 'updated' : 'would update'}, ${result.unchanged} unchanged, ${result.failed} failed.`
  );
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const result = await runRefresh(apply);
  printReport(apply, result);
  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
