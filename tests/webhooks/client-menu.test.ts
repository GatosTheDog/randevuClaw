// qrcode/sharp are not installed in this checkout; the invite generator is irrelevant here.
jest.mock('../../src/invites/generator', () => ({ sendBusinessInvite: jest.fn() }));

// Phase 18 Plan 04: Client menu integration tests.
//
// Covers:
//   Suite A — parseCallbackData union (pure unit tests)
//   Suite B — /start intercept, CMENU-05 free-text routing
//   Suite C — booking flow via handleClientMenuCallback (direct unit)
//   Suite D — cancel flow via handleClientMenuCallback (direct unit)
//   Suite E — existing parseCallbackData arms (billing, renewal)

import request from 'supertest';
import app from '../../src/server';
import * as queries from '../../src/database/queries';
import * as telegramClient from '../../src/telegram/client';
import * as conversationRouter from '../../src/conversation/router';
import * as registryModule from '../../src/telegram/registry';
import * as onboardingQueries from '../../src/onboarding/queries';
import * as billingQueries from '../../src/billing/queries';
import * as calendarSync from '../../src/calendar/sync';
import * as consentChecker from '../../src/consent/checker';
import { CONSENT_PROMPT_GREEK_TEMPLATE, CONSENT_KEYBOARD } from '../../src/consent/checker';
import { parseCallbackData } from '../../src/webhooks/telegram';
import {
  handleClientMenuCallback,
  ClientMenuCallbackResult,
} from '../../src/telegram/handlers/client-menu';
import * as clientMenuModule from '../../src/telegram/handlers/client-menu';
import * as adminMenuModule from '../../src/telegram/handlers/admin-menu';
import * as paymentFlowModule from '../../src/telegram/handlers/payment-flow';
import * as enforcement from '../../src/billing/enforcement';
import * as sessionManager from '../../src/session/manager';
import { formatExpiryDateGreek } from '../../src/utils/timezone';

// ---------------------------------------------------------------------------
// Module-level mocks (hoisted by Jest before any imports are executed)
// ---------------------------------------------------------------------------

jest.mock('../../src/database/queries');
jest.mock('../../src/telegram/client');
jest.mock('../../src/conversation/router');
jest.mock('../../src/calendar/sync');
// Phase 27 (COMP-01/COMP-02): partial mock — keep the real
// CONSENT_PROMPT_GREEK_TEMPLATE/CONSENT_KEYBOARD (used for this file's own
// assertions) while replacing only getOrCreateClientRelationship, mirroring
// tests/conversation-router.test.ts's established pattern.
jest.mock('../../src/consent/checker', () => ({
  ...jest.requireActual('../../src/consent/checker'),
  getOrCreateClientRelationship: jest.fn(),
}));
jest.mock('../../src/telegram/registry');
jest.mock('../../src/billing/queries');
jest.mock('../../src/onboarding/queries');
jest.mock('../../src/onboarding/ai-owner-agent');
jest.mock('../../src/billing/enforcement');
jest.mock('../../src/session/manager');
jest.mock('../../src/telegram/escalation', () => ({
  sendEscalationToAdmin: jest.fn().mockResolvedValue(undefined),
  buildEscalationKeyboard: jest.fn().mockReturnValue([[{ text: 'Απάντηση πελάτη', callback_data: 'escl:reply:test' }]]),
}));

// Mock the client-menu module for Suite B: only mock showClientRootMenu
// so that supertest calls through the webhook can detect it was called,
// while handleClientMenuCallback remains available for direct calls in Suites C+D.
jest.mock('../../src/telegram/handlers/client-menu', () => {
  const actual = jest.requireActual('../../src/telegram/handlers/client-menu');
  return {
    ...actual,
    showClientRootMenu: jest.fn().mockResolvedValue(undefined),
    // Quick task 260729-rjv: mocked so telegram.ts's new /book, /mybookings,
    // /cancel, /balance text-command branches can be asserted in isolation.
    showBookDateList: jest.fn().mockResolvedValue(undefined),
    showClientBookings: jest.fn().mockResolvedValue(undefined),
    showCancelBookingList: jest.fn().mockResolvedValue(undefined),
    showClientBalance: jest.fn().mockResolvedValue(undefined),
    // handleClientMenuCallback uses the real implementation (not mocked)
  };
});

// Quick task 260729-s9c: mock the owner-side sub-menu handlers so telegram.ts's
// new /settings, /classes, /clients, /agenda, /invite text-command branches
// can be asserted in isolation. Mirrors the client-menu partial-mock factory
// above exactly.
jest.mock('../../src/telegram/handlers/admin-menu', () => ({
  ...jest.requireActual('../../src/telegram/handlers/admin-menu'),
  showSettingsMenu: jest.fn().mockResolvedValue(undefined),
  showClassesMenu: jest.fn().mockResolvedValue(undefined),
  showClientsList: jest.fn().mockResolvedValue(undefined),
  showTodaysAgenda: jest.fn().mockResolvedValue(undefined),
  handleInviteGeneration: jest.fn().mockResolvedValue(undefined),
}));

// Quick task 260729-s9c: mock showClientSelection so the new /payment
// text-command branch (business.id-first signature) can be asserted in
// isolation, mirroring the admin-menu partial-mock factory above.
jest.mock('../../src/telegram/handlers/payment-flow', () => ({
  ...jest.requireActual('../../src/telegram/handlers/payment-flow'),
  showClientSelection: jest.fn().mockResolvedValue(undefined),
}));

// Mocking the db module to avoid Neon connection during tests
jest.mock('../../src/database/db', () => ({
  db: {
    select: jest.fn(),
    update: jest.fn(),
    transaction: jest.fn(),
    insert: jest.fn(),
    delete: jest.fn(),
  },
  appDb: {
    transaction: jest.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const OWNER_TELEGRAM_ID = 'owner123';
const CLIENT_TELEGRAM_ID = 'client456';
const WEBHOOK_SECRET = 'test-secret';
const WEBHOOK_ID = 'test-webhook-id';

const BASE_BUSINESS = {
  id: 1,
  name: 'Test Studio',
  slug: 'test-studio',
  phoneNumberId: null,
  ownerTelegramId: OWNER_TELEGRAM_ID,
  googleRefreshToken: null,
  agendaSentDate: null,
  botToken: 'test-bot-token',
  webhookId: WEBHOOK_ID,
  webhookSecret: WEBHOOK_SECRET,
  enforcementPolicy: 'block',
  bookingMode: 'fixed_sessions',
  allowMultiBooking: false,
  cancellationCutoffEnabled: false,
  cancellationCutoffHours: 24,
  slotlessRequestsEnabled: false,
  lastSessionThresholdEnabled: false,
  lastSessionThresholdCount: 1,
  onboardingCompleted: true,
  createdAt: new Date(),
};

// ---------------------------------------------------------------------------
// Mock typed references
// ---------------------------------------------------------------------------

const mockedFindBusinessByWebhookId = queries.findBusinessByWebhookId as jest.MockedFunction<
  typeof queries.findBusinessByWebhookId
>;
const mockedInsertOrIgnoreTelegramUpdate =
  queries.insertOrIgnoreTelegramUpdate as jest.MockedFunction<
    typeof queries.insertOrIgnoreTelegramUpdate
  >;
const mockedMarkTelegramUpdateProcessed =
  queries.markTelegramUpdateProcessed as jest.MockedFunction<
    typeof queries.markTelegramUpdateProcessed
  >;
const mockedInsertClientBusinessRelationship =
  queries.insertClientBusinessRelationship as jest.MockedFunction<
    typeof queries.insertClientBusinessRelationship
  >;
const mockedWithBusinessContext = queries.withBusinessContext as jest.MockedFunction<
  typeof queries.withBusinessContext
>;
const mockedSendTelegramMessage =
  telegramClient.sendTelegramMessage as jest.MockedFunction<
    typeof telegramClient.sendTelegramMessage
  >;
const mockedSendTelegramMessageWithKeyboard =
  telegramClient.sendTelegramMessageWithKeyboard as jest.MockedFunction<
    typeof telegramClient.sendTelegramMessageWithKeyboard
  >;
// 261222-ewx (Part 2): editTelegramMessageText — telegramClient is already
// auto-mocked for the whole file via jest.mock('../../src/telegram/client'),
// so this export exists as a jest.fn() automatically once Task 3 lands.
const mockedEditTelegramMessageText = telegramClient.editTelegramMessageText as jest.MockedFunction<
  typeof telegramClient.editTelegramMessageText
>;
const mockedRouteConversationMessage =
  conversationRouter.routeConversationMessage as jest.MockedFunction<
    typeof conversationRouter.routeConversationMessage
  >;
const mockedGetOrCreateBotInstance =
  registryModule.getOrCreateBotInstance as jest.MockedFunction<
    typeof registryModule.getOrCreateBotInstance
  >;
const mockedShowClientRootMenu = clientMenuModule.showClientRootMenu as jest.MockedFunction<
  typeof clientMenuModule.showClientRootMenu
>;
// Quick task 260729-rjv: mocked so the new /book, /mybookings, /cancel,
// /balance text-command branches in telegram.ts can be asserted in isolation.
const mockedShowBookDateList = clientMenuModule.showBookDateList as jest.MockedFunction<
  typeof clientMenuModule.showBookDateList
>;
const mockedShowClientBookings = clientMenuModule.showClientBookings as jest.MockedFunction<
  typeof clientMenuModule.showClientBookings
>;
const mockedShowCancelBookingList = clientMenuModule.showCancelBookingList as jest.MockedFunction<
  typeof clientMenuModule.showCancelBookingList
>;
const mockedShowClientBalance = clientMenuModule.showClientBalance as jest.MockedFunction<
  typeof clientMenuModule.showClientBalance
>;
// Quick task 260729-s9c: mocked so the new /settings, /classes, /clients,
// /agenda, /payment, /invite text-command branches in telegram.ts can be
// asserted in isolation.
const mockedShowSettingsMenu = adminMenuModule.showSettingsMenu as jest.MockedFunction<
  typeof adminMenuModule.showSettingsMenu
>;
const mockedShowClassesMenu = adminMenuModule.showClassesMenu as jest.MockedFunction<
  typeof adminMenuModule.showClassesMenu
>;
const mockedShowClientsList = adminMenuModule.showClientsList as jest.MockedFunction<
  typeof adminMenuModule.showClientsList
>;
const mockedShowTodaysAgenda = adminMenuModule.showTodaysAgenda as jest.MockedFunction<
  typeof adminMenuModule.showTodaysAgenda
>;
const mockedHandleInviteGeneration = adminMenuModule.handleInviteGeneration as jest.MockedFunction<
  typeof adminMenuModule.handleInviteGeneration
>;
const mockedShowClientSelection = paymentFlowModule.showClientSelection as jest.MockedFunction<
  typeof paymentFlowModule.showClientSelection
>;
const mockedCheckEnforcementAndGetMembership =
  enforcement.checkEnforcementAndGetMembership as jest.MockedFunction<
    typeof enforcement.checkEnforcementAndGetMembership
  >;
const mockedBookSessionInstance = sessionManager.bookSessionInstance as jest.MockedFunction<
  typeof sessionManager.bookSessionInstance
>;
const mockedListSessions = sessionManager.listSessions as jest.MockedFunction<
  typeof sessionManager.listSessions
>;
// Phase 29 (D-06): handleBookSessionExecute's shared session-instance lookup.
const mockedFindSessionInstanceById =
  sessionManager.findSessionInstanceById as jest.MockedFunction<
    typeof sessionManager.findSessionInstanceById
  >;
const mockedFindBookingByIdUnscoped =
  queries.findBookingByIdUnscoped as jest.MockedFunction<
    typeof queries.findBookingByIdUnscoped
  >;
const mockedUpdateBookingStatus = queries.updateBookingStatus as jest.MockedFunction<
  typeof queries.updateBookingStatus
>;
const mockedFindMembershipByBooking =
  billingQueries.findMembershipByBooking as jest.MockedFunction<
    typeof billingQueries.findMembershipByBooking
  >;
const mockedRestoreCredit = billingQueries.restoreCredit as jest.MockedFunction<
  typeof billingQueries.restoreCredit
>;
const mockedGetClientName = billingQueries.getClientName as jest.MockedFunction<
  typeof billingQueries.getClientName
>;
const mockedGetClientActiveMembership =
  billingQueries.getClientActiveMembership as jest.MockedFunction<
    typeof billingQueries.getClientActiveMembership
  >;
const mockedDeleteBookingFromCalendar =
  calendarSync.deleteBookingFromCalendar as jest.MockedFunction<
    typeof calendarSync.deleteBookingFromCalendar
  >;
// Phase 22 (OWNR-05/06/07): sbk: session booking approval routing mocks.
const mockedUpdateBookingStatusIfPending =
  queries.updateBookingStatusIfPending as jest.MockedFunction<
    typeof queries.updateBookingStatusIfPending
  >;
const mockedReleaseSessionCapacity =
  sessionManager.releaseSessionCapacity as jest.MockedFunction<
    typeof sessionManager.releaseSessionCapacity
  >;
// Quick task 261102-az0: rbk: batched rebook-group approval routing mock.
// The module is already jest.mock'd wholesale, so this new export is
// automatically mocked — no new jest.mock registration needed.
const mockedFindBookingsByRebookGroupId =
  queries.findBookingsByRebookGroupId as jest.MockedFunction<
    typeof queries.findBookingsByRebookGroupId
  >;
// Phase 27 (COMP-01/COMP-02): consent gate mocks.
const mockedGetOrCreateClientRelationship =
  consentChecker.getOrCreateClientRelationship as jest.MockedFunction<
    typeof consentChecker.getOrCreateClientRelationship
  >;
const mockedUpdateClientConsentGiven = queries.updateClientConsentGiven as jest.MockedFunction<
  typeof queries.updateClientConsentGiven
>;
// Phase 29 (D-10) / Phase 30 (date-first): showBookSessionList service-name enrichment.
const mockedFindServiceById = queries.findServiceById as jest.MockedFunction<
  typeof queries.findServiceById
>;
// Phase 29 (D-10): showClientBookings / showCancelBookingList service-name enrichment.
const mockedListClientBookings = queries.listClientBookings as jest.MockedFunction<
  typeof queries.listClientBookings
>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockBot = { handleUpdate: jest.fn().mockResolvedValue(undefined) };

function makeMessageUpdate(updateId: number, fromId: string | number, text = 'hello') {
  return {
    update_id: updateId,
    message: {
      message_id: 100 + updateId,
      from: { id: fromId, is_bot: false, first_name: 'TestUser' },
      chat: { id: fromId, type: 'private' },
      date: 1234567890,
      text,
    },
  };
}

function makeCallbackQueryUpdate(
  updateId: number,
  fromId: string | number,
  data: string,
  messageId = 500 + updateId
) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cbq-${updateId}`,
      from: { id: fromId, is_bot: false, first_name: 'TestUser' },
      message: { message_id: messageId, chat: { id: fromId, type: 'private' } },
      data,
    },
  };
}

async function postToWebhook(body: object) {
  return request(app)
    .post(`/webhooks/telegram/${WEBHOOK_ID}`)
    .set('Content-Type', 'application/json')
    .set('X-Telegram-Bot-Api-Secret-Token', WEBHOOK_SECRET)
    .send(body);
}

function setupCommonMocks() {
  mockedInsertOrIgnoreTelegramUpdate.mockResolvedValue('inserted');
  mockedMarkTelegramUpdateProcessed.mockResolvedValue(undefined);
  mockedInsertClientBusinessRelationship.mockResolvedValue({
    id: 1,
    businessId: 1,
    clientPhone: CLIENT_TELEGRAM_ID,
    clientName: 'TestUser',
    consentTimestamp: new Date(),
    createdAt: new Date(),
  } as any);
  mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
  mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
  mockedRouteConversationMessage.mockResolvedValue(undefined);
  mockedGetOrCreateBotInstance.mockReturnValue(mockBot as any);
  (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
    (_value: string, callback: () => Promise<unknown>) => callback()
  );
  mockedWithBusinessContext.mockImplementation(
    (_id: unknown, fn: () => Promise<unknown>) => fn()
  );
  // showClientRootMenu — used in Suite B; default resolved
  mockedShowClientRootMenu.mockResolvedValue(undefined);
  // Quick task 260729-rjv: default-resolve the new routed-command handlers.
  mockedShowBookDateList.mockResolvedValue(undefined);
  mockedShowClientBookings.mockResolvedValue(undefined);
  mockedShowCancelBookingList.mockResolvedValue(undefined);
  mockedShowClientBalance.mockResolvedValue(undefined);
  // Quick task 260729-s9c: default-resolve the new owner-side routed-command handlers.
  mockedShowSettingsMenu.mockResolvedValue(undefined);
  mockedShowClassesMenu.mockResolvedValue(undefined);
  mockedShowClientsList.mockResolvedValue(undefined);
  mockedShowTodaysAgenda.mockResolvedValue(undefined);
  mockedShowClientSelection.mockResolvedValue(undefined);
  mockedHandleInviteGeneration.mockResolvedValue(undefined);
  // Phase 27 (COMP-01/COMP-02): default to already-consented so existing
  // Suite B/F /start and callback flows are unaffected by the new gate.
  mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: false, consentGiven: true });
  mockedUpdateClientConsentGiven.mockResolvedValue(undefined);
  // Phase 30 (D-11): default to a comfortably-valid membership (far-future
  // expiry, so the date-cap never trips) so existing booking-flow tests that
  // don't exercise the membership preview itself are unaffected. Tests that
  // specifically cover D-11 override this per-test.
  mockedGetClientActiveMembership.mockResolvedValue({
    packageName: 'Test Pack',
    sessionsRemaining: 99,
    expiresAt: new Date('2030-01-01T00:00:00Z'),
    isUnlimited: false,
  });
}

// ---------------------------------------------------------------------------
// SUITE A: parseCallbackData — pure unit tests (no mocking needed)
// ---------------------------------------------------------------------------

describe('Suite A: parseCallbackData union parsing', () => {
  // cmenu: prefix
  it('cmenu:book → clientMenuAction: book, id undefined', () => {
    const result = parseCallbackData('cmenu:book');
    expect(result).toEqual({ clientMenuAction: 'book', id: undefined });
  });

  it('cmenu:cancel:yes:42 → clientMenuAction: cancel:yes, id: 42', () => {
    const result = parseCallbackData('cmenu:cancel:yes:42');
    expect(result).toEqual({ clientMenuAction: 'cancel:yes', id: 42 });
  });

  it('cmenu:book:confirm:9999 → clientMenuAction: book:confirm, id: 9999', () => {
    const result = parseCallbackData('cmenu:book:confirm:9999');
    expect(result).toEqual({ clientMenuAction: 'book:confirm', id: 9999 });
  });

  it('cmenu:root → clientMenuAction: root, id undefined', () => {
    const result = parseCallbackData('cmenu:root');
    expect(result).toEqual({ clientMenuAction: 'root', id: undefined });
  });

  it('cmenu:balance → clientMenuAction: balance, id undefined', () => {
    const result = parseCallbackData('cmenu:balance');
    expect(result).toEqual({ clientMenuAction: 'balance', id: undefined });
  });

  // Existing arms
  it('approve_1 → BookingCallbackResult', () => {
    const result = parseCallbackData('approve_1');
    expect(result).toEqual({ action: 'approve', bookingId: 1 });
  });

  it('menu:settings → MenuCallbackResult', () => {
    const result = parseCallbackData('menu:settings');
    expect(result).toEqual({ menuAction: 'settings', id: undefined });
  });

  it('slotless:req_approve:5 → SlotlessCallbackResult', () => {
    const result = parseCallbackData('slotless:req_approve:5');
    expect(result).toEqual({ action: 'slotless:req_approve', slotlessRequestId: 5 });
  });

  // Edge cases
  it('cmenu: (empty action) → null', () => {
    const result = parseCallbackData('cmenu:');
    expect(result).toBeNull();
  });

  it('undefined → null', () => {
    const result = parseCallbackData(undefined);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// SUITE B: /start intercept and CMENU-05 free-text routing
// ---------------------------------------------------------------------------

describe('Suite B: /start intercept and CMENU-05 free-text routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupCommonMocks();
    mockedFindBusinessByWebhookId.mockResolvedValue({ ...BASE_BUSINESS });
  });

  it('client sends /start → showClientRootMenu called, routeConversationMessage NOT called', async () => {
    const res = await postToWebhook(makeMessageUpdate(1, CLIENT_TELEGRAM_ID, '/start'));

    expect(res.status).toBe(200);
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
    expect(mockedShowClientRootMenu).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('owner sends /start → showClientRootMenu NOT called (owner branch intercepts first)', async () => {
    // Owner branch calls aiOwnerAgent, not showClientRootMenu
    const aiOwnerAgentMock = jest.requireMock('../../src/onboarding/ai-owner-agent');
    aiOwnerAgentMock.aiOwnerAgent.mockResolvedValue('Γεια σου');

    const res = await postToWebhook(makeMessageUpdate(2, OWNER_TELEGRAM_ID, '/start'));

    expect(res.status).toBe(200);
    expect(mockedShowClientRootMenu).not.toHaveBeenCalled();
  });

  it('CMENU-05: client sends Greek free-text → routeConversationMessage called, showClientRootMenu NOT called', async () => {
    const res = await postToWebhook(
      makeMessageUpdate(3, CLIENT_TELEGRAM_ID, 'Θέλω να κλείσω ραντεβού')
    );

    expect(res.status).toBe(200);
    expect(mockedRouteConversationMessage).toHaveBeenCalledTimes(1);
    expect(mockedShowClientRootMenu).not.toHaveBeenCalled();
  });

  it('CMENU-05: client sends "   /start   " (trimmed) → showClientRootMenu IS called', async () => {
    const res = await postToWebhook(makeMessageUpdate(4, CLIENT_TELEGRAM_ID, '   /start   '));

    expect(res.status).toBe(200);
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  // Quick task 260729-rjv: /book, /mybookings, /cancel, /balance as real,
  // routed text-commands — mirrors the /start intercept tests above.
  it('client sends /book → showBookDateList called, routeConversationMessage NOT called', async () => {
    const res = await postToWebhook(makeMessageUpdate(5, CLIENT_TELEGRAM_ID, '/book'));

    expect(res.status).toBe(200);
    expect(mockedShowBookDateList).toHaveBeenCalledTimes(1);
    expect(mockedShowBookDateList).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('client sends /mybookings → showClientBookings called, routeConversationMessage NOT called', async () => {
    const res = await postToWebhook(makeMessageUpdate(6, CLIENT_TELEGRAM_ID, '/mybookings'));

    expect(res.status).toBe(200);
    expect(mockedShowClientBookings).toHaveBeenCalledTimes(1);
    expect(mockedShowClientBookings).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('client sends /cancel → showCancelBookingList called, routeConversationMessage NOT called', async () => {
    const res = await postToWebhook(makeMessageUpdate(7, CLIENT_TELEGRAM_ID, '/cancel'));

    expect(res.status).toBe(200);
    expect(mockedShowCancelBookingList).toHaveBeenCalledTimes(1);
    expect(mockedShowCancelBookingList).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.objectContaining({ id: 1 }),
      String(CLIENT_TELEGRAM_ID)
    );
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('client sends /balance → showClientBalance called, routeConversationMessage NOT called', async () => {
    const res = await postToWebhook(makeMessageUpdate(8, CLIENT_TELEGRAM_ID, '/balance'));

    expect(res.status).toBe(200);
    expect(mockedShowClientBalance).toHaveBeenCalledTimes(1);
    expect(mockedShowClientBalance).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('owner sends /book → showBookDateList NOT called (owner branch intercepts first)', async () => {
    const aiOwnerAgentMock = jest.requireMock('../../src/onboarding/ai-owner-agent');
    aiOwnerAgentMock.aiOwnerAgent.mockResolvedValue('Γεια σου');

    const res = await postToWebhook(makeMessageUpdate(9, OWNER_TELEGRAM_ID, '/book'));

    expect(res.status).toBe(200);
    expect(mockedShowBookDateList).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// /testrole — hidden dev-only role-override command (not in the command menu)
// ---------------------------------------------------------------------------

describe('/testrole — hidden role-override command', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupCommonMocks();
    mockedFindBusinessByWebhookId.mockResolvedValue({ ...BASE_BUSINESS });
    delete process.env.TEST_ROLE_SECRET;
  });

  afterEach(async () => {
    // Best-effort cleanup so the module-level override Map never leaks a
    // stale entry into a later test regardless of which telegramId this
    // test touched — 'clear' is idempotent on an id with no override.
    if (process.env.TEST_ROLE_SECRET) {
      await postToWebhook(
        makeMessageUpdate(900, CLIENT_TELEGRAM_ID, `/testrole ${process.env.TEST_ROLE_SECRET} clear`)
      );
      await postToWebhook(
        makeMessageUpdate(901, OWNER_TELEGRAM_ID, `/testrole ${process.env.TEST_ROLE_SECRET} clear`)
      );
    }
    delete process.env.TEST_ROLE_SECRET;
  });

  it('TEST_ROLE_SECRET unset → any /testrole attempt is rejected, no routing change', async () => {
    const res = await postToWebhook(makeMessageUpdate(1, CLIENT_TELEGRAM_ID, '/testrole anycode owner'));

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(String(CLIENT_TELEGRAM_ID), '❌ Άκυρη εντολή.');
    // Proves the message was fully intercepted (not passed through to the
    // normal client free-text branch, which would have called this instead).
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('wrong code even with TEST_ROLE_SECRET configured → rejected, no override applied', async () => {
    process.env.TEST_ROLE_SECRET = 'supersecret';

    await postToWebhook(makeMessageUpdate(2, CLIENT_TELEGRAM_ID, '/testrole wrongcode owner'));
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(String(CLIENT_TELEGRAM_ID), '❌ Άκυρη εντολή.');

    await postToWebhook(makeMessageUpdate(3, CLIENT_TELEGRAM_ID, '/start'));
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
  });

  it('correct code, role=owner, sent by a non-owner → subsequent /start routes as owner', async () => {
    process.env.TEST_ROLE_SECRET = 'supersecret';

    const setRes = await postToWebhook(makeMessageUpdate(4, CLIENT_TELEGRAM_ID, '/testrole supersecret owner'));
    expect(setRes.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.stringContaining('owner')
    );

    await postToWebhook(makeMessageUpdate(5, CLIENT_TELEGRAM_ID, '/start'));
    // Routed as owner now — showClientRootMenu (the client-side /start
    // handler) must never fire for this sender while the override is active.
    expect(mockedShowClientRootMenu).not.toHaveBeenCalled();
  });

  it('correct code, role=client, sent by the real owner → subsequent /start routes as client', async () => {
    process.env.TEST_ROLE_SECRET = 'supersecret';

    await postToWebhook(makeMessageUpdate(6, OWNER_TELEGRAM_ID, '/testrole supersecret client'));
    await postToWebhook(makeMessageUpdate(7, OWNER_TELEGRAM_ID, '/start'));

    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
    expect(mockedShowClientRootMenu).toHaveBeenCalledWith(
      String(OWNER_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
  });

  it('"clear" restores normal routing after an override was active', async () => {
    process.env.TEST_ROLE_SECRET = 'supersecret';

    await postToWebhook(makeMessageUpdate(8, CLIENT_TELEGRAM_ID, '/testrole supersecret owner'));
    await postToWebhook(makeMessageUpdate(9, CLIENT_TELEGRAM_ID, '/testrole supersecret clear'));
    await postToWebhook(makeMessageUpdate(10, CLIENT_TELEGRAM_ID, '/start'));

    // Back to normal: this sender is not the real owner, so /start must hit
    // the client branch again.
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// showClientRootMenu — booking button label reflects business.bookingMode (D-03)
//
// Suite B mocks showClientRootMenu itself, so these tests reach the real
// implementation via jest.requireActual (mirroring the module factory above).
// ---------------------------------------------------------------------------

describe('showClientRootMenu: booking button label reflects bookingMode (D-03)', () => {
  const actualClientMenu = jest.requireActual('../../src/telegram/handlers/client-menu');

  beforeEach(() => {
    jest.clearAllMocks();
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
    mockedEditTelegramMessageText.mockResolvedValue(undefined);
  });

  it('renders "Κράτηση μαθήματος" when business.bookingMode === fixed_sessions', async () => {
    await actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, { ...BASE_BUSINESS });

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      expect.any(String),
      expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ text: 'Κράτηση μαθήματος' })]),
      ])
    );
  });

  it('renders "Κράτηση ραντεβού" when business.bookingMode === open_slots', async () => {
    const openSlotsBusiness = { ...BASE_BUSINESS, bookingMode: 'open_slots' };
    await actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, openSlotsBusiness);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      expect.any(String),
      expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ text: 'Κράτηση ραντεβού' })]),
      ])
    );
  });

  it('with a messageId, edits the existing message in place via editTelegramMessageText and does NOT send a new message (261222-ewx Part 2)', async () => {
    await actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, { ...BASE_BUSINESS }, 555);

    expect(mockedEditTelegramMessageText).toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      555,
      expect.any(String),
      expect.any(Array)
    );
    expect(mockedSendTelegramMessageWithKeyboard).not.toHaveBeenCalled();
  });

  it('with no messageId, sends a new message via sendTelegramMessageWithKeyboard and does NOT call editTelegramMessageText (261222-ewx Part 2)', async () => {
    await actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, { ...BASE_BUSINESS });

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalled();
    expect(mockedEditTelegramMessageText).not.toHaveBeenCalled();
  });

  it('when editTelegramMessageText rejects, falls back to sendTelegramMessageWithKeyboard exactly once (261222-ewx Part 2)', async () => {
    mockedEditTelegramMessageText.mockRejectedValueOnce(new Error('boom'));

    await actualClientMenu.showClientRootMenu(CLIENT_TELEGRAM_ID, { ...BASE_BUSINESS }, 555);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// handleClientMenuCallback root case forwards messageId (261222-ewx Part 2)
// ---------------------------------------------------------------------------

describe('handleClientMenuCallback root case forwards messageId (261222-ewx Part 2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedEditTelegramMessageText.mockResolvedValue(undefined);
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
  });

  // handleClientMenuCallback's 'root' case calls this module's own
  // showClientRootMenu directly (a same-module function reference, not
  // routed through the exports object the jest.mock factory above
  // replaces), so the REAL showClientRootMenu body runs here regardless of
  // the file-level mock — exactly like the pre-existing "dispatcher wires
  // ... into showCancelConfirm" test below proves indirectly via real side
  // effects rather than asserting on a same-module mocked function.
  it('dispatching { clientMenuAction: "root" } with a messageId forwards it through to editTelegramMessageText', async () => {
    const result: ClientMenuCallbackResult = { clientMenuAction: 'root' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, CLIENT_TELEGRAM_ID, 777);

    expect(mockedEditTelegramMessageText).toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      777,
      expect.any(String),
      expect.any(Array)
    );
    expect(mockedSendTelegramMessageWithKeyboard).not.toHaveBeenCalled();
  });

  it('dispatching { clientMenuAction: "root" } with no messageId sends a new message instead of editing', async () => {
    const result: ClientMenuCallbackResult = { clientMenuAction: 'root' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, CLIENT_TELEGRAM_ID);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalled();
    expect(mockedEditTelegramMessageText).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SUITE C: Booking flow via handleClientMenuCallback (direct unit tests)
// ---------------------------------------------------------------------------

describe('Suite C: booking flow via handleClientMenuCallback', () => {
  const senderTelegramId = CLIENT_TELEGRAM_ID;
  const instanceId = 7;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
    mockedBookSessionInstance.mockResolvedValue({ status: 'success', bookingId: 42 });
    mockedListSessions.mockResolvedValue([]);
    // Default: enforcement allows
    mockedCheckEnforcementAndGetMembership.mockResolvedValue({
      allowed: true,
      shouldAlert: false,
      membership: { membershipId: 10 } as any,
    });
    // booking-no-approval-notif fix: handleBookSessionExecute wraps its
    // owner-notification send in botTokenStore.run — must invoke the
    // callback for the send to actually happen in tests.
    (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
      (_value: string, callback: () => Promise<unknown>) => callback()
    );
    // Default: no client name on file — owner alert falls back to raw id.
    mockedGetClientName.mockResolvedValue(null);
  });

  it('book:yes — enforcement allows, bookSessionInstance succeeds → Greek pending-request message sent', async () => {
    // Phase 29 (D-06): handleBookSessionExecute resolves session data via
    // the shared, businessId-scoped findSessionInstanceById helper.
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId,
      catalogId: 1,
      sessionDate: '2026-07-27',
      sessionTime: '09:00',
      bookedCount: 0,
      capacity: 5,
      serviceId: 3,
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedCheckEnforcementAndGetMembership).toHaveBeenCalledWith(
      BASE_BUSINESS.id,
      senderTelegramId
    );
    expect(mockedBookSessionInstance).toHaveBeenCalled();
    // Phase 22 (OWNR-05): session bookings are now created pending, not confirmed.
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('Αναμονή')
    );
  });

  it('book:yes — success → owner IS notified with an Έγκριση/Απόρριψη keyboard (Phase 22)', async () => {
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId,
      catalogId: 1,
      sessionDate: '2026-07-27',
      sessionTime: '09:00',
      bookedCount: 0,
      capacity: 5,
      serviceId: 3,
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining('2026-07-27'),
      [
        [
          { text: 'Έγκριση', callback_data: 'sbk:approve:42' },
          { text: 'Απόρριψη', callback_data: 'sbk:reject:42' },
        ],
      ]
    );
  });

  it('book:yes — success, client has a name on file → owner alert shows the resolved name, not the raw id', async () => {
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId,
      catalogId: 1,
      sessionDate: '2026-07-27',
      sessionTime: '09:00',
      bookedCount: 0,
      capacity: 5,
      serviceId: 3,
    } as any);
    mockedGetClientName.mockResolvedValue('Μαρία Παπαδοπούλου');

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedGetClientName).toHaveBeenCalledWith(BASE_BUSINESS.id, senderTelegramId);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining('Μαρία Παπαδοπούλου'),
      expect.anything()
    );
    expect(mockedSendTelegramMessageWithKeyboard).not.toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining(senderTelegramId),
      expect.anything()
    );
  });

  it('book:yes — success, client has NO name on file → owner alert falls back to the raw sender id', async () => {
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId,
      catalogId: 1,
      sessionDate: '2026-07-27',
      sessionTime: '09:00',
      bookedCount: 0,
      capacity: 5,
      serviceId: 3,
    } as any);
    mockedGetClientName.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining(senderTelegramId),
      expect.anything()
    );
  });

  it('book:yes — success, business.ownerTelegramId is null → owner send is skipped (no crash)', async () => {
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId,
      catalogId: 1,
      sessionDate: '2026-07-27',
      sessionTime: '09:00',
      bookedCount: 0,
      capacity: 5,
      serviceId: 3,
    } as any);

    const businessWithoutOwner = { ...BASE_BUSINESS, ownerTelegramId: null };
    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, businessWithoutOwner as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).not.toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.anything(),
      expect.anything()
    );
    // Phase 22 (OWNR-05): session bookings are now created pending, not confirmed.
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('Αναμονή')
    );
  });

  it('book:yes — enforcement blocks → standardised apology sent, sendEscalationToAdmin called, bookSessionInstance NOT called', async () => {
    mockedCheckEnforcementAndGetMembership.mockResolvedValue({
      allowed: false,
      message: 'Για να κάνετε κράτηση, χρειάζεστε ενεργή συνδρομή.',
      shouldAlert: false,
      membership: null,
    });

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    // ESCL-01: standardised apology replaces enforcement-specific message
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      senderTelegramId,
      'Δυστυχώς δεν ήταν δυνατή η κράτησή σας. Ο διαχειριστής ειδοποιήθηκε.'
    );
    expect(mockedBookSessionInstance).not.toHaveBeenCalled();

    // Escalation engine called with membership_expired (no instanceId at enforcement stage)
    const { sendEscalationToAdmin } = require('../../src/telegram/escalation');
    expect(sendEscalationToAdmin).toHaveBeenCalledWith(
      BASE_BUSINESS,
      senderTelegramId,
      'κράτηση μαθήματος',
      'membership_expired'
    );
  });

  it('book:yes — findSessionInstanceById returns null → "Το μάθημα δεν βρέθηκε." sent, bookSessionInstance NOT called (D-06)', async () => {
    mockedFindSessionInstanceById.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:yes', id: instanceId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindSessionInstanceById).toHaveBeenCalledWith(BASE_BUSINESS.id, instanceId);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      senderTelegramId,
      'Το μάθημα δεν βρέθηκε.'
    );
    expect(mockedBookSessionInstance).not.toHaveBeenCalled();
  });

  it('book — business.bookingMode === open_slots → back-button keyboard sent, listSessions NOT called (D-04)', async () => {
    const openSlotsBusiness = { ...BASE_BUSINESS, bookingMode: 'open_slots' };

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
    await handleClientMenuCallback(result, openSlotsBusiness as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('γράψε μου'),
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
    expect(mockedListSessions).not.toHaveBeenCalled();
  });

  it('book — fixed_sessions business → listSessions called with (business.id, 30, true) (Phase 30: date-first)', async () => {
    mockedListSessions.mockResolvedValue([]);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedListSessions).toHaveBeenCalledWith(BASE_BUSINESS.id, 30, true);
  });

  it('book — renders a week-per-row calendar grid with one pickable day per distinct available date', async () => {
    mockedListSessions.mockResolvedValue([
      {
        instanceId: 101,
        catalogId: 1,
        sessionDate: '2026-08-01',
        sessionTime: '09:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 3,
      },
      {
        instanceId: 102,
        catalogId: 1,
        sessionDate: '2026-08-01',
        sessionTime: '11:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 3,
      },
      {
        instanceId: 103,
        catalogId: 2,
        sessionDate: '2026-08-03',
        sessionTime: '10:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 4,
      },
    ] as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('Επίλεξε ημέρα'),
      // Week-per-row calendar grid (7 buttons per row, Monday first); 1st of month labelled D/M
      expect.arrayContaining([
        expect.arrayContaining([{ text: '1/8', callback_data: 'cmenu:book:date:20260801' }]),
        expect.arrayContaining([{ text: '3', callback_data: 'cmenu:book:date:20260803' }]),
      ])
    );
  });

  it('book — no available sessions in the 30-day window → "no availability" message + back button', async () => {
    mockedListSessions.mockResolvedValue([]);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Δεν υπάρχουν διαθέσιμα μαθήματα για τις επόμενες 30 ημέρες.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
  });

  // Phase 30 (D-11): membership preview + expiry-date cap on the booking flow.
  describe('book — membership preview and expiry-date cap (D-11)', () => {
    it('block policy + no membership → refuses outright with renew message, listSessions NOT called', async () => {
      mockedGetClientActiveMembership.mockResolvedValue(null);

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

      expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
        senderTelegramId,
        'Για να κάνετε κράτηση, χρειάζεστε ενεργή συνδρομή. Επικοινωνήστε με τον διαχειριστή για ανανέωση.',
        [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
      );
      expect(mockedListSessions).not.toHaveBeenCalled();
    });

    it('block policy + exhausted membership (sessionsRemaining=0) → same refusal as no membership (CR-04)', async () => {
      mockedGetClientActiveMembership.mockResolvedValue({
        packageName: 'Test Pack',
        sessionsRemaining: 0,
        expiresAt: new Date('2030-01-01T00:00:00Z'),
        isUnlimited: false,
      });

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

      expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
        senderTelegramId,
        'Για να κάνετε κράτηση, χρειάζεστε ενεργή συνδρομή. Επικοινωνήστε με τον διαχειριστή για ανανέωση.',
        [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
      );
      expect(mockedListSessions).not.toHaveBeenCalled();
    });

    it('flag/allow policy + no membership → dates still shown, warning banner sent, listSessions IS called', async () => {
      const allowBusiness = { ...BASE_BUSINESS, enforcementPolicy: 'allow' };
      mockedGetClientActiveMembership.mockResolvedValue(null);
      mockedListSessions.mockResolvedValue([
        { instanceId: 1, catalogId: 1, sessionDate: '2026-08-01', sessionTime: '09:00', bookedCount: 0, capacity: 5, serviceId: 3 },
      ] as any);

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, allowBusiness as any, senderTelegramId);

      expect(mockedListSessions).toHaveBeenCalled();
      expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
        senderTelegramId,
        expect.stringContaining('Δεν έχεις ενεργή συνδρομή'),
        expect.arrayContaining([
          expect.arrayContaining([{ text: '1/8', callback_data: 'cmenu:book:date:20260801' }]),
        ])
      );
    });

    it('valid limited membership → banner shows remaining count + expiry date', async () => {
      const expiresAt = new Date('2030-06-15T00:00:00Z');
      mockedGetClientActiveMembership.mockResolvedValue({
        packageName: 'Test Pack',
        sessionsRemaining: 4,
        expiresAt,
        isUnlimited: false,
      });
      mockedListSessions.mockResolvedValue([
        { instanceId: 1, catalogId: 1, sessionDate: '2026-08-01', sessionTime: '09:00', bookedCount: 0, capacity: 5, serviceId: 3 },
      ] as any);

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

      expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
        senderTelegramId,
        expect.stringContaining(`Έχεις 4 διαθέσιμα μαθήματα (ισχύουν έως ${formatExpiryDateGreek(expiresAt)})`),
        expect.anything()
      );
    });

    it('valid unlimited membership → banner reads "απεριόριστες συνεδρίες"', async () => {
      const expiresAt = new Date('2030-06-15T00:00:00Z');
      mockedGetClientActiveMembership.mockResolvedValue({
        packageName: 'Unlimited Pack',
        sessionsRemaining: null,
        expiresAt,
        isUnlimited: true,
      });
      mockedListSessions.mockResolvedValue([
        { instanceId: 1, catalogId: 1, sessionDate: '2026-08-01', sessionTime: '09:00', bookedCount: 0, capacity: 5, serviceId: 3 },
      ] as any);

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

      expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
        senderTelegramId,
        expect.stringContaining(`Έχεις απεριόριστες συνεδρίες (ισχύουν έως ${formatExpiryDateGreek(expiresAt)})`),
        expect.anything()
      );
    });

    it('dates beyond membership expiry are excluded from the date list', async () => {
      mockedGetClientActiveMembership.mockResolvedValue({
        packageName: 'Test Pack',
        sessionsRemaining: 5,
        expiresAt: new Date('2026-08-02T23:59:59+03:00'),
        isUnlimited: false,
      });
      mockedListSessions.mockResolvedValue([
        { instanceId: 1, catalogId: 1, sessionDate: '2026-08-01', sessionTime: '09:00', bookedCount: 0, capacity: 5, serviceId: 3 },
        { instanceId: 2, catalogId: 1, sessionDate: '2026-08-05', sessionTime: '09:00', bookedCount: 0, capacity: 5, serviceId: 3 },
      ] as any);

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

      const kbCalls = (mockedSendTelegramMessageWithKeyboard as jest.Mock).mock.calls;
      const keyboard = kbCalls[kbCalls.length - 1][2];
      const dateButtons = keyboard.flat().map((b: any) => b.callback_data);
      expect(dateButtons).toContain('cmenu:book:date:20260801');
      expect(dateButtons).not.toContain('cmenu:book:date:20260805');
    });

    it('all available dates fall beyond membership expiry → renewal-specific empty message, not the generic one', async () => {
      mockedGetClientActiveMembership.mockResolvedValue({
        packageName: 'Test Pack',
        sessionsRemaining: 5,
        expiresAt: new Date('2026-07-31T23:59:59+03:00'),
        isUnlimited: false,
      });
      mockedListSessions.mockResolvedValue([
        { instanceId: 1, catalogId: 1, sessionDate: '2026-08-05', sessionTime: '09:00', bookedCount: 0, capacity: 5, serviceId: 3 },
      ] as any);

      const result: ClientMenuCallbackResult = { clientMenuAction: 'book' };
      await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

      expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
        senderTelegramId,
        expect.stringContaining('εντός της συνδρομής σου'),
        [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
      );
    });
  });

  it('book:date — business.bookingMode === open_slots → back-button keyboard sent, listSessions NOT called (D-04)', async () => {
    const openSlotsBusiness = { ...BASE_BUSINESS, bookingMode: 'open_slots' };

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:date', id: 20260801 };
    await handleClientMenuCallback(result, openSlotsBusiness as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('γράψε μου'),
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
    expect(mockedListSessions).not.toHaveBeenCalled();
  });

  it('book:date — available sessions for the chosen date render with the resolved service name alongside time (D-10)', async () => {
    mockedListSessions.mockResolvedValue([
      {
        instanceId: 101,
        catalogId: 1,
        sessionDate: '2026-08-01',
        sessionTime: '09:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 3,
      },
    ] as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Yoga',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:date', id: 20260801 };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).toHaveBeenCalledWith(BASE_BUSINESS.id, 3);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Επίλεξε μάθημα:',
      expect.arrayContaining([
        [{ text: 'Yoga - 09:00', callback_data: 'cmenu:book:confirm:101' }],
      ])
    );
  });

  it('book:date — sessions on other dates are filtered out', async () => {
    mockedListSessions.mockResolvedValue([
      {
        instanceId: 102,
        catalogId: 2,
        sessionDate: '2026-08-02',
        sessionTime: '10:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 999,
      },
    ] as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:date', id: 20260801 };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Δεν υπάρχουν πλέον διαθέσιμα μαθήματα για αυτή την ημερομηνία.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:book' }]]
    );
  });

  it('book:date — a serviceId with no matching service falls back to "(άγνωστη υπηρεσία)" (D-10)', async () => {
    mockedListSessions.mockResolvedValue([
      {
        instanceId: 102,
        catalogId: 2,
        sessionDate: '2026-08-02',
        sessionTime: '10:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 999,
      },
    ] as any);
    mockedFindServiceById.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:date', id: 20260802 };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Επίλεξε μάθημα:',
      expect.arrayContaining([
        [
          {
            text: '(άγνωστη υπηρεσία) - 10:00',
            callback_data: 'cmenu:book:confirm:102',
          },
        ],
      ])
    );
  });

  it('book:date — 2 available sessions on the same date sharing one serviceId result in exactly 1 findServiceById call (batching)', async () => {
    mockedListSessions.mockResolvedValue([
      {
        instanceId: 103,
        catalogId: 1,
        sessionDate: '2026-08-01',
        sessionTime: '09:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 3,
      },
      {
        instanceId: 104,
        catalogId: 1,
        sessionDate: '2026-08-01',
        sessionTime: '11:00',
        bookedCount: 0,
        capacity: 5,
        serviceId: 3,
      },
    ] as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Yoga',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'book:date', id: 20260801 };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// showClientBookings / showCancelBookingList — service name enrichment (D-10)
// ---------------------------------------------------------------------------

describe('showClientBookings / showCancelBookingList — service name enrichment (D-10)', () => {
  const senderTelegramId = CLIENT_TELEGRAM_ID;

  const BASE_BOOKING_FOR_LIST = {
    id: 1,
    businessId: BASE_BUSINESS.id,
    clientPhone: CLIENT_TELEGRAM_ID,
    serviceId: 3,
    sessionInstanceId: null,
    calendarDate: '2099-12-31',
    calendarTime: '10:00',
    bookingStatus: 'confirmed',
    requestId: 'req-list-1',
    ownerTelegramMessageId: null,
    rescheduledFromBookingId: null,
    calendarSyncStatus: 'pending',
    googleCalendarEventId: null,
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    createdAt: new Date(),
    expiresAt: null,
  };

  const makeBooking = (overrides: Partial<typeof BASE_BOOKING_FOR_LIST>) => ({
    ...BASE_BOOKING_FOR_LIST,
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
  });

  it('showClientBookings — text includes the resolved service name alongside date/time (D-10)', async () => {
    mockedListClientBookings.mockResolvedValue([
      makeBooking({ id: 1, serviceId: 3, calendarDate: '2099-12-31', calendarTime: '10:00' }),
    ] as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Yoga',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'bookings' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).toHaveBeenCalledWith(BASE_BUSINESS.id, 3);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('Yoga - 2099-12-31 10:00'),
      expect.anything()
    );
  });

  it('showClientBookings — unresolved serviceId falls back to "(άγνωστη υπηρεσία)" (D-10)', async () => {
    mockedListClientBookings.mockResolvedValue([
      makeBooking({ id: 1, serviceId: 999, calendarDate: '2099-12-31', calendarTime: '10:00' }),
    ] as any);
    mockedFindServiceById.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'bookings' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('(άγνωστη υπηρεσία) - 2099-12-31 10:00'),
      expect.anything()
    );
  });

  it('showCancelBookingList — button labels include the resolved service name alongside date/time (D-10)', async () => {
    mockedListClientBookings.mockResolvedValue([
      makeBooking({ id: 5, serviceId: 3, calendarDate: '2099-11-01', calendarTime: '09:00' }),
    ] as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Pilates',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.any(String),
      expect.arrayContaining([
        [{ text: 'Pilates - 2099-11-01 09:00', callback_data: 'cmenu:cancel:confirm:5' }],
      ])
    );
  });

  it('showCancelBookingList — unresolved serviceId falls back to "(άγνωστη υπηρεσία)" (D-10)', async () => {
    mockedListClientBookings.mockResolvedValue([
      makeBooking({ id: 6, serviceId: 777, calendarDate: '2099-11-02', calendarTime: '11:00' }),
    ] as any);
    mockedFindServiceById.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.any(String),
      expect.arrayContaining([
        [
          {
            text: '(άγνωστη υπηρεσία) - 2099-11-02 11:00',
            callback_data: 'cmenu:cancel:confirm:6',
          },
        ],
      ])
    );
  });

  it('showCancelBookingList — 2 bookings sharing one serviceId result in exactly 1 findServiceById call (batching, D-10)', async () => {
    mockedListClientBookings.mockResolvedValue([
      makeBooking({ id: 7, serviceId: 3, calendarDate: '2099-11-03', calendarTime: '09:00' }),
      makeBooking({ id: 8, serviceId: 3, calendarDate: '2099-11-04', calendarTime: '10:00' }),
    ] as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Pilates',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).toHaveBeenCalledTimes(1);
  });

  it('showClientBookings passes excludePastToday=true to listClientBookings (261222-ewx Part 1)', async () => {
    mockedListClientBookings.mockResolvedValue([]);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'bookings' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedListClientBookings).toHaveBeenCalledWith(BASE_BUSINESS.id, senderTelegramId, true);
  });

  it('showCancelBookingList passes excludePastToday=true to listClientBookings (261222-ewx Part 1)', async () => {
    mockedListClientBookings.mockResolvedValue([]);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedListClientBookings).toHaveBeenCalledWith(BASE_BUSINESS.id, senderTelegramId, true);
  });
});

// ---------------------------------------------------------------------------
// showCancelConfirm — ownership guard + real date/service context (D-09, T-29-05)
// ---------------------------------------------------------------------------

describe('showCancelConfirm — ownership guard + real date/service context (D-09, T-29-05)', () => {
  const senderTelegramId = CLIENT_TELEGRAM_ID;
  const bookingId = 99;

  const BASE_CONFIRM_BOOKING = {
    id: bookingId,
    businessId: BASE_BUSINESS.id,
    clientPhone: CLIENT_TELEGRAM_ID,
    serviceId: 3,
    sessionInstanceId: null,
    calendarDate: '2099-12-31',
    calendarTime: '10:00',
    bookingStatus: 'confirmed',
    requestId: 'req-confirm-1',
    ownerTelegramMessageId: null,
    rescheduledFromBookingId: null,
    calendarSyncStatus: 'pending',
    googleCalendarEventId: null,
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    createdAt: new Date(),
    expiresAt: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
  });

  it('owner (senderTelegramId matches clientPhone) → prompt includes real date, time, and resolved service name', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(BASE_CONFIRM_BOOKING as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Yoga',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:confirm', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).toHaveBeenCalledWith(BASE_BUSINESS.id, 3);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('Yoga'),
      expect.anything()
    );
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('2099-12-31'),
      expect.anything()
    );
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('10:00'),
      expect.anything()
    );
  });

  it('T-29-05: booking belongs to a different clientPhone → generic "Κράτηση δεν βρέθηκε." + back-menu keyboard sent, findServiceById NEVER called', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue({
      ...BASE_CONFIRM_BOOKING,
      clientPhone: 'someone-else',
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:confirm', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Κράτηση δεν βρέθηκε.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
  });

  it('T-29-05: booking does not exist (findBookingByIdUnscoped returns null) → identical generic message/keyboard as the wrong-owner case (anti-enumeration)', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:confirm', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindServiceById).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Κράτηση δεν βρέθηκε.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
  });

  it("dispatcher's 'cancel:confirm' case wires (chatId, business, chatId, bookingId) into showCancelConfirm", async () => {
    // Verified indirectly: findBookingByIdUnscoped is called with the dispatched
    // bookingId, and the ownership check passes when senderTelegramId (=== chatId
    // for private Telegram chats) matches the booking's clientPhone, and
    // findServiceById is called with the dispatched business.id — proving all
    // 4 args (chatId, business, chatId-as-senderTelegramId, bookingId) reached
    // showCancelConfirm exactly as the dispatcher call site passes them.
    mockedFindBookingByIdUnscoped.mockResolvedValue(BASE_CONFIRM_BOOKING as any);
    mockedFindServiceById.mockResolvedValue({
      id: 3,
      businessId: BASE_BUSINESS.id,
      name: 'Yoga',
      durationMin: 60,
      price: null,
      createdAt: new Date(),
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:confirm', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedFindBookingByIdUnscoped).toHaveBeenCalledWith(bookingId);
    expect(mockedFindServiceById).toHaveBeenCalledWith(BASE_BUSINESS.id, 3);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('Yoga'),
      expect.anything()
    );
  });
});

// ---------------------------------------------------------------------------
// SUITE D: Cancel flow via handleClientMenuCallback (direct unit tests)
// ---------------------------------------------------------------------------

describe('Suite D: cancel flow via handleClientMenuCallback', () => {
  const senderTelegramId = CLIENT_TELEGRAM_ID;
  const bookingId = 99;

  const BASE_BOOKING = {
    id: bookingId,
    businessId: BASE_BUSINESS.id,
    clientPhone: CLIENT_TELEGRAM_ID,
    serviceId: 1,
    sessionInstanceId: null,
    calendarDate: '2099-12-31',
    calendarTime: '10:00',
    bookingStatus: 'confirmed',
    requestId: 'req-1',
    ownerTelegramMessageId: null,
    rescheduledFromBookingId: null,
    calendarSyncStatus: 'pending',
    googleCalendarEventId: null,
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    createdAt: new Date(),
    expiresAt: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
    mockedFindBookingByIdUnscoped.mockResolvedValue(BASE_BOOKING as any);
    mockedUpdateBookingStatus.mockResolvedValue(undefined);
    mockedFindMembershipByBooking.mockResolvedValue(null);
    mockedRestoreCredit.mockResolvedValue(undefined as any);
    mockedDeleteBookingFromCalendar.mockResolvedValue(true);
    (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
      (_value: string, callback: () => Promise<unknown>) => callback()
    );
    // Default: no client name on file — owner alert falls back to raw phone/id.
    mockedGetClientName.mockResolvedValue(null);
  });

  it('cancel:yes — happy path: ownership match, outside cutoff → updateBookingStatus called', async () => {
    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedUpdateBookingStatus).toHaveBeenCalledWith(bookingId, 'cancelled');
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('ακυρώθηκε')
    );
  });

  it('cancel:yes — client has a name on file → owner alert shows the resolved name, not the raw phone', async () => {
    mockedGetClientName.mockResolvedValue('Γιάννης Παπαδόπουλος');

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedGetClientName).toHaveBeenCalledWith(BASE_BUSINESS.id, BASE_BOOKING.clientPhone);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining('Γιάννης Παπαδόπουλος')
    );
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining(BASE_BOOKING.clientPhone)
    );
  });

  it('cancel:yes — client has NO name on file → owner alert falls back to the raw phone/id', async () => {
    mockedGetClientName.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      OWNER_TELEGRAM_ID,
      expect.stringContaining(BASE_BOOKING.clientPhone)
    );
  });

  it('cancel:yes — credit restore: findMembershipByBooking returns membershipId → restoreCredit called', async () => {
    mockedFindMembershipByBooking.mockResolvedValue(55);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedRestoreCredit).toHaveBeenCalledWith(
      55,
      bookingId,
      `booking:${bookingId}:credit`
    );
  });

  it('cancel:yes — no membership: findMembershipByBooking returns null → restoreCredit NOT called', async () => {
    mockedFindMembershipByBooking.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedRestoreCredit).not.toHaveBeenCalled();
  });

  it('cancel:yes — booking-not-found early-return (D-05.2): updateBookingStatus NOT called, back-menu keyboard sent', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(null);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Κράτηση δεν βρέθηκε.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
  });

  it('cancel:yes — ownership guard early-return (D-05.2, WR-01/T-29-05): wrong clientPhone → updateBookingStatus NOT called, byte-identical generic "not found" message sent (anti-enumeration, matches showCancelConfirm)', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue({
      ...BASE_BOOKING,
      clientPhone: 'someone-else',
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Κράτηση δεν βρέθηκε.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
  });

  it('cancel:yes — wrong-status early-return (D-05.2): booking already cancelled → updateBookingStatus NOT called, back-menu keyboard sent', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue({
      ...BASE_BOOKING,
      bookingStatus: 'cancelled',
    } as any);

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Αυτή η κράτηση δεν μπορεί να ακυρωθεί.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
  });

  it('cancel:yes — cutoff guard: cutoff enabled, session 1 hour away, cutoffHours=2 → cancel blocked', async () => {
    // Set session time 1 hour from now (well within a 2h cutoff)
    const oneHourFromNow = new Date(Date.now() + 60 * 60 * 1000);
    // Use a fixed far-future date but trick hoursUntilSession by using a real
    // past date/time that is already in the past relative to now.
    // Strategy: booking in the past → hours will be negative → < cutoffHours
    const pastBooking = {
      ...BASE_BOOKING,
      calendarDate: '2000-01-01',
      calendarTime: '00:00',
    };
    mockedFindBookingByIdUnscoped.mockResolvedValue(pastBooking as any);

    const cutoffBusiness = {
      ...BASE_BUSINESS,
      cancellationCutoffEnabled: true,
      cancellationCutoffHours: 2,
    };

    const result: ClientMenuCallbackResult = { clientMenuAction: 'cancel:yes', id: bookingId };
    await handleClientMenuCallback(result, cutoffBusiness as any, senderTelegramId);

    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      senderTelegramId,
      expect.stringContaining('2')
    );
    void oneHourFromNow; // suppress unused warning
  });
});

// ---------------------------------------------------------------------------
// handleClientMenuCallback default case — back-menu keyboard (D-05.1, T-29-08)
// ---------------------------------------------------------------------------

describe('handleClientMenuCallback default case — back-menu keyboard (D-05.1, T-29-08)', () => {
  const senderTelegramId = CLIENT_TELEGRAM_ID;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
  });

  it('unrecognized clientMenuAction → "Άγνωστη ενέργεια." sent with a back-menu keyboard (not a text-only dead end)', async () => {
    const result: ClientMenuCallbackResult = { clientMenuAction: 'nonexistent-action' };
    await handleClientMenuCallback(result, BASE_BUSINESS as any, senderTelegramId);

    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      senderTelegramId,
      'Άγνωστη ενέργεια.',
      [[{ text: '« Πίσω', callback_data: 'cmenu:root' }]]
    );
    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SUITE E: Existing parseCallbackData arms (billing, renewal)
// ---------------------------------------------------------------------------

describe('Suite E: existing parseCallbackData arms', () => {
  it('billing:client:1 → BillingCallbackResult with action billing:client', () => {
    const result = parseCallbackData('billing:client:1');
    expect(result).toEqual({
      action: 'billing:client',
      firstId: 1,
      optionalSecondId: undefined,
    });
  });

  it('renewal:approve:99 → RenewalCallbackResult with businessId 99', () => {
    const result = parseCallbackData('renewal:approve:99');
    expect(result).toEqual({
      action: 'renewal:approve',
      businessId: 99,
    });
  });
});

// ---------------------------------------------------------------------------
// SUITE F: sbk: session booking approval routing (Phase 22, OWNR-05/06/07)
// ---------------------------------------------------------------------------

describe('Suite F: sbk: session booking approval routing', () => {
  it('sbk:approve:42 → SessionBookingCallbackResult { sbkAction: approve, bookingId: 42 }', () => {
    const result = parseCallbackData('sbk:approve:42');
    expect(result).toEqual({ sbkAction: 'approve', bookingId: 42 });
  });

  it('sbk:reject:42 → SessionBookingCallbackResult { sbkAction: reject, bookingId: 42 }', () => {
    const result = parseCallbackData('sbk:reject:42');
    expect(result).toEqual({ sbkAction: 'reject', bookingId: 42 });
  });

  const SESSION_BOOKING = {
    id: 5,
    businessId: BASE_BUSINESS.id,
    clientPhone: CLIENT_TELEGRAM_ID,
    serviceId: 1,
    sessionInstanceId: null as number | null,
    calendarDate: '2099-12-31',
    calendarTime: '10:00',
    bookingStatus: 'pending_owner_approval',
    requestId: 'req-sbk-5',
    ownerTelegramMessageId: 555,
    rescheduledFromBookingId: null,
    calendarSyncStatus: 'pending',
    googleCalendarEventId: null,
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    createdAt: new Date(),
    expiresAt: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    setupCommonMocks();
    mockedFindBusinessByWebhookId.mockResolvedValue({ ...BASE_BUSINESS });
    mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING } as any);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'confirmed' } as any);
    mockedFindMembershipByBooking.mockResolvedValue(null);
    mockedRestoreCredit.mockResolvedValue(undefined as any);
    mockedReleaseSessionCapacity.mockResolvedValue(undefined as any);
  });

  it('owner taps Έγκριση → updateBookingStatusIfPending called with (5, "confirmed")', async () => {
    const res = await postToWebhook(
      makeCallbackQueryUpdate(10, OWNER_TELEGRAM_ID, 'sbk:approve:5')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(5, 'confirmed');
  });

  it('T-22-01 ownership guard: non-owner tap → updateBookingStatusIfPending NOT called', async () => {
    const res = await postToWebhook(
      makeCallbackQueryUpdate(11, 'not-the-owner-999', 'sbk:approve:5')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).not.toHaveBeenCalled();
  });

  it('T-22-02 cross-tenant guard: booking belongs to a different business → updateBookingStatusIfPending NOT called', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue({
      ...SESSION_BOOKING,
      businessId: BASE_BUSINESS.id + 999,
    } as any);

    const res = await postToWebhook(
      makeCallbackQueryUpdate(12, OWNER_TELEGRAM_ID, 'sbk:approve:5')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).not.toHaveBeenCalled();
  });

  it('owner taps Απόρριψη on a session booking → releaseSessionCapacity + findMembershipByBooking/restoreCredit called', async () => {
    const rejectedSessionBooking = {
      ...SESSION_BOOKING,
      id: 6,
      sessionInstanceId: 77,
      bookingStatus: 'rejected',
    };
    mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, id: 6, sessionInstanceId: 77 } as any);
    mockedUpdateBookingStatusIfPending.mockResolvedValue(rejectedSessionBooking as any);
    mockedFindMembershipByBooking.mockResolvedValue(33);

    const res = await postToWebhook(
      makeCallbackQueryUpdate(13, OWNER_TELEGRAM_ID, 'sbk:reject:6')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(6, 'rejected');
    expect(mockedReleaseSessionCapacity).toHaveBeenCalledWith(77);
    expect(mockedFindMembershipByBooking).toHaveBeenCalledWith(6);
    expect(mockedRestoreCredit).toHaveBeenCalledWith(33, 6, 'booking:6:credit');
  });

  it('T-22-03 double-tap idempotency: updateBookingStatusIfPending returns null → no capacity release, no crash', async () => {
    mockedUpdateBookingStatusIfPending.mockResolvedValue(null);

    const res = await postToWebhook(
      makeCallbackQueryUpdate(14, OWNER_TELEGRAM_ID, 'sbk:reject:5')
    );

    expect(res.status).toBe(200);
    expect(mockedReleaseSessionCapacity).not.toHaveBeenCalled();
    expect(mockedRestoreCredit).not.toHaveBeenCalled();
  });

  // Quick task 260908-dwj: status-aware CAS-miss messaging — 4 status
  // branches x 2 actions (approve/reject), covering the fresh post-CAS-miss
  // findBookingByIdUnscoped re-read that drives resolveSbkCasFailureMessage.
  describe('260908-dwj: status-aware CAS-miss messaging', () => {
    it('approve — CAS miss, current status "expired" → expired-specific message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'expired' } as any);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(20, OWNER_TELEGRAM_ID, 'sbk:approve:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
        OWNER_TELEGRAM_ID,
        'Η κράτηση έληξε αυτόματα (πέρασαν 2 ώρες χωρίς απάντηση). Ζητήστε από τον πελάτη να κάνει νέα κράτηση.'
      );
      expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
      expect(mockedReleaseSessionCapacity).not.toHaveBeenCalled();
    });

    it('approve — CAS miss, current status "confirmed" → already-approved message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'confirmed' } as any);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(21, OWNER_TELEGRAM_ID, 'sbk:approve:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(OWNER_TELEGRAM_ID, 'Η κράτηση έχει ήδη εγκριθεί.');
    });

    it('approve — CAS miss, current status "cancelled" → already-rejected message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'cancelled' } as any);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(22, OWNER_TELEGRAM_ID, 'sbk:approve:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(OWNER_TELEGRAM_ID, 'Η κράτηση έχει ήδη απορριφθεί.');
    });

    it('approve — CAS miss, post-CAS re-read resolves null (row gone) → generic not-found message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped
        .mockResolvedValueOnce({ ...SESSION_BOOKING } as any)
        .mockResolvedValueOnce(null);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(23, OWNER_TELEGRAM_ID, 'sbk:approve:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
        OWNER_TELEGRAM_ID,
        'Η κράτηση δεν βρέθηκε ή έχει ήδη επεξεργαστεί.'
      );
    });

    it('reject — CAS miss, current status "expired" → expired-specific message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'expired' } as any);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(24, OWNER_TELEGRAM_ID, 'sbk:reject:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
        OWNER_TELEGRAM_ID,
        'Η κράτηση έληξε αυτόματα (πέρασαν 2 ώρες χωρίς απάντηση). Ζητήστε από τον πελάτη να κάνει νέα κράτηση.'
      );
    });

    it('reject — CAS miss, current status "confirmed" → already-approved message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'confirmed' } as any);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(25, OWNER_TELEGRAM_ID, 'sbk:reject:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(OWNER_TELEGRAM_ID, 'Η κράτηση έχει ήδη εγκριθεί.');
    });

    it('reject — CAS miss, current status "rejected" → already-rejected message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped.mockResolvedValue({ ...SESSION_BOOKING, bookingStatus: 'rejected' } as any);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(26, OWNER_TELEGRAM_ID, 'sbk:reject:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(OWNER_TELEGRAM_ID, 'Η κράτηση έχει ήδη απορριφθεί.');
    });

    it('reject — CAS miss, post-CAS re-read resolves null (row gone) → generic not-found message', async () => {
      mockedUpdateBookingStatusIfPending.mockResolvedValue(null);
      mockedFindBookingByIdUnscoped
        .mockResolvedValueOnce({ ...SESSION_BOOKING } as any)
        .mockResolvedValueOnce(null);

      const res = await postToWebhook(
        makeCallbackQueryUpdate(27, OWNER_TELEGRAM_ID, 'sbk:reject:5')
      );

      expect(res.status).toBe(200);
      expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
        OWNER_TELEGRAM_ID,
        'Η κράτηση δεν βρέθηκε ή έχει ήδη επεξεργαστεί.'
      );
    });
  });

  // Phase 26 (CONF-02/D-03): sbk:approve cascade-cancels the superseded
  // (rescheduledFromBookingId) booking.
  it('owner taps Έγκριση on a rescheduled booking → cascade-cancels the old booking and best-effort deletes its calendar event', async () => {
    const OLD_BOOKING_ID = 4;
    const oldBooking = { ...SESSION_BOOKING, id: OLD_BOOKING_ID, bookingStatus: 'confirmed' };
    const newBookingBeforeApprove = { ...SESSION_BOOKING, id: 5, rescheduledFromBookingId: OLD_BOOKING_ID };
    const newBookingAfterApprove = {
      ...newBookingBeforeApprove,
      bookingStatus: 'confirmed',
    };

    // findBookingByIdUnscoped is called twice in this flow: once for the
    // T-22-02 ownership guard on the NEW booking (sbk.bookingId=5), and once
    // for the cascade's own lookup of the OLD booking (rescheduledFromBookingId=4).
    mockedFindBookingByIdUnscoped.mockImplementation(async (bookingId: number) => {
      if (bookingId === OLD_BOOKING_ID) return oldBooking as any;
      return newBookingBeforeApprove as any;
    });
    mockedUpdateBookingStatusIfPending.mockResolvedValue(newBookingAfterApprove as any);
    mockedDeleteBookingFromCalendar.mockResolvedValue(true as any);

    const res = await postToWebhook(
      makeCallbackQueryUpdate(15, OWNER_TELEGRAM_ID, 'sbk:approve:5')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatus).toHaveBeenCalledWith(OLD_BOOKING_ID, 'cancelled');
    expect(mockedDeleteBookingFromCalendar).toHaveBeenCalledWith(oldBooking, expect.objectContaining({ id: BASE_BUSINESS.id }));
  });

  it('owner taps Έγκριση on a non-rescheduled booking (rescheduledFromBookingId=null) → updateBookingStatus is never called for a cascade', async () => {
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...SESSION_BOOKING,
      bookingStatus: 'confirmed',
      rescheduledFromBookingId: null,
    } as any);

    const res = await postToWebhook(
      makeCallbackQueryUpdate(16, OWNER_TELEGRAM_ID, 'sbk:approve:5')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SUITE H: rbk: batched rebook-group approval routing (quick 261102-az0)
// ---------------------------------------------------------------------------

describe('Suite H: rbk: batched rebook-group approval routing', () => {
  it('rbk:approve:5 → RebookGroupCallbackResult { rbkAction: approve, rebookGroupId: 5 }', () => {
    const result = parseCallbackData('rbk:approve:5');
    expect(result).toEqual({ rbkAction: 'approve', rebookGroupId: 5 });
  });

  it('rbk:reject:5 → RebookGroupCallbackResult { rbkAction: reject, rebookGroupId: 5 }', () => {
    const result = parseCallbackData('rbk:reject:5');
    expect(result).toEqual({ rbkAction: 'reject', rebookGroupId: 5 });
  });

  const REBOOK_BOOKING_BASE = {
    businessId: BASE_BUSINESS.id,
    clientPhone: CLIENT_TELEGRAM_ID,
    serviceId: 1,
    calendarDate: '2026-12-31',
    calendarTime: '10:00',
    bookingStatus: 'pending_owner_approval',
    requestId: 'req-rbk',
    ownerTelegramMessageId: 777,
    rescheduledFromBookingId: null,
    rebookGroupId: 101,
    calendarSyncStatus: 'pending',
    googleCalendarEventId: null,
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    createdAt: new Date(),
    expiresAt: null,
  };

  const REBOOK_GROUP_BOOKINGS = [
    { ...REBOOK_BOOKING_BASE, id: 101, sessionInstanceId: 201 },
    { ...REBOOK_BOOKING_BASE, id: 102, sessionInstanceId: 202 },
    { ...REBOOK_BOOKING_BASE, id: 103, sessionInstanceId: 203 },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    setupCommonMocks();
    mockedFindBusinessByWebhookId.mockResolvedValue({ ...BASE_BUSINESS });
    mockedFindBookingsByRebookGroupId.mockResolvedValue(REBOOK_GROUP_BOOKINGS as any);
    mockedUpdateBookingStatusIfPending.mockImplementation(async (bookingId: number, newStatus: string) => {
      const match = REBOOK_GROUP_BOOKINGS.find((b) => b.id === bookingId);
      if (!match) return null;
      return { ...match, bookingStatus: newStatus } as any;
    });
    mockedFindMembershipByBooking.mockResolvedValue(null);
    mockedRestoreCredit.mockResolvedValue(undefined as any);
    mockedReleaseSessionCapacity.mockResolvedValue(undefined as any);
  });

  it('owner taps rbk:approve on a 3-booking group, all pending → updateBookingStatusIfPending called once per booking with "confirmed"; ONE aggregate message', async () => {
    const res = await postToWebhook(makeCallbackQueryUpdate(30, OWNER_TELEGRAM_ID, 'rbk:approve:101'));

    expect(res.status).toBe(200);
    expect(mockedFindBookingsByRebookGroupId).toHaveBeenCalledWith(BASE_BUSINESS.id, 101);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledTimes(3);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(101, 'confirmed');
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(102, 'confirmed');
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(103, 'confirmed');
    // ONE aggregate message, not 3 separate ones.
    const ownerMessages = mockedSendTelegramMessage.mock.calls.filter(([to]) => to === OWNER_TELEGRAM_ID);
    expect(ownerMessages).toHaveLength(1);
    expect(ownerMessages[0][1]).toBe('Κράτηση ομάδας: 3 από 3 εγκρίθηκαν.');
  });

  it('owner taps rbk:reject on a 3-booking group → releaseSessionCapacity once per booking with a sessionInstanceId, credit restore per the existing rules, ONE aggregate message', async () => {
    mockedFindMembershipByBooking.mockResolvedValue(33);

    const res = await postToWebhook(makeCallbackQueryUpdate(31, OWNER_TELEGRAM_ID, 'rbk:reject:101'));

    expect(res.status).toBe(200);
    expect(mockedReleaseSessionCapacity).toHaveBeenCalledTimes(3);
    expect(mockedReleaseSessionCapacity).toHaveBeenCalledWith(201);
    expect(mockedReleaseSessionCapacity).toHaveBeenCalledWith(202);
    expect(mockedReleaseSessionCapacity).toHaveBeenCalledWith(203);
    expect(mockedFindMembershipByBooking).toHaveBeenCalledTimes(3);
    expect(mockedRestoreCredit).toHaveBeenCalledTimes(3);
    const ownerMessages = mockedSendTelegramMessage.mock.calls.filter(([to]) => to === OWNER_TELEGRAM_ID);
    expect(ownerMessages).toHaveLength(1);
    expect(ownerMessages[0][1]).toBe('Κράτηση ομάδας: 3 από 3 απορρίφθηκαν.');
  });

  it('partial-success: one of 3 bookings already resolved (CAS miss) reports "2 από 3", and the other 2 still process fully', async () => {
    mockedUpdateBookingStatusIfPending.mockImplementation(async (bookingId: number, newStatus: string) => {
      if (bookingId === 102) return null; // already resolved — CAS miss
      const match = REBOOK_GROUP_BOOKINGS.find((b) => b.id === bookingId);
      if (!match) return null;
      return { ...match, bookingStatus: newStatus } as any;
    });
    mockedFindBookingByIdUnscoped.mockResolvedValue({
      ...REBOOK_BOOKING_BASE,
      id: 102,
      bookingStatus: 'confirmed',
    } as any);

    const res = await postToWebhook(makeCallbackQueryUpdate(32, OWNER_TELEGRAM_ID, 'rbk:approve:101'));

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(101, 'confirmed');
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(102, 'confirmed');
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(103, 'confirmed');
    const ownerMessages = mockedSendTelegramMessage.mock.calls.filter(([to]) => to === OWNER_TELEGRAM_ID);
    expect(ownerMessages).toHaveLength(1);
    expect(ownerMessages[0][1]).toBe('Κράτηση ομάδας: 2 από 3 εγκρίθηκαν.');
  });

  it('non-owner tap on rbk:approve/reject never calls findBookingsByRebookGroupId', async () => {
    const resApprove = await postToWebhook(
      makeCallbackQueryUpdate(33, 'not-the-owner-999', 'rbk:approve:101')
    );
    expect(resApprove.status).toBe(200);
    expect(mockedFindBookingsByRebookGroupId).not.toHaveBeenCalled();

    const resReject = await postToWebhook(
      makeCallbackQueryUpdate(34, 'not-the-owner-999', 'rbk:reject:101')
    );
    expect(resReject.status).toBe(200);
    expect(mockedFindBookingsByRebookGroupId).not.toHaveBeenCalled();
  });

  it('findBookingsByRebookGroupId returning [] sends the "group not found" message and calls no mutation function', async () => {
    mockedFindBookingsByRebookGroupId.mockResolvedValue([]);

    const res = await postToWebhook(makeCallbackQueryUpdate(35, OWNER_TELEGRAM_ID, 'rbk:approve:999'));

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(OWNER_TELEGRAM_ID, 'Η ομάδα κρατήσεων δεν βρέθηκε.');
    expect(mockedUpdateBookingStatusIfPending).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SUITE G: Phase 27 (COMP-01/COMP-02) — client consent gate
// ---------------------------------------------------------------------------

describe('Suite G: client consent gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupCommonMocks();
    mockedFindBusinessByWebhookId.mockResolvedValue({ ...BASE_BUSINESS });
  });

  it('parseCallbackData("consent:yes") → { consentAction: "yes" }', () => {
    expect(parseCallbackData('consent:yes')).toEqual({ consentAction: 'yes' });
  });

  it('parseCallbackData("consent:no") → { consentAction: "no" }', () => {
    expect(parseCallbackData('consent:no')).toEqual({ consentAction: 'no' });
  });

  it('/start with consentGiven=false → consent prompt+keyboard sent, showClientRootMenu NOT called', async () => {
    mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: true, consentGiven: false });

    const res = await postToWebhook(makeMessageUpdate(20, CLIENT_TELEGRAM_ID, '/start'));

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      CONSENT_PROMPT_GREEK_TEMPLATE(BASE_BUSINESS),
      CONSENT_KEYBOARD
    );
    expect(mockedShowClientRootMenu).not.toHaveBeenCalled();
  });

  it('/start with consentGiven=true → showClientRootMenu called, consent prompt NOT sent (unchanged behavior)', async () => {
    mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: false, consentGiven: true });

    const res = await postToWebhook(makeMessageUpdate(21, CLIENT_TELEGRAM_ID, '/start'));

    expect(res.status).toBe(200);
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
    expect(mockedSendTelegramMessageWithKeyboard).not.toHaveBeenCalled();
  });

  it('consent:yes callback → updateClientConsentGiven(business.id, senderTelegramId, true) called, then showClientRootMenu called', async () => {
    const res = await postToWebhook(
      makeCallbackQueryUpdate(22, CLIENT_TELEGRAM_ID, 'consent:yes')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateClientConsentGiven).toHaveBeenCalledWith(
      BASE_BUSINESS.id,
      String(CLIENT_TELEGRAM_ID),
      true
    );
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
  });

  it('consent:no callback → updateClientConsentGiven NOT called, decline-ack sent, showClientRootMenu NOT called', async () => {
    const res = await postToWebhook(
      makeCallbackQueryUpdate(23, CLIENT_TELEGRAM_ID, 'consent:no')
    );

    expect(res.status).toBe(200);
    expect(mockedUpdateClientConsentGiven).not.toHaveBeenCalled();
    expect(mockedShowClientRootMenu).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      expect.stringContaining('Εντάξει')
    );
  });

  // Quick task 260729-rjv: representative of the shared consent-gate logic
  // in dispatchClientCommand — /book only, mirroring the /start test above.
  it('/book with consentGiven=false → consent prompt+keyboard sent, showBookDateList NOT called', async () => {
    mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: true, consentGiven: false });

    const res = await postToWebhook(makeMessageUpdate(24, CLIENT_TELEGRAM_ID, '/book'));

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      String(CLIENT_TELEGRAM_ID),
      CONSENT_PROMPT_GREEK_TEMPLATE(BASE_BUSINESS),
      CONSENT_KEYBOARD
    );
    expect(mockedShowBookDateList).not.toHaveBeenCalled();
  });

  // Regression coverage (261205-k13, R4): proves the Telegram send
  // (showClientRootMenu) in the /start branch runs with no open transaction,
  // and that markTelegramUpdateProcessed runs strictly after it (its own
  // trailing short transaction), not wrapping it.
  it('261205-k13: /start → showClientRootMenu runs with no transaction open', async () => {
    let txOpen = false;
    mockedWithBusinessContext.mockImplementation(async (_id, fn) => {
      txOpen = true;
      try {
        return await fn();
      } finally {
        txOpen = false;
      }
    });
    mockedShowClientRootMenu.mockImplementation(async () => {
      expect(txOpen).toBe(false);
    });

    const res = await postToWebhook(makeMessageUpdate(25, CLIENT_TELEGRAM_ID, '/start'));

    expect(res.status).toBe(200);
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
  });

  it('261205-k13: /start → markTelegramUpdateProcessed is called exactly once, strictly after showClientRootMenu', async () => {
    const res = await postToWebhook(makeMessageUpdate(26, CLIENT_TELEGRAM_ID, '/start'));

    expect(res.status).toBe(200);
    expect(mockedShowClientRootMenu).toHaveBeenCalledTimes(1);
    expect(mockedMarkTelegramUpdateProcessed).toHaveBeenCalledTimes(1);
    const showClientRootMenuOrder = mockedShowClientRootMenu.mock.invocationCallOrder[0];
    const markProcessedOrder = mockedMarkTelegramUpdateProcessed.mock.invocationCallOrder[0];
    expect(markProcessedOrder).toBeGreaterThan(showClientRootMenuOrder);
  });
});

// ---------------------------------------------------------------------------
// SUITE H: owner native-menu routed commands (quick 260729-s9c)
// ---------------------------------------------------------------------------

describe('Suite H: owner native-menu routed commands (quick 260729-s9c)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupCommonMocks();
    mockedFindBusinessByWebhookId.mockResolvedValue({ ...BASE_BUSINESS });
  });

  it('owner sends /settings → showSettingsMenu called', async () => {
    const res = await postToWebhook(makeMessageUpdate(30, OWNER_TELEGRAM_ID, '/settings'));

    expect(res.status).toBe(200);
    expect(mockedShowSettingsMenu).toHaveBeenCalledTimes(1);
    expect(mockedShowSettingsMenu).toHaveBeenCalledWith(
      String(OWNER_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
  });

  it('owner sends /classes → showClassesMenu called', async () => {
    const res = await postToWebhook(makeMessageUpdate(31, OWNER_TELEGRAM_ID, '/classes'));

    expect(res.status).toBe(200);
    expect(mockedShowClassesMenu).toHaveBeenCalledTimes(1);
    expect(mockedShowClassesMenu).toHaveBeenCalledWith(
      String(OWNER_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
  });

  it('owner sends /clients → showClientsList called', async () => {
    const res = await postToWebhook(makeMessageUpdate(32, OWNER_TELEGRAM_ID, '/clients'));

    expect(res.status).toBe(200);
    expect(mockedShowClientsList).toHaveBeenCalledTimes(1);
    expect(mockedShowClientsList).toHaveBeenCalledWith(
      String(OWNER_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
  });

  it('owner sends /agenda → showTodaysAgenda called', async () => {
    const res = await postToWebhook(makeMessageUpdate(33, OWNER_TELEGRAM_ID, '/agenda'));

    expect(res.status).toBe(200);
    expect(mockedShowTodaysAgenda).toHaveBeenCalledTimes(1);
    expect(mockedShowTodaysAgenda).toHaveBeenCalledWith(
      String(OWNER_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
  });

  it('owner sends /payment → showClientSelection called with (businessId, chatId)', async () => {
    const res = await postToWebhook(makeMessageUpdate(34, OWNER_TELEGRAM_ID, '/payment'));

    expect(res.status).toBe(200);
    expect(mockedShowClientSelection).toHaveBeenCalledTimes(1);
    expect(mockedShowClientSelection).toHaveBeenCalledWith(
      BASE_BUSINESS.id,
      String(OWNER_TELEGRAM_ID)
    );
  });

  it('owner sends /invite → handleInviteGeneration called', async () => {
    const res = await postToWebhook(makeMessageUpdate(35, OWNER_TELEGRAM_ID, '/invite'));

    expect(res.status).toBe(200);
    expect(mockedHandleInviteGeneration).toHaveBeenCalledTimes(1);
    expect(mockedHandleInviteGeneration).toHaveBeenCalledWith(
      String(OWNER_TELEGRAM_ID),
      expect.objectContaining({ id: 1 })
    );
  });

  it('non-owner client sends /settings → showSettingsMenu NOT called, falls through to routeConversationMessage', async () => {
    const res = await postToWebhook(makeMessageUpdate(36, CLIENT_TELEGRAM_ID, '/settings'));

    expect(res.status).toBe(200);
    expect(mockedShowSettingsMenu).not.toHaveBeenCalled();
    expect(mockedRouteConversationMessage).toHaveBeenCalledTimes(1);
  });
});
