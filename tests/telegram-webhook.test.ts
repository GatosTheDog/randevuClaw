// qrcode/sharp are not installed in this checkout; the invite generator is irrelevant here.
jest.mock('../src/invites/generator', () => ({ sendBusinessInvite: jest.fn() }));

import request from 'supertest';
import app from '../src/server';
import * as queries from '../src/database/queries';
import * as telegramClient from '../src/telegram/client';
import * as router from '../src/conversation/router';
import * as calendarSync from '../src/calendar/sync';
import * as calendarIcs from '../src/calendar/ics';
import * as registryModule from '../src/telegram/registry';
import * as billingQueries from '../src/billing/queries';
import * as aiOwnerAgentModule from '../src/onboarding/ai-owner-agent';
import * as sessionManager from '../src/session/manager';
import { parseCallbackData, buildClientDisplayName } from '../src/webhooks/telegram';
import { pendingReplies } from '../src/telegram/handlers/pending-reply';
import { BACK_MENU_LABELS } from '../src/utils/greek-messages';

jest.mock('../src/database/queries');
jest.mock('../src/telegram/client');
jest.mock('../src/conversation/router');
jest.mock('../src/calendar/sync');
jest.mock('../src/calendar/ics');
// Phase 4: mock registry to prevent real Telegraf bot from making network calls
// (bot.handleUpdate calls getMe on the Telegram API which fails in test env)
jest.mock('../src/telegram/registry');
// Phase 8: mock billing queries so findMembershipByBooking/restoreCredit do not reach real DB
jest.mock('../src/billing/queries');
// DIAG-01: only used by the owner-branch diagnostic test below — every other
// test in this file already routes through the client or onboarding branches.
jest.mock('../src/onboarding/ai-owner-agent');
// WR-02 (29-REVIEW.md): mock session/manager so escl:approve tests exercise
// findSessionInstanceById/bookSessionInstance as controllable seams rather
// than reaching a real DB. Previously unmocked in this file, which is why
// the T-29-06 escl:approve refactor shipped with zero behavioral coverage.
jest.mock('../src/session/manager');

// Phase 4: per-bot secret — hardcoded test constant (ONB-04: TEST_BOT_* removed from jest.setup.ts)
const SECRET = 'test-bot-1-webhook-secret';

const KNOWN_BUSINESS = {
  id: 1,
  name: 'Pilates Athens',
  slug: 'pilates-athens',
  phoneNumberId: null,
  ownerTelegramId: '999999999',
  googleRefreshToken: null,
  agendaSentDate: null,
  // Phase 4 per-bot fields — hardcoded test constants (ONB-04: TEST_BOT_* removed from jest.setup.ts)
  botToken: 'test-bot-1-token',
  webhookId: 'test-webhook-id-1',
  webhookSecret: 'test-bot-1-webhook-secret',
  enforcementPolicy: 'allow',
  bookingMode: 'open_slots',
  allowMultiBooking: false,
  cancellationCutoffEnabled: false,
  cancellationCutoffHours: 0,
  slotlessRequestsEnabled: false,
  lastSessionThresholdEnabled: false,
  lastSessionThresholdCount: 0,
  onboardingCompleted: true,
  createdAt: new Date(),
};

// Second test bot — hardcoded test constants (ONB-04: TEST_BOT_* removed from jest.setup.ts) (BOT-02)
const KNOWN_BUSINESS_2 = {
  id: 2,
  name: 'Hair Salon Athens',
  slug: 'hair-salon-athens',
  phoneNumberId: null,
  ownerTelegramId: '999999999',
  googleRefreshToken: null,
  agendaSentDate: null,
  botToken: 'test-bot-2-token',
  webhookId: 'test-webhook-id-2',
  webhookSecret: 'test-bot-2-webhook-secret',
  enforcementPolicy: 'allow',
  bookingMode: 'open_slots',
  allowMultiBooking: false,
  cancellationCutoffEnabled: false,
  cancellationCutoffHours: 0,
  slotlessRequestsEnabled: false,
  lastSessionThresholdEnabled: false,
  lastSessionThresholdCount: 0,
  onboardingCompleted: true,
  createdAt: new Date(),
};

const mockedFindBusinessBySlug = queries.findBusinessBySlug as jest.MockedFunction<
  typeof queries.findBusinessBySlug
>;
const mockedInsertOrIgnoreTelegramUpdate = queries.insertOrIgnoreTelegramUpdate as jest.MockedFunction<
  typeof queries.insertOrIgnoreTelegramUpdate
>;
const mockedMarkTelegramUpdateProcessed = queries.markTelegramUpdateProcessed as jest.MockedFunction<
  typeof queries.markTelegramUpdateProcessed
>;
const mockedSendTelegramMessage = telegramClient.sendTelegramMessage as jest.MockedFunction<
  typeof telegramClient.sendTelegramMessage
>;
const mockedSendTelegramMessageWithKeyboard = telegramClient.sendTelegramMessageWithKeyboard as jest.MockedFunction<
  typeof telegramClient.sendTelegramMessageWithKeyboard
>;
const mockedRouteConversationMessage = router.routeConversationMessage as jest.MockedFunction<
  typeof router.routeConversationMessage
>;
const mockedFindBookingByIdUnscoped = queries.findBookingByIdUnscoped as jest.MockedFunction<
  typeof queries.findBookingByIdUnscoped
>;
const mockedFindBusinessById = queries.findBusinessById as jest.MockedFunction<
  typeof queries.findBusinessById
>;
const mockedUpdateBookingStatus = queries.updateBookingStatus as jest.MockedFunction<
  typeof queries.updateBookingStatus
>;
const mockedUpdateBookingStatusIfPending = queries.updateBookingStatusIfPending as jest.MockedFunction<
  typeof queries.updateBookingStatusIfPending
>;
const mockedFindServiceById = queries.findServiceById as jest.MockedFunction<
  typeof queries.findServiceById
>;
const mockedAnswerCallbackQuery = telegramClient.answerCallbackQuery as jest.MockedFunction<
  typeof telegramClient.answerCallbackQuery
>;
const mockedEditTelegramMessageReplyMarkup = telegramClient.editTelegramMessageReplyMarkup as jest.MockedFunction<
  typeof telegramClient.editTelegramMessageReplyMarkup
>;
const mockedSyncBookingToCalendar = calendarSync.syncBookingToCalendar as jest.MockedFunction<
  typeof calendarSync.syncBookingToCalendar
>;
const mockedDeleteBookingFromCalendar = calendarSync.deleteBookingFromCalendar as jest.MockedFunction<
  typeof calendarSync.deleteBookingFromCalendar
>;
const mockedSendBookingConfirmationIcs = calendarIcs.sendBookingConfirmationIcs as jest.MockedFunction<
  typeof calendarIcs.sendBookingConfirmationIcs
>;
// Phase 4: per-bot routing mocks (D-04, BOT-02)
const mockedFindBusinessByWebhookId = queries.findBusinessByWebhookId as jest.MockedFunction<
  typeof queries.findBusinessByWebhookId
>;
const mockedWithBusinessContext = queries.withBusinessContext as jest.MockedFunction<
  typeof queries.withBusinessContext
>;
// Phase 4: registry mock — prevents real Telegraf bot from calling Telegram API during tests
const mockedGetOrCreateBotInstance = registryModule.getOrCreateBotInstance as jest.MockedFunction<
  typeof registryModule.getOrCreateBotInstance
>;
// Mock Telegraf bot that does nothing in handleUpdate (no real API calls)
const mockBot = { handleUpdate: jest.fn().mockResolvedValue(undefined) };
// Phase 8: billing query mocks — prevent real DB calls in cancel/reject credit restore paths
const mockedFindMembershipByBooking = billingQueries.findMembershipByBooking as jest.MockedFunction<
  typeof billingQueries.findMembershipByBooking
>;
const mockedRestoreCredit = billingQueries.restoreCredit as jest.MockedFunction<
  typeof billingQueries.restoreCredit
>;
const mockedAiOwnerAgent = aiOwnerAgentModule.aiOwnerAgent as jest.MockedFunction<
  typeof aiOwnerAgentModule.aiOwnerAgent
>;
const mockedHandleOwnerToolConfirmCallback =
  aiOwnerAgentModule.handleOwnerToolConfirmCallback as jest.MockedFunction<
    typeof aiOwnerAgentModule.handleOwnerToolConfirmCallback
  >;
// WR-02 (29-REVIEW.md): escl:approve execution-path mocks.
const mockedFindSessionInstanceById = sessionManager.findSessionInstanceById as jest.MockedFunction<
  typeof sessionManager.findSessionInstanceById
>;
const mockedBookSessionInstance = sessionManager.bookSessionInstance as jest.MockedFunction<
  typeof sessionManager.bookSessionInstance
>;

function makeMessageUpdate(updateId: number, text: string, fromId = 111222333) {
  return {
    update_id: updateId,
    message: {
      message_id: 500 + updateId,
      from: { id: fromId, is_bot: false, first_name: 'Test' },
      chat: { id: fromId, type: 'private' },
      date: 1234567890,
      text,
    },
  };
}

// WR-03 regression: a real Telegram photo/sticker/voice message has no
// `text` field at all (not an empty string) — handleFoundBusiness receives
// it as update.message.text ?? ''.
function makePhotoMessageUpdate(updateId: number, fromId = 111222333) {
  return {
    update_id: updateId,
    message: {
      message_id: 500 + updateId,
      from: { id: fromId, is_bot: false, first_name: 'Test' },
      chat: { id: fromId, type: 'private' },
      date: 1234567890,
      photo: [{ file_id: 'AgACAgIAAxkBAAtest', width: 100, height: 100 }],
    },
  };
}

function makeCallbackQueryUpdate(
  updateId: number,
  fromId: number | string = 111222333,
  data = 'approve_7'
) {
  return {
    update_id: updateId,
    callback_query: {
      id: 'cbq-1',
      from: { id: fromId, is_bot: false, first_name: 'Owner' },
      message: { message_id: 42, chat: { id: fromId, type: 'private' } },
      data,
    },
  };
}

// Phase 4: postWebhook now routes to /:webhookId (D-04).
// `secret` uses `null` (not `undefined`) as the "omit the header" sentinel:
// a default parameter is only substituted when the caller omits the argument
// or passes `undefined` explicitly, so passing `undefined` here would
// silently fall back to SECRET instead of testing the missing-header case.
async function postWebhook(
  webhookId: string = 'test-webhook-id-1',
  body: object,
  secret: string | null = SECRET
) {
  const req = request(app)
    .post(`/webhooks/telegram/${webhookId}`)
    .set('Content-Type', 'application/json');
  if (secret !== null) req.set('X-Telegram-Bot-Api-Secret-Token', secret);
  return req.send(body);
}

describe('POST /webhooks/telegram/:webhookId', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValue('inserted');
    mockedMarkTelegramUpdateProcessed.mockResolvedValue(undefined);
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedRouteConversationMessage.mockResolvedValue(undefined);
    // Phase 4: per-bot routing defaults (BOT-02, D-04)
    mockedFindBusinessByWebhookId.mockResolvedValue(KNOWN_BUSINESS);
    // Telegraf registry: return mock bot so handleUpdate is a no-op (no real API calls)
    mockedGetOrCreateBotInstance.mockReturnValue(mockBot as any);
    // botTokenStore.run must call through so inner handler logic executes
    (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
      (_value: string, callback: () => Promise<unknown>) => callback()
    );
    // withBusinessContext must call through so RLS-wrapped inner logic executes
    mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());
    // Phase 8: safe defaults — no membership deduction row exists for existing test bookings
    mockedFindMembershipByBooking.mockResolvedValue(null);
    mockedRestoreCredit.mockResolvedValue(undefined);
  });

  it('Test 1: recognized business code -> 200 + routeConversationMessage called with the channel adapter, not a direct reply', async () => {
    mockedFindBusinessBySlug.mockResolvedValue(KNOWN_BUSINESS);

    const res = await postWebhook('test-webhook-id-1', makeMessageUpdate(1, 'pilates-athens'));

    expect(res.status).toBe(200);
    expect(mockedRouteConversationMessage).toHaveBeenCalledTimes(1);
    const [business, senderId, messageText, channel] = mockedRouteConversationMessage.mock.calls[0];
    expect(business).toEqual(KNOWN_BUSINESS);
    expect(senderId).toBe('111222333');
    expect(messageText).toBe('pilates-athens');
    expect(channel.sendMessage).toBe(mockedSendTelegramMessage);
    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
    expect(mockedMarkTelegramUpdateProcessed).toHaveBeenCalledWith('1', 1);
  });

  it('Test 2: unknown webhookId -> 404, no sendTelegramMessage, no routeConversationMessage (BOT-02)', async () => {
    mockedFindBusinessByWebhookId.mockResolvedValueOnce(null);

    const res = await postWebhook('unknown-webhook-id', makeMessageUpdate(2, 'some-text'));

    expect(res.status).toBe(404);
    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('Test 3: duplicate update_id -> routeConversationMessage called exactly once, not twice', async () => {
    mockedFindBusinessBySlug.mockResolvedValue(KNOWN_BUSINESS);

    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValueOnce('inserted');
    await postWebhook('test-webhook-id-1', makeMessageUpdate(3, 'pilates-athens'));

    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValueOnce('ignored');
    await postWebhook('test-webhook-id-1', makeMessageUpdate(3, 'pilates-athens'));

    expect(mockedRouteConversationMessage).toHaveBeenCalledTimes(1);
  });

  it('Test 4: missing/wrong secret token -> 401, neither sendTelegramMessage nor routeConversationMessage called', async () => {
    mockedFindBusinessBySlug.mockResolvedValue(KNOWN_BUSINESS);

    const resMissing = await postWebhook('test-webhook-id-1', makeMessageUpdate(4, 'pilates-athens'), null);
    expect(resMissing.status).toBe(401);

    const resWrong = await postWebhook('test-webhook-id-1', makeMessageUpdate(5, 'pilates-athens'), 'wrong-secret');
    expect(resWrong.status).toBe(401);

    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
  });

  it('Test 6: callback_query update -> 200, no reply, no AI routing, still deduped by update_id', async () => {
    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(7));

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
    expect(mockedRouteConversationMessage).not.toHaveBeenCalled();
    // Phase 4: business.id is now known from webhookId lookup (not null as in old global-token flow)
    expect(mockedInsertOrIgnoreTelegramUpdate).toHaveBeenCalledWith(
      '7',
      1,
      '111222333',
      'callback_query'
    );
  });

  it('Test: two distinct webhookIds each resolve to their own business, both return 200 (BOT-02)', async () => {
    mockedFindBusinessByWebhookId
      .mockResolvedValueOnce(KNOWN_BUSINESS)
      .mockResolvedValueOnce(KNOWN_BUSINESS_2);

    const res1 = await postWebhook('test-webhook-id-1', makeMessageUpdate(10, 'any-text'), 'test-bot-1-webhook-secret');
    const res2 = await postWebhook('test-webhook-id-2', makeMessageUpdate(11, 'any-text'), 'test-bot-2-webhook-secret');

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(mockedFindBusinessByWebhookId).toHaveBeenCalledTimes(2);
    expect(mockedFindBusinessByWebhookId).toHaveBeenNthCalledWith(1, 'test-webhook-id-1');
    expect(mockedFindBusinessByWebhookId).toHaveBeenNthCalledWith(2, 'test-webhook-id-2');
  });

  it('Test: valid webhookSecret returns 200; invalid or missing returns 401 (BOT-03, D-06)', async () => {
    const correctSecret = 'correct-32-char-secret-here-xx';
    mockedFindBusinessByWebhookId.mockResolvedValue({
      ...KNOWN_BUSINESS,
      webhookSecret: correctSecret,
    });

    const resValid = await postWebhook('test-webhook-id-1', makeMessageUpdate(20, 'some-text'), correctSecret);
    expect(resValid.status).toBe(200);

    const resInvalid = await postWebhook('test-webhook-id-1', makeMessageUpdate(21, 'some-text'), 'wrong-secret');
    expect(resInvalid.status).toBe(401);

    const resMissing = await postWebhook('test-webhook-id-1', makeMessageUpdate(22, 'some-text'), null);
    expect(resMissing.status).toBe(401);
  });

  it('DIAG-01: client-conversation branch failure sends the unchanged client fallback AND one owner diagnostic containing updateId', async () => {
    mockedFindBusinessByWebhookId.mockResolvedValue(KNOWN_BUSINESS);
    mockedRouteConversationMessage.mockRejectedValueOnce(new Error('routing exploded'));

    // Default fromId (111222333) differs from KNOWN_BUSINESS.ownerTelegramId (999999999),
    // so this update is on the client-conversation branch.
    const res = await postWebhook('test-webhook-id-1', makeMessageUpdate(30, 'γεια'));

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledTimes(2);
    expect(mockedSendTelegramMessage).toHaveBeenNthCalledWith(
      1,
      '111222333',
      'Παρουσιάστηκε πρόβλημα. Δοκιμάστε ξανά σε λίγο.'
    );
    const [ownerChatId, diagnosticText] = mockedSendTelegramMessage.mock.calls[1];
    expect(ownerChatId).toBe(KNOWN_BUSINESS.ownerTelegramId);
    expect(diagnosticText).toContain('30');
  });

  it('DIAG-01: owner-branch failure sends exactly one message total (the direct fallback), no second diagnostic', async () => {
    const onboardedBusiness = { ...KNOWN_BUSINESS, onboardingCompleted: true };
    mockedFindBusinessByWebhookId.mockResolvedValue(onboardedBusiness);
    mockedAiOwnerAgent.mockRejectedValueOnce(new Error('owner agent exploded'));

    // fromId matches the business's own ownerTelegramId -> owner branch.
    const res = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(31, 'κάτι', Number(onboardedBusiness.ownerTelegramId))
    );

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledTimes(1);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      onboardedBusiness.ownerTelegramId,
      'Παρουσιάστηκε πρόβλημα. Δοκιμάστε ξανά σε λίγο.'
    );
  });
});

describe('parseCallbackData', () => {
  it('Test 4: parses valid approve/reject data, returns null for malformed/unknown-action/undefined/empty', () => {
    expect(parseCallbackData('approve_42')).toEqual({ action: 'approve', bookingId: 42 });
    expect(parseCallbackData('reject_7')).toEqual({ action: 'reject', bookingId: 7 });
    expect(parseCallbackData('approve_abc')).toBeNull();
    expect(parseCallbackData('delete_42')).toBeNull();
    expect(parseCallbackData(undefined)).toBeNull();
    expect(parseCallbackData('')).toBeNull();
  });

  // Phase 26 (CONF-01): otc:<action>:<id>[:<secondId>]:<yes|no>
  it('Test 26-01: parses a "svc_del"-shaped otc: callback (no secondId)', () => {
    expect(parseCallbackData('otc:svc_del:5:yes')).toEqual({
      otcAction: 'svc_del',
      id: 5,
      secondId: undefined,
      confirmed: true,
    });
  });

  it('Test 26-02: parses an "assign"-shaped otc: callback (with secondId), abort variant', () => {
    expect(parseCallbackData('otc:assign:7:123456789:no')).toEqual({
      otcAction: 'assign',
      id: 7,
      secondId: 123456789,
      confirmed: false,
    });
  });

  it('Test 26-03: returns null for a malformed otc: callback (unknown action)', () => {
    expect(parseCallbackData('otc:unknown_action:5:yes')).toBeNull();
  });
});

describe('buildClientDisplayName (D-04/D-07, quick 261205-fei)', () => {
  test('returns "First Last" when both first_name and last_name are present and non-blank', () => {
    expect(buildClientDisplayName({ id: 1, first_name: 'Maria', last_name: 'Papadopoulou' })).toBe(
      'Maria Papadopoulou'
    );
  });

  test('returns just the first name when last_name is absent', () => {
    expect(buildClientDisplayName({ id: 1, first_name: 'Maria' })).toBe('Maria');
  });

  test('returns just the first name when last_name is blank/whitespace-only (no trailing space)', () => {
    expect(buildClientDisplayName({ id: 1, first_name: 'Maria', last_name: '   ' })).toBe('Maria');
  });

  test('returns "@username" when first_name is absent but username is present', () => {
    expect(buildClientDisplayName({ id: 1, username: 'maria_p' })).toBe('@maria_p');
  });

  test('returns undefined when first_name, last_name, and username are all absent (never the string "undefined")', () => {
    expect(buildClientDisplayName({ id: 1 })).toBeUndefined();
  });

  test('never produces a trailing space when last_name is present but whitespace-only after trim', () => {
    const result = buildClientDisplayName({ id: 1, first_name: 'Maria', last_name: '   ' });
    expect(result).toBe('Maria');
    expect(result).not.toBe('Maria ');
  });
});

describe('POST /webhooks/telegram/:webhookId — otc: owner confirm/abort routing (CONF-01)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValue('inserted');
    mockedAnswerCallbackQuery.mockResolvedValue(undefined);
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedEditTelegramMessageReplyMarkup.mockResolvedValue(undefined);
    mockedFindBusinessByWebhookId.mockResolvedValue(KNOWN_BUSINESS);
    mockedGetOrCreateBotInstance.mockReturnValue(mockBot as any);
    mockedHandleOwnerToolConfirmCallback.mockResolvedValue(undefined);
  });

  it('Test 26-04: owner tap routes through handleOwnerToolConfirmCallback exactly once, clears the keyboard', async () => {
    const res = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(200, Number(KNOWN_BUSINESS.ownerTelegramId), 'otc:svc_del:5:yes')
    );

    expect(res.status).toBe(200);
    expect(mockedHandleOwnerToolConfirmCallback).toHaveBeenCalledTimes(1);
    expect(mockedHandleOwnerToolConfirmCallback).toHaveBeenCalledWith(
      { otcAction: 'svc_del', id: 5, secondId: undefined, confirmed: true },
      KNOWN_BUSINESS,
      String(KNOWN_BUSINESS.ownerTelegramId)
    );
    expect(mockedEditTelegramMessageReplyMarkup).toHaveBeenCalledWith(
      String(KNOWN_BUSINESS.ownerTelegramId),
      42,
      []
    );
  });

  it('Test 26-05: a tap from a non-owner sender is ignored — handleOwnerToolConfirmCallback is never called', async () => {
    const res = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(201, 555000111, 'otc:svc_del:5:yes')
    );

    expect(res.status).toBe(200);
    expect(mockedHandleOwnerToolConfirmCallback).not.toHaveBeenCalled();
  });
});

describe('POST /webhooks/telegram/:webhookId — callback_query owner approval (Plan 02-05)', () => {
  const PENDING_BOOKING = {
    id: 42,
    businessId: 1,
    clientPhone: 'c1',
    serviceId: 3,
    calendarDate: '2026-07-10',
    calendarTime: '10:00',
    bookingStatus: 'pending_owner_approval',
    requestId: 'req-42',
    ownerTelegramMessageId: 555,
    rescheduledFromBookingId: null,
    rebookGroupId: null,
    calendarSyncStatus: 'pending',
    googleCalendarEventId: null,
    calendarSyncRetryCount: 0,
    reminder24hSentAt: null,
    reminder1hSentAt: null,
    sessionInstanceId: null,
    createdAt: new Date(),
    expiresAt: new Date(),
  };

  const OWNER_BUSINESS = {
    id: 1,
    name: 'Pilates Athens',
    slug: 'pilates-athens',
    phoneNumberId: null,
    ownerTelegramId: 'owner1',
    googleRefreshToken: null,
    agendaSentDate: null,
    botToken: null,
    webhookId: null,
    webhookSecret: null,
    enforcementPolicy: 'allow',
    bookingMode: 'open_slots',
    allowMultiBooking: false,
    cancellationCutoffEnabled: false,
    cancellationCutoffHours: 0,
    slotlessRequestsEnabled: false,
    lastSessionThresholdEnabled: false,
    lastSessionThresholdCount: 0,
    onboardingCompleted: true,
    createdAt: new Date(),
  };

  const SERVICE = {
    id: 3,
    businessId: 1,
    name: 'Ομαδικό Pilates',
    durationMin: 55,
    price: 1500,
    createdAt: new Date(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValue('inserted');
    mockedAnswerCallbackQuery.mockResolvedValue(undefined);
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedSendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 998 });
    mockedUpdateBookingStatus.mockResolvedValue(undefined);
    mockedEditTelegramMessageReplyMarkup.mockResolvedValue(undefined);
    mockedFindServiceById.mockResolvedValue(SERVICE);
    mockedSyncBookingToCalendar.mockResolvedValue(true);
    mockedDeleteBookingFromCalendar.mockResolvedValue(true);
    mockedSendBookingConfirmationIcs.mockResolvedValue(undefined);
    // Phase 4: per-bot routing defaults (all callback_query tests use KNOWN_BUSINESS as the webhook-level business)
    mockedFindBusinessByWebhookId.mockResolvedValue(KNOWN_BUSINESS);
    mockedGetOrCreateBotInstance.mockReturnValue(mockBot as any);
    (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
      (_value: string, callback: () => Promise<unknown>) => callback()
    );
    mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());
  });

  it('Test 5: approves a pending booking — acks first, confirms, notifies client, clears buttons', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'confirmed',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(100, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    expect(mockedAnswerCallbackQuery).toHaveBeenCalledWith('cbq-1');
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(42, 'confirmed');
    // Approval sends confirmation with cancel button via sendTelegramMessageWithKeyboard
    const [clientId, clientText] = mockedSendTelegramMessageWithKeyboard.mock.calls[0];
    expect(clientId).toBe('c1');
    expect(clientText).toContain('Ομαδικό Pilates');
    expect(clientText).toContain('2026-07-10');
    expect(clientText).toContain('10:00');
    expect(mockedEditTelegramMessageReplyMarkup).toHaveBeenCalledWith('owner1', 555, []);

    // answerCallbackQuery must be the FIRST Telegram/DB call in the branch
    // (RESEARCH.md Pitfall 4) — verified via jest's global call-order counter.
    const ackOrder = mockedAnswerCallbackQuery.mock.invocationCallOrder[0];
    const bookingLookupOrder = mockedFindBookingByIdUnscoped.mock.invocationCallOrder[0];
    const updateOrder = mockedUpdateBookingStatusIfPending.mock.invocationCallOrder[0];
    expect(ackOrder).toBeLessThan(bookingLookupOrder);
    expect(ackOrder).toBeLessThan(updateOrder);
  });

  it('261205-k13: answerCallbackQuery for a non-AI callback_query fires before the handleCallbackQuery-wrapping withBusinessContext opens', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'confirmed',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(104, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    // invocationCallOrder[0] is the earlier dedup-insert transaction that
    // always runs before any callback_query routing; [1] is the
    // handleCallbackQuery-wrapping transaction. answerCallbackQuery must fire
    // strictly before that second invocation opens — proving it no longer
    // runs as the first statement inside it (moved to the caller, 261205-k13).
    expect(mockedWithBusinessContext.mock.invocationCallOrder.length).toBeGreaterThanOrEqual(2);
    const ackOrder = mockedAnswerCallbackQuery.mock.invocationCallOrder[0];
    const secondWithBusinessContextOrder = mockedWithBusinessContext.mock.invocationCallOrder[1];
    expect(ackOrder).toBeLessThan(secondWithBusinessContextOrder);
  });

  it('Test 6: rejects a pending booking — declines, notifies client, clears buttons, no cascade', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'rejected',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(101, 'owner1', 'reject_42'));

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(42, 'rejected');
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    const [clientId, clientText] = mockedSendTelegramMessage.mock.calls[0];
    expect(clientId).toBe('c1');
    expect(clientText.length).toBeGreaterThan(0);
    expect(mockedEditTelegramMessageReplyMarkup).toHaveBeenCalledWith('owner1', 555, []);
  });

  it('Test 7: reschedule approval cascades — confirms the new booking AND cancels the original', async () => {
    const rescheduleBooking = { ...PENDING_BOOKING, id: 99, rescheduledFromBookingId: 42 };
    mockedFindBookingByIdUnscoped.mockResolvedValue(rescheduleBooking);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...rescheduleBooking,
      bookingStatus: 'confirmed',
    });

    await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(102, 'owner1', 'approve_99'));

    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(99, 'confirmed');
    expect(mockedUpdateBookingStatus).toHaveBeenCalledWith(42, 'cancelled');
  });

  it('Test 8: reschedule rejection does NOT cascade — only the new booking is touched', async () => {
    const rescheduleBooking = { ...PENDING_BOOKING, id: 99, rescheduledFromBookingId: 42 };
    mockedFindBookingByIdUnscoped.mockResolvedValue(rescheduleBooking);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...rescheduleBooking,
      bookingStatus: 'rejected',
    });

    await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(103, 'owner1', 'reject_99'));

    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(99, 'rejected');
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
  });

  it('Test 9: malformed callback data — acks (dismiss spinner) but never looks up or mutates a booking, and sends a CLIENT back-menu recovery keyboard (D-05 Layer 1)', async () => {
    // sender 'owner1' does NOT match KNOWN_BUSINESS.ownerTelegramId ('999999999')
    // — treated as a non-owner (client), so the CLIENT back-menu keyboard is used.
    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(104, 'owner1', 'garbage'));

    expect(res.status).toBe(200);
    expect(mockedAnswerCallbackQuery).toHaveBeenCalledWith('cbq-1');
    expect(mockedFindBookingByIdUnscoped).not.toHaveBeenCalled();
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      'owner1',
      'Η ενέργεια δεν αναγνωρίστηκε.',
      [[{ text: BACK_MENU_LABELS.CLIENT, callback_data: 'cmenu:root' }]]
    );
  });

  it('Test 9b: malformed callback data from the actual business owner sends the ADMIN back-menu recovery keyboard (D-05 Layer 1)', async () => {
    const res = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(1040, Number(KNOWN_BUSINESS.ownerTelegramId), 'garbage')
    );

    expect(res.status).toBe(200);
    expect(mockedFindBookingByIdUnscoped).not.toHaveBeenCalled();
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Η ενέργεια δεν αναγνωρίστηκε.',
      [[{ text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:root' }]]
    );
  });

  it('Test 10: nonexistent booking id — no crash, no mutation, still 200, and sends the ADMIN back-menu recovery keyboard unconditionally (D-05 Layer 1, legacy branch)', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(null);

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(105, 'owner1', 'approve_9999'));

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    // This legacy approve_/reject_ path is owner-only by construction (no
    // identity check exists here), so it always uses the ADMIN label —
    // regardless of the sender not matching KNOWN_BUSINESS's real owner id.
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledWith(
      'owner1',
      'Η κράτηση δεν βρέθηκε.',
      [[{ text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:root' }]]
    );
  });

  it('Test 11: wrong owner / spoofed tap — no mutation, no client message', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(106, 'someone-else', 'approve_42'));

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
  });

  it('Test 12: already-resolved booking (re-tap) — no second transition, no duplicate client message', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue({ ...PENDING_BOOKING, bookingStatus: 'confirmed' });
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    // Simulates the atomic update finding no matching pending row: the
    // booking was already resolved by a prior tap.
    mockedUpdateBookingStatusIfPending.mockResolvedValue(null);

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(107, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledWith(42, 'confirmed');
    expect(mockedUpdateBookingStatus).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessage).not.toHaveBeenCalled();
    expect(mockedEditTelegramMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it('Test 13: concurrent double-tap on the same booking — exactly one client notification across both requests (WR-05)', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    // First request "wins" the atomic compare-and-swap; the second, racing
    // in with the same callback data (a double-tap or Telegram redelivery),
    // "loses" and gets null back.
    mockedUpdateBookingStatusIfPending
      .mockResolvedValueOnce({ ...PENDING_BOOKING, bookingStatus: 'confirmed' })
      .mockResolvedValueOnce(null);

    const [firstRes, secondRes] = await Promise.all([
      postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(200, 'owner1', 'approve_42')),
      postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(201, 'owner1', 'approve_42')),
    ]);

    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
    expect(mockedUpdateBookingStatusIfPending).toHaveBeenCalledTimes(2);
    // Exactly one client confirmation (with cancel button) sent — second tap loses the CAS race
    expect(mockedSendTelegramMessageWithKeyboard).toHaveBeenCalledTimes(1);
  });

  it('Test 14 (Plan 03-02): approving a plain (non-reschedule) booking calls syncBookingToCalendar exactly once with the confirmed booking, business, and service', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'confirmed',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(300, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    expect(mockedSyncBookingToCalendar).toHaveBeenCalledTimes(1);
    expect(mockedSyncBookingToCalendar).toHaveBeenCalledWith(
      expect.objectContaining({ id: 42, bookingStatus: 'confirmed' }),
      OWNER_BUSINESS,
      SERVICE
    );
    expect(mockedDeleteBookingFromCalendar).not.toHaveBeenCalled();
  });

  it('Test 15 (Plan 03-02): approving a reschedule calls deleteBookingFromCalendar for the original booking AND syncBookingToCalendar for the newly confirmed booking', async () => {
    const rescheduleBooking = { ...PENDING_BOOKING, id: 99, rescheduledFromBookingId: 42 };
    const originalBooking = { ...PENDING_BOOKING, id: 42 };
    mockedFindBookingByIdUnscoped.mockImplementation(async (bookingId: number) =>
      bookingId === 99 ? rescheduleBooking : originalBooking
    );
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...rescheduleBooking,
      bookingStatus: 'confirmed',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(301, 'owner1', 'approve_99'));

    expect(res.status).toBe(200);
    expect(mockedDeleteBookingFromCalendar).toHaveBeenCalledWith(originalBooking, OWNER_BUSINESS);
    expect(mockedSyncBookingToCalendar).toHaveBeenCalledWith(
      expect.objectContaining({ id: 99, bookingStatus: 'confirmed' }),
      OWNER_BUSINESS,
      SERVICE
    );
  });

  it('Test 16 (Plan 03-02): syncBookingToCalendar rejecting does not prevent the client confirmation message or crash the handler', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'confirmed',
    });
    mockedSyncBookingToCalendar.mockRejectedValueOnce(new Error('unexpected bug'));

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(302, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    // Calendar sync failure must not prevent the client confirmation (with cancel button)
    const [clientId, clientText] = mockedSendTelegramMessageWithKeyboard.mock.calls[0];
    expect(clientId).toBe('c1');
    expect(clientText.length).toBeGreaterThan(0);
  });

  it('Test 17 (Plan 31-02): approving a plain (non-reschedule) booking calls sendBookingConfirmationIcs exactly once, after the text confirmation, with the confirmed booking, business, and service', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'confirmed',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(303, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    expect(mockedSendBookingConfirmationIcs).toHaveBeenCalledTimes(1);
    expect(mockedSendBookingConfirmationIcs).toHaveBeenCalledWith(
      PENDING_BOOKING.clientPhone,
      expect.objectContaining({ id: 42, bookingStatus: 'confirmed' }),
      OWNER_BUSINESS,
      SERVICE
    );
    const textConfirmationOrder = mockedSendTelegramMessageWithKeyboard.mock.invocationCallOrder[0];
    const icsOrder = mockedSendBookingConfirmationIcs.mock.invocationCallOrder[0];
    expect(textConfirmationOrder).toBeLessThan(icsOrder);
  });

  it('Test 18 (Plan 31-02): a rejecting/throwing sendBookingConfirmationIcs mock does not prevent the 200 response or the text confirmation message', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'confirmed',
    });
    mockedSendBookingConfirmationIcs.mockRejectedValueOnce(new Error('unexpected bug'));

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(304, 'owner1', 'approve_42'));

    expect(res.status).toBe(200);
    const [clientId, clientText] = mockedSendTelegramMessageWithKeyboard.mock.calls[0];
    expect(clientId).toBe('c1');
    expect(clientText.length).toBeGreaterThan(0);
  });

  it('Test 19 (Plan 31-02): the reject branch (parsed.action !== "approve") never calls sendBookingConfirmationIcs', async () => {
    mockedFindBookingByIdUnscoped.mockResolvedValue(PENDING_BOOKING);
    mockedFindBusinessById.mockResolvedValue(OWNER_BUSINESS);
    mockedUpdateBookingStatusIfPending.mockResolvedValue({
      ...PENDING_BOOKING,
      bookingStatus: 'rejected',
    });

    const res = await postWebhook('test-webhook-id-1', makeCallbackQueryUpdate(305, 'owner1', 'reject_42'));

    expect(res.status).toBe(200);
    expect(mockedSendBookingConfirmationIcs).not.toHaveBeenCalled();
  });
});

describe('POST /webhooks/telegram/:webhookId — reply-relay flow (ADMIN-01)', () => {
  const CLIENT_TELEGRAM_ID = '987654321';
  const OWNER_FROM_ID = Number(KNOWN_BUSINESS.ownerTelegramId);

  beforeEach(() => {
    jest.clearAllMocks();
    pendingReplies.clear();
    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValue('inserted');
    mockedMarkTelegramUpdateProcessed.mockResolvedValue(undefined);
    mockedAnswerCallbackQuery.mockResolvedValue(undefined);
    mockedEditTelegramMessageReplyMarkup.mockResolvedValue(undefined);
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedFindBusinessByWebhookId.mockResolvedValue(KNOWN_BUSINESS);
    mockedGetOrCreateBotInstance.mockReturnValue(mockBot as any);
    // Mirrors escalation.test.ts's precedent for making botTokenStore.run
    // execute its callback synchronously in tests.
    (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
      (_value: string, callback: () => Promise<unknown>) => callback()
    );
    mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());
    mockedAiOwnerAgent.mockResolvedValue('some AI reply');
  });

  afterEach(() => {
    pendingReplies.clear();
  });

  it('Test 28-01: escl:reply stages, then the owner\'s next free-text message relays to the client and confirms to the owner, without calling aiOwnerAgent', async () => {
    const callbackRes = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(400, OWNER_FROM_ID, `escl:reply:${CLIENT_TELEGRAM_ID}`)
    );
    expect(callbackRes.status).toBe(200);

    const messageRes = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(401, 'Θα είμαστε εκεί στις 5', OWNER_FROM_ID)
    );
    expect(messageRes.status).toBe(200);

    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      'Θα είμαστε εκεί στις 5'
    );
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Η απάντηση στάλθηκε.'
    );
    expect(mockedAiOwnerAgent).not.toHaveBeenCalled();
  });

  it('Test 28-02: /menu between the escl:reply tap and the free-text message clears the pending reply — the free-text message routes to aiOwnerAgent instead of relaying', async () => {
    await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(410, OWNER_FROM_ID, `escl:reply:${CLIENT_TELEGRAM_ID}`)
    );

    const menuRes = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(411, '/menu', OWNER_FROM_ID)
    );
    expect(menuRes.status).toBe(200);

    const res = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(412, 'κάτι άσχετο', OWNER_FROM_ID)
    );

    expect(res.status).toBe(200);
    expect(mockedAiOwnerAgent).toHaveBeenCalledTimes(1);
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(CLIENT_TELEGRAM_ID, 'κάτι άσχετο');
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Η απάντηση στάλθηκε.'
    );
  });

  it('Test 28-02b (CR-02 regression): owner /start between the escl:reply tap and the free-text message clears the pending reply — the free-text message routes to aiOwnerAgent instead of relaying, and the literal "/start" text is never relayed to the client', async () => {
    await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(413, OWNER_FROM_ID, `escl:reply:${CLIENT_TELEGRAM_ID}`)
    );

    const startRes = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(414, '/start', OWNER_FROM_ID)
    );
    expect(startRes.status).toBe(200);
    // CR-02: before the fix, '/start' fell through to the reply-relay
    // intercept and was relayed verbatim to the escalating client.
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(CLIENT_TELEGRAM_ID, '/start');
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Η απάντηση στάλθηκε.'
    );

    const res = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(415, 'κάτι άσχετο', OWNER_FROM_ID)
    );

    expect(res.status).toBe(200);
    expect(mockedAiOwnerAgent).toHaveBeenCalledTimes(1);
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(CLIENT_TELEGRAM_ID, 'κάτι άσχετο');
  });

  it('Test 28-02c (WR-01 regression): tapping an inline "back to menu" (menu:root) callback between the escl:reply tap and the free-text message clears the pending reply too, not just the typed /menu command', async () => {
    await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(416, OWNER_FROM_ID, `escl:reply:${CLIENT_TELEGRAM_ID}`)
    );

    const menuTapRes = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(417, OWNER_FROM_ID, 'menu:root')
    );
    expect(menuTapRes.status).toBe(200);

    const res = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(418, 'κάτι άσχετο', OWNER_FROM_ID)
    );

    expect(res.status).toBe(200);
    expect(mockedAiOwnerAgent).toHaveBeenCalledTimes(1);
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(CLIENT_TELEGRAM_ID, 'κάτι άσχετο');
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Η απάντηση στάλθηκε.'
    );
  });

  it('Test 28-03: a relay send failure to the client degrades to a Greek error message to the owner, request still returns 200', async () => {
    await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(420, OWNER_FROM_ID, `escl:reply:${CLIENT_TELEGRAM_ID}`)
    );

    mockedSendTelegramMessage.mockRejectedValueOnce(new Error('Telegram API down'));

    const res = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(421, 'μήνυμα προς πελάτη', OWNER_FROM_ID)
    );

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Σφάλμα: δεν ήταν δυνατή η αποστολή της απάντησης.'
    );
  });

  it('Test 28-04 (WR-03 regression): a non-text owner message (photo) while a reply is pending sends a Greek text-only explanation and leaves the pending reply intact for retry', async () => {
    await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(430, OWNER_FROM_ID, `escl:reply:${CLIENT_TELEGRAM_ID}`)
    );

    const photoRes = await postWebhook('test-webhook-id-1', makePhotoMessageUpdate(431, OWNER_FROM_ID));
    expect(photoRes.status).toBe(200);

    // Never attempted to relay an empty string to the client.
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(CLIENT_TELEGRAM_ID, '');
    // Told the owner specifically that only text is forwarded (D-05), not
    // the generic relay-failure error.
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Μόνο κείμενο προωθείται στον πελάτη. Γράψε την απάντησή σου σε μήνυμα κειμένου.'
    );
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Σφάλμα: δεν ήταν δυνατή η αποστολή της απάντησης.'
    );

    // The pending reply must still be staged — a follow-up text message now
    // relays successfully without needing to re-tap escl:reply.
    const textRes = await postWebhook(
      'test-webhook-id-1',
      makeMessageUpdate(432, 'Θα είμαστε εκεί στις 5', OWNER_FROM_ID)
    );
    expect(textRes.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(CLIENT_TELEGRAM_ID, 'Θα είμαστε εκεί στις 5');
    expect(mockedAiOwnerAgent).not.toHaveBeenCalled();
  });
});

// WR-02 (29-REVIEW.md): the T-29-06 fix swapped the old ad-hoc,
// businessId-unscoped Drizzle join for findSessionInstanceById in the
// escl:approve branch (src/webhooks/telegram.ts:605-654) to close a
// cross-business information-read gap. This describe block exercises that
// execution path directly through handleCallbackQuery (via the webhook
// endpoint), not just parseCallbackData's pure parsing — the gap this
// finding identified in the pre-existing test suite.
describe('POST /webhooks/telegram/:webhookId — escl:approve flow (T-29-06/WR-02)', () => {
  const CLIENT_TELEGRAM_ID = '987654321';
  const OWNER_FROM_ID = Number(KNOWN_BUSINESS.ownerTelegramId);
  const INSTANCE_ID = 501;
  const SERVICE_ID = 12;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedInsertOrIgnoreTelegramUpdate.mockResolvedValue('inserted');
    mockedMarkTelegramUpdateProcessed.mockResolvedValue(undefined);
    mockedAnswerCallbackQuery.mockResolvedValue(undefined);
    mockedEditTelegramMessageReplyMarkup.mockResolvedValue(undefined);
    mockedSendTelegramMessage.mockResolvedValue({ messageId: 999 });
    mockedFindBusinessByWebhookId.mockResolvedValue(KNOWN_BUSINESS);
    mockedGetOrCreateBotInstance.mockReturnValue(mockBot as any);
    (telegramClient.botTokenStore.run as jest.Mock).mockImplementation(
      (_value: string, callback: () => Promise<unknown>) => callback()
    );
    mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());
  });

  it('escl:approve — cross-business/nonexistent instanceId (findSessionInstanceById resolves null) → "Το μάθημα δεν βρέθηκε." sent, bookSessionInstance NOT called', async () => {
    mockedFindSessionInstanceById.mockResolvedValue(null);

    const res = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(500, OWNER_FROM_ID, `escl:approve:${INSTANCE_ID}:${CLIENT_TELEGRAM_ID}`)
    );

    expect(res.status).toBe(200);
    expect(mockedFindSessionInstanceById).toHaveBeenCalledWith(KNOWN_BUSINESS.id, INSTANCE_ID);
    expect(mockedBookSessionInstance).not.toHaveBeenCalled();
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Το μάθημα δεν βρέθηκε.'
    );
  });

  it('escl:approve — happy path: findSessionInstanceById resolves a session, bookSessionInstance succeeds → owner and client both notified, booking created with the resolved serviceId', async () => {
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId: INSTANCE_ID,
      catalogId: 9,
      sessionDate: '2026-08-01',
      sessionTime: '10:00',
      bookedCount: 1,
      capacity: 5,
      serviceId: SERVICE_ID,
    } as any);
    mockedBookSessionInstance.mockResolvedValue({ status: 'success', bookingId: 777 });

    const res = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(501, OWNER_FROM_ID, `escl:approve:${INSTANCE_ID}:${CLIENT_TELEGRAM_ID}`)
    );

    expect(res.status).toBe(200);
    expect(mockedFindSessionInstanceById).toHaveBeenCalledWith(KNOWN_BUSINESS.id, INSTANCE_ID);
    expect(mockedBookSessionInstance).toHaveBeenCalledWith(
      KNOWN_BUSINESS.id,
      INSTANCE_ID,
      CLIENT_TELEGRAM_ID,
      SERVICE_ID,
      `escl:approve:${CLIENT_TELEGRAM_ID}:${INSTANCE_ID}`,
      null,
      'confirmed'
    );
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      'Η κράτησή σας εγκρίθηκε από τον διαχειριστή! Θα σας δούμε σύντομα.'
    );
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Εξαίρεση εγκρίθηκε. Η κράτηση δημιουργήθηκε.'
    );
  });

  it('escl:approve — bookSessionInstance returns full → apology sent, client NOT notified', async () => {
    mockedFindSessionInstanceById.mockResolvedValue({
      instanceId: INSTANCE_ID,
      catalogId: 9,
      sessionDate: '2026-08-01',
      sessionTime: '10:00',
      bookedCount: 5,
      capacity: 5,
      serviceId: SERVICE_ID,
    } as any);
    mockedBookSessionInstance.mockResolvedValue({ status: 'full' });

    const res = await postWebhook(
      'test-webhook-id-1',
      makeCallbackQueryUpdate(502, OWNER_FROM_ID, `escl:approve:${INSTANCE_ID}:${CLIENT_TELEGRAM_ID}`)
    );

    expect(res.status).toBe(200);
    expect(mockedSendTelegramMessage).toHaveBeenCalledWith(
      KNOWN_BUSINESS.ownerTelegramId,
      'Δεν ήταν δυνατή η εξαίρεση: το μάθημα παραμένει πλήρες.'
    );
    expect(mockedSendTelegramMessage).not.toHaveBeenCalledWith(
      CLIENT_TELEGRAM_ID,
      'Η κράτησή σας εγκρίθηκε από τον διαχειριστή! Θα σας δούμε σύντομα.'
    );
  });
});
