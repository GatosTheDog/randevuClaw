jest.mock('../src/session/manager');
jest.mock('../src/billing/queries');
jest.mock('../src/database/queries');
jest.mock('../src/database/db', () => ({ db: {} }));

import {
  deriveWeeklyPattern,
  previousAthensMonthRange,
  resolveRebookCandidates,
  formatRebookDateLabel,
  UNAVAILABLE_REASON_GREEK,
} from '../src/session/rebook-recurring';
import * as manager from '../src/session/manager';
import * as billing from '../src/billing/queries';
import * as dbQueries from '../src/database/queries';

const mkSession = (overrides: Partial<Record<string, unknown>> = {}) => ({
  instanceId: 1,
  catalogId: 1,
  sessionDate: '2026-11-09', // Monday
  sessionTime: '09:00',
  bookedCount: 0,
  capacity: 5,
  serviceId: 1,
  ...overrides,
});

const mkBooking = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 1,
  businessId: 1,
  clientPhone: '42',
  serviceId: 1,
  sessionInstanceId: null as number | null,
  calendarDate: '2026-10-05', // Monday in October 2026
  calendarTime: '09:00',
  bookingStatus: 'confirmed',
  requestId: 'req',
  ownerTelegramMessageId: null,
  rescheduledFromBookingId: null,
  rebookGroupId: null,
  calendarSyncStatus: 'pending',
  googleCalendarEventId: null,
  calendarSyncRetryCount: 0,
  reminder24hSentAt: null,
  reminder1hSentAt: null,
  createdAt: new Date(),
  expiresAt: null,
  ...overrides,
});

beforeEach(() => {
  jest.resetAllMocks();
});

// ---------------------------------------------------------------------------
// deriveWeeklyPattern
// ---------------------------------------------------------------------------

describe('deriveWeeklyPattern', () => {
  it('groups by (weekday, time, serviceId) and counts occurrences', () => {
    const result = deriveWeeklyPattern([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 }, // Monday
      { calendarDate: '2026-10-12', calendarTime: '09:00', serviceId: 1 }, // Monday
      { calendarDate: '2026-10-07', calendarTime: '18:00', serviceId: 2 }, // Wednesday
    ]);

    expect(result).toEqual([
      { weekday: 1, time: '09:00', serviceId: 1, occurrences: 2 },
      { weekday: 3, time: '18:00', serviceId: 2, occurrences: 1 },
    ]);
  });

  it('returns empty array for empty input', () => {
    expect(deriveWeeklyPattern([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// previousAthensMonthRange
// ---------------------------------------------------------------------------

describe('previousAthensMonthRange', () => {
  it('returns the previous month range within the same year', () => {
    expect(previousAthensMonthRange('2026-11-02')).toEqual({
      start: '2026-10-01',
      end: '2026-10-31',
    });
  });

  it('crosses the year boundary when todayIso is in January', () => {
    expect(previousAthensMonthRange('2026-01-15')).toEqual({
      start: '2025-12-01',
      end: '2025-12-31',
    });
  });
});

// ---------------------------------------------------------------------------
// formatRebookDateLabel
// ---------------------------------------------------------------------------

describe('formatRebookDateLabel', () => {
  it('renders "{weekday abbr} {DD}/{MM} {HH:MM}" with no year', () => {
    // 2026-11-09 is a Monday
    expect(formatRebookDateLabel({ sessionDate: '2026-11-09', sessionTime: '09:00' })).toBe(
      'Δευ 09/11 09:00'
    );
  });
});

// ---------------------------------------------------------------------------
// resolveRebookCandidates
// ---------------------------------------------------------------------------

describe('resolveRebookCandidates', () => {
  const BUSINESS_ID = 1;
  const CLIENT_PHONE = '42';

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-02T10:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns empty bookable/unavailable when there are no confirmed bookings last month', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result).toEqual({ bookable: [], unavailable: [] });
    // No DB calls wasted when the pattern is empty.
    expect(manager.listSessions).not.toHaveBeenCalled();
    expect(billing.getClientActiveMembership).not.toHaveBeenCalled();
    expect(dbQueries.listClientBookings).not.toHaveBeenCalled();
  });

  it('classifies a matched upcoming instance as already_booked when the client already holds an active booking on it', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 }, // Monday
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 10, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue(null);
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([
      mkBooking({ sessionInstanceId: 10 }),
    ]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.bookable).toEqual([]);
    expect(result.unavailable).toEqual([
      { instanceId: 10, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1, reason: 'already_booked' },
    ]);
  });

  it('classifies a matched instance as after_membership_expiry when sessionDate is after the membership expiresAt date', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 },
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 11, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue({
      packageName: 'Pack',
      sessionsRemaining: 5,
      expiresAt: new Date('2026-11-05T23:59:59Z'),
      isUnlimited: false,
    });
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.bookable).toEqual([]);
    expect(result.unavailable[0].reason).toBe('after_membership_expiry');
  });

  it('classifies a matched instance as full when bookedCount >= capacity', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 },
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 12, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1, bookedCount: 5, capacity: 5 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue(null);
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.bookable).toEqual([]);
    expect(result.unavailable[0].reason).toBe('full');
  });

  it('priority order: a candidate that qualifies as BOTH already_booked and full is reported as already_booked', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 },
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 13, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1, bookedCount: 5, capacity: 5 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue(null);
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([
      mkBooking({ sessionInstanceId: 13 }),
    ]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.unavailable[0].reason).toBe('already_booked');
  });

  it('stops allocating to bookable once a finite membership budget is exhausted, earliest-dated matches getting priority', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 },
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 21, sessionDate: '2026-11-16', sessionTime: '09:00', serviceId: 1 }),
      mkSession({ instanceId: 20, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue({
      packageName: 'Pack',
      sessionsRemaining: 1,
      expiresAt: new Date('2030-01-01T23:59:59Z'),
      isUnlimited: false,
    });
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.bookable).toEqual([
      { instanceId: 20, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1 },
    ]);
    expect(result.unavailable).toEqual([
      { instanceId: 21, sessionDate: '2026-11-16', sessionTime: '09:00', serviceId: 1, reason: 'insufficient_credit' },
    ]);
  });

  it('never applies a credit cap when the membership is unlimited (sessionsRemaining === null)', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 },
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 30, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1 }),
      mkSession({ instanceId: 31, sessionDate: '2026-11-16', sessionTime: '09:00', serviceId: 1 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue({
      packageName: 'Unlimited',
      sessionsRemaining: null,
      expiresAt: new Date('2030-01-01T23:59:59Z'),
      isUnlimited: true,
    });
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.bookable).toHaveLength(2);
    expect(result.unavailable).toEqual([]);
  });

  it('never applies a credit cap when there is no membership at all', async () => {
    (dbQueries.listConfirmedBookingsForClientInRange as jest.Mock).mockResolvedValue([
      { calendarDate: '2026-10-05', calendarTime: '09:00', serviceId: 1 },
    ]);
    (manager.listSessions as jest.Mock).mockResolvedValue([
      mkSession({ instanceId: 40, sessionDate: '2026-11-09', sessionTime: '09:00', serviceId: 1 }),
    ]);
    (billing.getClientActiveMembership as jest.Mock).mockResolvedValue(null);
    (dbQueries.listClientBookings as jest.Mock).mockResolvedValue([]);

    const result = await resolveRebookCandidates(BUSINESS_ID, CLIENT_PHONE);

    expect(result.bookable).toHaveLength(1);
    expect(result.unavailable).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// UNAVAILABLE_REASON_GREEK
// ---------------------------------------------------------------------------

describe('UNAVAILABLE_REASON_GREEK', () => {
  it('maps all 4 reasons to Greek text', () => {
    expect(UNAVAILABLE_REASON_GREEK.full).toBe('πλήρες');
    expect(UNAVAILABLE_REASON_GREEK.already_booked).toBe('ήδη έχετε κράτηση');
    expect(UNAVAILABLE_REASON_GREEK.after_membership_expiry).toBe('μετά τη λήξη της συνδρομής σας');
    expect(UNAVAILABLE_REASON_GREEK.insufficient_credit).toBe('δεν επαρκούν τα μαθήματα της συνδρομής σας');
  });
});
