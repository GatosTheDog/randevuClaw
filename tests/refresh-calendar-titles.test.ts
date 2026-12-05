/**
 * Tests for scripts/refresh-calendar-titles.ts — quick task 261205-i3x
 * (Task 4, Feature B).
 *
 * Covers:
 *   - Dry-run (apply=false): a changed booking is tallied as "would update"
 *     (result.updated) but syncBookingToCalendar is never called.
 *   - apply=true: syncBookingToCalendar is called per changed booking; true
 *     counts as updated, false counts as failed, and processing continues
 *     to the next booking (never aborts the run on a single failure).
 *   - A booking whose old and new summaries are identical is tallied as
 *     unchanged and never triggers syncBookingToCalendar.
 *   - A business with no googleRefreshToken is skipped entirely —
 *     findConfirmedBookingsWithCalendarEvent is never called for it.
 *
 * NEVER run bare `npm test` — machine crashes on full suite.
 * Use: npx jest --testPathPattern="refresh-calendar-titles" --testTimeout=20000
 */

const mockEventsGet = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    calendar: jest.fn(() => ({
      events: { get: mockEventsGet },
    })),
  },
}));

jest.mock('../src/database/queries');
jest.mock('../src/billing/queries');
jest.mock('../src/calendar/sync');
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runRefresh } from '../scripts/refresh-calendar-titles';
import { Business, Booking, Service } from '../src/database/queries';

const BUSINESS: Business = {
  id: 1,
  name: 'Test Studio',
  slug: 'test-studio',
  phoneNumberId: null,
  ownerTelegramId: '123456789',
  googleRefreshToken: 'refresh-token',
  agendaSentDate: null,
  botToken: 'test-bot-token',
  webhookId: 'test-webhook-id',
  webhookSecret: 'test-secret',
  enforcementPolicy: 'allow',
  bookingMode: 'open_slots',
  allowMultiBooking: false,
  cancellationCutoffEnabled: false,
  cancellationCutoffHours: 24,
  slotlessRequestsEnabled: false,
  lastSessionThresholdEnabled: false,
  lastSessionThresholdCount: 1,
  onboardingCompleted: true,
  createdAt: new Date(),
};

const SERVICE: Service = {
  id: 7,
  businessId: 1,
  name: 'Pilates',
  durationMin: 60,
  price: 6000,
  createdAt: new Date(),
};

function makeBooking(overrides: Partial<Booking>): Booking {
  return {
    id: 100,
    businessId: 1,
    clientPhone: '30111222333',
    serviceId: 7,
    sessionInstanceId: null,
    calendarDate: '2026-12-10',
    calendarTime: '10:00',
    bookingStatus: 'confirmed',
    requestId: 'req-100',
    ownerTelegramMessageId: null,
    rescheduledFromBookingId: null,
    rebookGroupId: null,
    calendarSyncStatus: 'synced',
    googleCalendarEventId: 'evt-100',
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    createdAt: new Date(),
    expiresAt: null,
    ...overrides,
  };
}

describe('refresh-calendar-titles (quick task 261205-i3x)', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    const queries = require('../src/database/queries');
    queries.listAllBusinessIds.mockResolvedValue([1]);
    queries.findBusinessById.mockResolvedValue(BUSINESS);
    queries.findServiceById.mockResolvedValue(SERVICE);

    const billingQueries = require('../src/billing/queries');
    billingQueries.getClientName.mockResolvedValue('Maria Papadopoulou');

    const calendarSync = require('../src/calendar/sync');
    calendarSync.getCalendarClientForBusiness.mockReturnValue({ fakeOAuthClient: true });
    calendarSync.syncBookingToCalendar.mockResolvedValue(true);

    mockEventsGet.mockResolvedValue({ data: { summary: 'Pilates — Old Name' } });
  });

  test('dry-run (apply=false): a changed booking is tallied as would-update, syncBookingToCalendar never called', async () => {
    const queries = require('../src/database/queries');
    queries.findConfirmedBookingsWithCalendarEvent.mockResolvedValue([makeBooking({})]);

    const result = await runRefresh(false);

    expect(result.updated).toBe(1);
    expect(result.unchanged).toBe(0);
    expect(result.failed).toBe(0);
    const calendarSync = require('../src/calendar/sync');
    expect(calendarSync.syncBookingToCalendar).not.toHaveBeenCalled();
  });

  test('apply=true: two bookings, one Google failure — continues to the next booking without aborting', async () => {
    const queries = require('../src/database/queries');
    const booking1 = makeBooking({ id: 101, googleCalendarEventId: 'evt-101' });
    const booking2 = makeBooking({ id: 102, googleCalendarEventId: 'evt-102' });
    queries.findConfirmedBookingsWithCalendarEvent.mockResolvedValue([booking1, booking2]);

    mockEventsGet
      .mockResolvedValueOnce({ data: { summary: 'Pilates — Old Name 1' } })
      .mockRejectedValueOnce(new Error('Google read failed'));

    const calendarSync = require('../src/calendar/sync');
    calendarSync.syncBookingToCalendar.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const result = await runRefresh(true);

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(1);
    expect(queries.findServiceById).toHaveBeenCalledTimes(2);
    const billingQueries = require('../src/billing/queries');
    expect(billingQueries.getClientName).toHaveBeenCalledTimes(2);
  });

  test('identical old/new summaries are tallied as unchanged and never trigger syncBookingToCalendar, regardless of apply mode', async () => {
    const queries = require('../src/database/queries');
    const billingQueries = require('../src/billing/queries');
    billingQueries.getClientName.mockResolvedValue('Old Name');
    mockEventsGet.mockResolvedValue({ data: { summary: 'Pilates — Old Name' } });
    queries.findConfirmedBookingsWithCalendarEvent.mockResolvedValue([makeBooking({})]);

    const result = await runRefresh(true);

    expect(result.unchanged).toBe(1);
    expect(result.updated).toBe(0);
    const calendarSync = require('../src/calendar/sync');
    expect(calendarSync.syncBookingToCalendar).not.toHaveBeenCalled();
  });

  test('a business with no googleRefreshToken is skipped entirely — findConfirmedBookingsWithCalendarEvent never called', async () => {
    const queries = require('../src/database/queries');
    queries.findBusinessById.mockResolvedValue({ ...BUSINESS, googleRefreshToken: null });

    const result = await runRefresh(false);

    expect(queries.findConfirmedBookingsWithCalendarEvent).not.toHaveBeenCalled();
    expect(result.updated).toBe(0);
    expect(result.unchanged).toBe(0);
    expect(result.failed).toBe(0);
  });
});
