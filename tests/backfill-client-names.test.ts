/**
 * Tests for scripts/backfill-client-names.ts — Quick task 261205-hqn.
 *
 * Covers:
 *   - Combines first_name + last_name into one changed entry via the shared
 *     buildClientDisplayName helper (reusing its real fallback chain).
 *   - Falls back to first_name alone when Telegram returns no last_name.
 *   - No-overwrite when Telegram returns nothing usable (no first_name/last_name/username).
 *   - A getChat failure for one client is caught/tallied, next client still processed.
 *   - Dry-run never writes; --apply writes with the exact computed name.
 *   - Businesses with no botToken are skipped entirely (getAllClientsForBusiness never called).
 *
 * NEVER run bare `npm test` — machine crashes on full suite.
 * Use: npx jest --testPathPattern="tests/backfill-client-names.test.ts"
 */

jest.mock('../src/database/queries');
jest.mock('../src/billing/queries');
jest.mock('../src/telegram/client');

import { runBackfill } from '../scripts/backfill-client-names';
import { Business } from '../src/database/queries';

const BUSINESS: Business = {
  id: 1,
  name: 'Test Studio',
  slug: 'test-studio',
  phoneNumberId: null,
  ownerTelegramId: '123456789',
  googleRefreshToken: null,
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

describe('backfill-client-names', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    require('../src/database/queries').listAllBusinessIds.mockResolvedValue([1]);
    require('../src/database/queries').findBusinessById.mockResolvedValue(BUSINESS);
    require('../src/database/queries').updateClientRelationshipName.mockResolvedValue(undefined);
    // Jest auto-mocking AsyncLocalStorage.run otherwise returns undefined and
    // skips the callback body entirely — explicit call-through mock required.
    require('../src/telegram/client').botTokenStore.run.mockImplementation(
      (_token: string, fn: () => Promise<unknown>) => fn()
    );
  });

  test('combines first_name + last_name into one changed entry via buildClientDisplayName', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 10, clientName: 'Maria', senderPhone: '555', nameManuallySet: false },
    ]);
    require('../src/telegram/client').getChat.mockResolvedValue({
      id: 555,
      first_name: 'Maria',
      last_name: 'Papadopoulou',
    });

    const result = await runBackfill(false, 0);

    expect(result.updated).toBe(1);
    expect(result.unchanged).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.changes).toEqual([
      {
        businessId: 1,
        businessName: 'Test Studio',
        relId: 10,
        oldName: 'Maria',
        newName: 'Maria Papadopoulou',
      },
    ]);
  });

  test('falls back to first_name alone when Telegram returns no last_name, and records the change', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 11, clientName: 'OldName', senderPhone: '556', nameManuallySet: false },
    ]);
    require('../src/telegram/client').getChat.mockResolvedValue({
      id: 556,
      first_name: 'Nikos',
    });

    const result = await runBackfill(false, 0);

    expect(result.updated).toBe(1);
    expect(result.changes[0].newName).toBe('Nikos');
  });

  test('no usable Telegram fields does NOT overwrite the stored name — counted unchanged, update never called', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 12, clientName: 'Existing Name', senderPhone: '557', nameManuallySet: false },
    ]);
    require('../src/telegram/client').getChat.mockResolvedValue({ id: 557 });

    const result = await runBackfill(true, 0);

    expect(result.unchanged).toBe(1);
    expect(result.updated).toBe(0);
    expect(require('../src/database/queries').updateClientRelationshipName).not.toHaveBeenCalled();
  });

  test('a getChat failure for one client is caught and tallied, next client in same business still processed', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 13, clientName: 'Blocked', senderPhone: '558', nameManuallySet: false },
      { clientBusinessRelationshipId: 14, clientName: 'Giorgos', senderPhone: '559', nameManuallySet: false },
    ]);
    require('../src/telegram/client').getChat
      .mockRejectedValueOnce(new Error('Forbidden: bot was blocked by the user'))
      .mockResolvedValueOnce({ id: 559, first_name: 'Giorgos', last_name: 'Niarchos' });

    const result = await runBackfill(false, 0);

    expect(result.failed).toBe(1);
    expect(result.updated).toBe(1);
    expect(result.changes[0].relId).toBe(14);
    expect(result.changes[0].newName).toBe('Giorgos Niarchos');
  });

  test('dry-run (apply=false) never calls updateClientRelationshipName even when a change is detected', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 15, clientName: 'Old', senderPhone: '560', nameManuallySet: false },
    ]);
    require('../src/telegram/client').getChat.mockResolvedValue({
      id: 560,
      first_name: 'New',
      last_name: 'Name',
    });

    await runBackfill(false, 0);

    expect(require('../src/database/queries').updateClientRelationshipName).not.toHaveBeenCalled();
  });

  test('--apply (apply=true) calls updateClientRelationshipName with the exact computed name', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 16, clientName: 'Old', senderPhone: '561', nameManuallySet: false },
    ]);
    require('../src/telegram/client').getChat.mockResolvedValue({
      id: 561,
      first_name: 'New',
      last_name: 'Name',
    });

    await runBackfill(true, 0);

    expect(require('../src/database/queries').updateClientRelationshipName).toHaveBeenCalledWith(
      1,
      16,
      'New Name',
      false
    );
  });

  test('businesses with no botToken are skipped entirely — getAllClientsForBusiness never called', async () => {
    require('../src/database/queries').findBusinessById.mockResolvedValue({ ...BUSINESS, botToken: null });

    const result = await runBackfill(false, 0);

    expect(require('../src/billing/queries').getAllClientsForBusiness).not.toHaveBeenCalled();
    expect(result.updated).toBe(0);
    expect(result.unchanged).toBe(0);
    expect(result.failed).toBe(0);
  });

  test('quick 261205-i3x: a manually-renamed client is skipped entirely — getChat and updateClientRelationshipName never called, tallied as skippedManual', async () => {
    require('../src/billing/queries').getAllClientsForBusiness.mockResolvedValue([
      { clientBusinessRelationshipId: 20, clientName: 'Owner Renamed', senderPhone: '570', nameManuallySet: true },
    ]);

    const result = await runBackfill(true, 0);

    expect(require('../src/telegram/client').getChat).not.toHaveBeenCalled();
    expect(require('../src/database/queries').updateClientRelationshipName).not.toHaveBeenCalled();
    expect(result.skippedManual).toBe(1);
    expect(result.unchanged).toBe(0);
    expect(result.updated).toBe(0);
  });
});
