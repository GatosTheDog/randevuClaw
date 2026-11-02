jest.mock('../src/database/queries');
jest.mock('../src/telegram/client');
jest.mock('../src/telegram/escalation', () => ({ sendEscalationToAdmin: jest.fn() }));
jest.mock('../src/billing/queries');
jest.mock('../src/billing/enforcement');
jest.mock('../src/session/manager');
jest.mock('../src/calendar/sync');
jest.mock('../src/calendar/client-link');
jest.mock('../src/database/db', () => ({ db: {} }));
jest.mock('../src/session/rebook-recurring');

import { showRebookPreview, handleRebookExecute } from '../src/telegram/handlers/client-menu';
import * as client from '../src/telegram/client';
import * as manager from '../src/session/manager';
import * as billing from '../src/billing/queries';
import * as enforcement from '../src/billing/enforcement';
import * as dbQueries from '../src/database/queries';
import * as rebook from '../src/session/rebook-recurring';

const business = { id: 1, bookingMode: 'fixed_sessions', ownerTelegramId: null, botToken: null } as any;
const ownerBusiness = { ...business, ownerTelegramId: '555', botToken: 'owner-bot-token' } as any;

const cand = (instanceId: number, sessionDate: string, sessionTime = '09:00') => ({
  instanceId,
  sessionDate,
  sessionTime,
  serviceId: 1,
});

const unavailCand = (instanceId: number, sessionDate: string, reason: string) => ({
  ...cand(instanceId, sessionDate),
  reason,
});

const mkSessionInstance = (instanceId: number, sessionDate: string) => ({
  instanceId,
  catalogId: 1,
  sessionDate,
  sessionTime: '09:00',
  bookedCount: 0,
  capacity: 5,
  serviceId: 1,
});

beforeEach(() => {
  jest.resetAllMocks();
  (client.sendTelegramMessageWithKeyboard as jest.Mock).mockResolvedValue({ messageId: 1 });
  (client.botTokenStore.run as jest.Mock).mockImplementation((_token: string, fn: () => unknown) => fn());
  (billing.getClientName as jest.Mock).mockResolvedValue('Client Name');
  (rebook.formatRebookDateLabel as jest.Mock).mockImplementation(
    (c: { sessionDate: string; sessionTime: string }) => `${c.sessionDate} ${c.sessionTime}`
  );
  (rebook.UNAVAILABLE_REASON_GREEK as any) = {
    full: 'πλήρες',
    already_booked: 'ήδη έχετε κράτηση',
    after_membership_expiry: 'μετά τη λήξη της συνδρομής σας',
    insufficient_credit: 'δεν επαρκούν τα μαθήματα της συνδρομής σας',
  };
});

// ---------------------------------------------------------------------------
// showRebookPreview
// ---------------------------------------------------------------------------

describe('showRebookPreview', () => {
  it('on a non-fixed_sessions business shows the same "write to chat" guard message as showBookDateList', async () => {
    await showRebookPreview('42', { ...business, bookingMode: 'open_slots' }, '42');

    const [, text] = (client.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0];
    expect(text).toBe('Για κράτηση ραντεβού, γράψε μου στο chat τι θέλεις να κλείσεις.');
    expect(rebook.resolveRebookCandidates).not.toHaveBeenCalled();
  });

  it('with both bookable and unavailable candidates renders both sections and offers the Ναι button + back button', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({
      bookable: [cand(1, '2026-11-09')],
      unavailable: [unavailCand(2, '2026-11-16', 'full')],
    });

    await showRebookPreview('42', business, '42');

    const [, text, kb] = (client.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0];
    expect(text).toContain('Θα κλείσουν:');
    expect(text).toContain('• 2026-11-09 09:00');
    expect(text).toContain('Δεν θα κλειστούν:');
    expect(text).toContain('• 2026-11-16 09:00 (πλήρες)');
    const callbackDatas = kb.flat().map((b: any) => b.callback_data);
    expect(callbackDatas).toContain('cmenu:rebook:yes');
    expect(callbackDatas).toContain('cmenu:root');
  });

  it('with zero bookable AND zero unavailable shows an informational message with only the back button', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({ bookable: [], unavailable: [] });

    await showRebookPreview('42', business, '42');

    const [, text, kb] = (client.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0];
    expect(text).toBe('Δεν βρέθηκαν κρατήσεις τον προηγούμενο μήνα για επανάληψη.');
    expect(kb.flat().map((b: any) => b.callback_data)).toEqual(['cmenu:root']);
  });

  it('with some unavailable but zero bookable shows only the unavailable section and omits the Ναι button', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({
      bookable: [],
      unavailable: [unavailCand(3, '2026-11-09', 'already_booked')],
    });

    await showRebookPreview('42', business, '42');

    const [, text, kb] = (client.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0];
    expect(text).not.toContain('Θα κλείσουν:');
    expect(text).toContain('Δεν θα κλειστούν:');
    const callbackDatas = kb.flat().map((b: any) => b.callback_data);
    expect(callbackDatas).not.toContain('cmenu:rebook:yes');
    expect(callbackDatas).toEqual(['cmenu:root']);
  });
});

// ---------------------------------------------------------------------------
// handleRebookExecute
// ---------------------------------------------------------------------------

describe('handleRebookExecute', () => {
  it('books every bookable candidate sequentially with notifyOwner=false, groups them, and sends exactly ONE owner message', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({
      bookable: [cand(10, '2026-11-09'), cand(11, '2026-11-16')],
      unavailable: [],
    });
    (enforcement.checkEnforcementAndGetMembership as jest.Mock).mockResolvedValue({
      allowed: true,
      membership: null,
    });
    (manager.findSessionInstanceById as jest.Mock).mockImplementation(
      async (_businessId: number, instanceId: number) =>
        instanceId === 10 ? mkSessionInstance(10, '2026-11-09') : mkSessionInstance(11, '2026-11-16')
    );
    (manager.bookSessionInstance as jest.Mock).mockImplementation(
      async (_businessId: number, sessionInstanceId: number) =>
        sessionInstanceId === 10 ? { status: 'success', bookingId: 100 } : { status: 'success', bookingId: 101 }
    );

    await handleRebookExecute('42', ownerBusiness, '42');

    expect(dbQueries.setRebookGroupIdForBookings).toHaveBeenCalledWith(ownerBusiness.id, [100, 101], 100);

    const ownerCalls = (client.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls.filter(
      ([to]) => to === '555'
    );
    expect(ownerCalls).toHaveLength(1);
    const callbackDatas = ownerCalls[0][2].flat().map((b: any) => b.callback_data);
    expect(callbackDatas).toEqual(['rbk:approve:100', 'rbk:reject:100']);

    expect(dbQueries.updateBookingOwnerMessageId).toHaveBeenCalledWith(100, 1);
    expect(dbQueries.updateBookingOwnerMessageId).toHaveBeenCalledWith(101, 1);

    // notifyOwner=false means bookOneInstance's own per-booking owner alert
    // never fires — only ONE owner-facing keyboard message total (asserted above).
  });

  it('always calls setRebookGroupIdForBookings with ALL booked ids, including when there is only 1', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({
      bookable: [cand(20, '2026-11-09')],
      unavailable: [],
    });
    (enforcement.checkEnforcementAndGetMembership as jest.Mock).mockResolvedValue({
      allowed: true,
      membership: null,
    });
    (manager.findSessionInstanceById as jest.Mock).mockResolvedValue(mkSessionInstance(20, '2026-11-09'));
    (manager.bookSessionInstance as jest.Mock).mockResolvedValue({ status: 'success', bookingId: 200 });

    await handleRebookExecute('42', business, '42');

    expect(dbQueries.setRebookGroupIdForBookings).toHaveBeenCalledWith(business.id, [200], 200);
  });

  it('stops the loop early without attempting remaining candidates when bookOneInstance returns kind not_allowed', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({
      bookable: [cand(30, '2026-11-09'), cand(31, '2026-11-16')],
      unavailable: [],
    });
    (enforcement.checkEnforcementAndGetMembership as jest.Mock)
      .mockResolvedValueOnce({ allowed: true, membership: null })
      .mockResolvedValueOnce({ allowed: false });
    (manager.findSessionInstanceById as jest.Mock).mockResolvedValue(mkSessionInstance(30, '2026-11-09'));
    (manager.bookSessionInstance as jest.Mock).mockResolvedValue({ status: 'success', bookingId: 300 });

    await handleRebookExecute('42', business, '42');

    expect(manager.bookSessionInstance).toHaveBeenCalledTimes(1);
    expect(dbQueries.setRebookGroupIdForBookings).toHaveBeenCalledWith(business.id, [300], 300);
  });

  it('with zero bookable candidates (recomputed fresh) sends an informational message and performs no bookings', async () => {
    (rebook.resolveRebookCandidates as jest.Mock).mockResolvedValue({
      bookable: [],
      unavailable: [unavailCand(40, '2026-11-09', 'full')],
    });

    await handleRebookExecute('42', business, '42');

    expect(manager.bookSessionInstance).not.toHaveBeenCalled();
    expect(dbQueries.setRebookGroupIdForBookings).not.toHaveBeenCalled();
    const sentTexts = (client.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls.map((c) => c[1]);
    expect(sentTexts).toContain('Δεν υπάρχουν πλέον διαθέσιμες ημερομηνίες για κράτηση.');
  });
});
