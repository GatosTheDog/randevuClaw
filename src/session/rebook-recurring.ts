// Quick task 261102-az0: rebook last month's recurring weekly class slots.
//
// This module derives a client's weekly booking pattern from last month's
// confirmed bookings and resolves it against this month's open session
// instances, respecting capacity, membership expiry, and remaining
// membership credits. A fresh module — no content reused from the lost
// 261008-gqb commits (fully reverted before this task started).

import { weekdayOfIsoDate, isoDateInAthens, addCalendarDays } from '../utils/timezone';
import { listSessions } from './manager';
import {
  listClientBookings,
  listConfirmedBookingsForClientInRange,
} from '../database/queries';
import { getClientActiveMembership } from '../billing/queries';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WeeklyPatternSlot {
  weekday: number;
  time: string;
  serviceId: number;
  occurrences: number;
}

export type UnavailableReason =
  | 'full'
  | 'already_booked'
  | 'after_membership_expiry'
  | 'insufficient_credit';

export interface RebookCandidate {
  instanceId: number;
  sessionDate: string;
  sessionTime: string;
  serviceId: number;
}

export interface RebookUnavailableCandidate extends RebookCandidate {
  reason: UnavailableReason;
}

export interface RebookResolution {
  bookable: RebookCandidate[];
  unavailable: RebookUnavailableCandidate[];
}

// ---------------------------------------------------------------------------
// deriveWeeklyPattern
// ---------------------------------------------------------------------------

/**
 * Groups a list of past confirmed bookings by (weekday-of-date, time,
 * serviceId), counting occurrences per group. This is the "weekly recurring
 * pattern" a client is assumed to want repeated this month.
 */
export function deriveWeeklyPattern(
  bookingsList: Array<{ calendarDate: string; calendarTime: string; serviceId: number }>
): WeeklyPatternSlot[] {
  const map = new Map<string, WeeklyPatternSlot>();
  for (const b of bookingsList) {
    const weekday = weekdayOfIsoDate(b.calendarDate);
    const key = `${weekday}:${b.calendarTime}:${b.serviceId}`;
    const existing = map.get(key);
    if (existing) {
      existing.occurrences += 1;
    } else {
      map.set(key, { weekday, time: b.calendarTime, serviceId: b.serviceId, occurrences: 1 });
    }
  }
  return [...map.values()];
}

// ---------------------------------------------------------------------------
// previousAthensMonthRange / currentAthensMonthEnd
// ---------------------------------------------------------------------------

/**
 * Returns the previous Athens calendar month's {start, end} ISO dates
 * relative to todayIso, correctly crossing a year boundary when todayIso is
 * in January (previous month is last December).
 */
export function previousAthensMonthRange(todayIso: string): { start: string; end: string } {
  const [year, month] = todayIso.split('-');
  const firstOfThisMonth = `${year}-${month}-01`;
  const end = addCalendarDays(firstOfThisMonth, -1);
  const [prevYear, prevMonth] = end.split('-');
  const start = `${prevYear}-${prevMonth}-01`;
  return { start, end };
}

/**
 * The last calendar day of todayIso's OWN month (handles a
 * December->next-January rollover via addCalendarDays on the first of next
 * month minus one day). Local — not part of this module's public contract.
 */
function currentAthensMonthEnd(todayIso: string): string {
  const [yearStr, monthStr] = todayIso.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const nextMonthFirst =
    month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return addCalendarDays(nextMonthFirst, -1);
}

// ---------------------------------------------------------------------------
// resolveRebookCandidates
// ---------------------------------------------------------------------------

/**
 * Resolves a client's last-month weekly pattern against this month's open
 * session instances. Candidates are classified bookable or unavailable
 * (with a specific reason), respecting, in priority order:
 *   1. already_booked — client already holds an active booking on that
 *      exact session instance.
 *   2. after_membership_expiry — sessionDate is after the client's
 *      membership expiresAt date.
 *   3. full — bookedCount >= capacity.
 *   4. insufficient_credit — the membership's finite session budget is
 *      exhausted (earliest-dated matches get priority for the available
 *      budget; unlimited or absent memberships never apply a cap).
 */
export async function resolveRebookCandidates(
  businessId: number,
  clientPhone: string
): Promise<RebookResolution> {
  const today = isoDateInAthens(new Date());
  const { start, end } = previousAthensMonthRange(today);

  const lastMonthBookings = await listConfirmedBookingsForClientInRange(
    businessId,
    clientPhone,
    start,
    end
  );
  const pattern = deriveWeeklyPattern(lastMonthBookings);

  if (pattern.length === 0) {
    return { bookable: [], unavailable: [] };
  }

  const [sessions, membership, clientBookings] = await Promise.all([
    listSessions(businessId, 35, true),
    getClientActiveMembership(businessId, clientPhone),
    listClientBookings(businessId, clientPhone),
  ]);

  const alreadyBookedInstanceIds = new Set(
    clientBookings
      .map((b) => b.sessionInstanceId)
      .filter((id): id is number => id !== null)
  );

  const cappedAtDate = membership ? isoDateInAthens(membership.expiresAt) : null;
  const monthEnd = currentAthensMonthEnd(today);

  const matches = sessions
    .filter((s) => s.sessionDate <= monthEnd)
    .filter((s) =>
      pattern.some(
        (p) =>
          p.weekday === weekdayOfIsoDate(s.sessionDate) &&
          p.time === s.sessionTime &&
          p.serviceId === s.serviceId
      )
    )
    .sort((a, b) => {
      const aKey = a.sessionDate + a.sessionTime;
      const bKey = b.sessionDate + b.sessionTime;
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
    });

  let budget = membership && membership.sessionsRemaining !== null ? membership.sessionsRemaining : null;

  const bookable: RebookCandidate[] = [];
  const unavailable: RebookUnavailableCandidate[] = [];

  for (const s of matches) {
    const candidate: RebookCandidate = {
      instanceId: s.instanceId,
      sessionDate: s.sessionDate,
      sessionTime: s.sessionTime,
      serviceId: s.serviceId,
    };

    if (alreadyBookedInstanceIds.has(s.instanceId)) {
      unavailable.push({ ...candidate, reason: 'already_booked' });
      continue;
    }
    if (cappedAtDate !== null && s.sessionDate > cappedAtDate) {
      unavailable.push({ ...candidate, reason: 'after_membership_expiry' });
      continue;
    }
    if (s.bookedCount >= s.capacity) {
      unavailable.push({ ...candidate, reason: 'full' });
      continue;
    }
    if (budget !== null && budget <= 0) {
      unavailable.push({ ...candidate, reason: 'insufficient_credit' });
      continue;
    }

    if (budget !== null) budget -= 1;
    bookable.push(candidate);
  }

  return { bookable, unavailable };
}

// ---------------------------------------------------------------------------
// formatRebookDateLabel / UNAVAILABLE_REASON_GREEK
// ---------------------------------------------------------------------------

// Copied (not imported) from src/utils/date-picker.ts's own unexported
// GREEK_WEEKDAY_ABBR constant — date-picker.ts does not export it (mirrors
// the existing assertCallbackDataSize copy-not-import precedent in
// client-menu.ts). Sunday-first, matching Date.getDay()/weekdayOfIsoDate.
const GREEK_WEEKDAY_ABBR = ['Κυρ', 'Δευ', 'Τρι', 'Τετ', 'Πεμ', 'Παρ', 'Σαβ'];

/** Renders "{ΓκεκΑββρ} {DD}/{MM} {HH:MM}" (no year) for the client preview list. */
export function formatRebookDateLabel(c: { sessionDate: string; sessionTime: string }): string {
  const [, month, day] = c.sessionDate.split('-');
  return `${GREEK_WEEKDAY_ABBR[weekdayOfIsoDate(c.sessionDate)]} ${day}/${month} ${c.sessionTime}`;
}

export const UNAVAILABLE_REASON_GREEK: Record<UnavailableReason, string> = {
  full: 'πλήρες',
  already_booked: 'ήδη έχετε κράτηση',
  after_membership_expiry: 'μετά τη λήξη της συνδρομής σας',
  insufficient_credit: 'δεν επαρκούν τα μαθήματα της συνδρομής σας',
};
