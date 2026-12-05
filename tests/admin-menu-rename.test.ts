/**
 * Tests for the admin "Μετονομασία" (rename) action — quick task 261205-i3x
 * (Task 2).
 *
 * Covers:
 *   - handleRenameClientPrompt stages a pending rename and sends a prompt
 *     naming the client, only after the DB-reloaded relationship's
 *     businessId matches business.id (cross-tenant guard before staging).
 *   - handleRenameClientSubmit sanitizes input, rejects empty/whitespace-only
 *     input without writing, re-checks businessId ownership before writing,
 *     and on success writes + confirms the new name.
 *   - handleRenameClientSubmit truncates an oversized name to 60 chars
 *     rather than rejecting it outright.
 *   - handleRenameClientSubmit rejects (no write) when the re-loaded
 *     relationship's businessId does not match business.id, even though the
 *     rename was already staged for this (business, owner) pair.
 *   - clearPendingReply also clears a pending rename staged for the same key.
 *   - The Μετονομασία button is present in both showClientBalance keyboard
 *     branches (with and without an active membership).
 *
 * NEVER run bare `npm test` — machine crashes on full suite.
 * Use: npx jest --testPathPattern="admin-menu-rename" --testTimeout=20000
 */

jest.mock('../src/database/queries');
jest.mock('../src/telegram/client');
jest.mock('../src/billing/queries');

import {
  showClientBalance,
  handleRenameClientPrompt,
  handleRenameClientSubmit,
} from '../src/telegram/handlers/admin-menu';
import { stagePendingRename, consumePendingRename, clearPendingReply, pendingRenames } from '../src/telegram/handlers/pending-reply';
import { Business } from '../src/database/queries';

const mockBusiness: Business = {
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

const REL_FIXTURE = {
  id: 42,
  businessId: mockBusiness.id,
  senderPhone: '30111222333',
  clientName: 'Maria',
  nameManuallySet: false,
  consentGiven: true,
  consentTimestamp: new Date(),
  createdAt: new Date(),
};

describe('admin rename action (quick task 261205-i3x)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pendingRenames.clear();

    const telegramClient = require('../src/telegram/client');
    telegramClient.sendTelegramMessage.mockResolvedValue({ messageId: 1 });
    telegramClient.sendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 2 });

    const queries = require('../src/database/queries');
    queries.findClientBusinessRelationshipById.mockResolvedValue({ ...REL_FIXTURE });
    queries.updateClientRelationshipName.mockResolvedValue(undefined);

    const billingQueries = require('../src/billing/queries');
    billingQueries.getClientActiveMembership.mockResolvedValue(null);
  });

  test('handleRenameClientPrompt stages a pending rename and sends a prompt naming the client (ownership OK)', async () => {
    const telegramClient = require('../src/telegram/client');

    await handleRenameClientPrompt('123', mockBusiness, 42);

    expect(consumePendingRename(mockBusiness.id, '123')).toEqual({ relId: 42 });
    const msgCalls = (telegramClient.sendTelegramMessage as jest.Mock).mock.calls;
    expect(msgCalls.some((c: [string, string]) => c[1].includes('Maria'))).toBe(true);
  });

  test('handleRenameClientPrompt does NOT stage when the relationship businessId does not match (cross-tenant guard)', async () => {
    const queries = require('../src/database/queries');
    queries.findClientBusinessRelationshipById.mockResolvedValue({ ...REL_FIXTURE, businessId: 999 });

    const telegramClient = require('../src/telegram/client');
    await handleRenameClientPrompt('123', mockBusiness, 42);

    expect(consumePendingRename(mockBusiness.id, '123')).toBeNull();
    const msgCalls = (telegramClient.sendTelegramMessage as jest.Mock).mock.calls;
    expect(msgCalls.some((c: [string, string]) => c[1] === 'Ο πελάτης δεν βρέθηκε.')).toBe(true);
  });

  test('handleRenameClientSubmit rejects empty/whitespace-only input without calling updateClientRelationshipName', async () => {
    const queries = require('../src/database/queries');

    await handleRenameClientSubmit('123', mockBusiness, 42, '   ');

    expect(queries.updateClientRelationshipName).not.toHaveBeenCalled();
  });

  test('handleRenameClientSubmit sanitizes, writes with manuallySet=true, and confirms the new name', async () => {
    const queries = require('../src/database/queries');
    const telegramClient = require('../src/telegram/client');

    await handleRenameClientSubmit('123', mockBusiness, 42, '  Giorgos  Papas  ');

    expect(queries.updateClientRelationshipName).toHaveBeenCalledWith(mockBusiness.id, 42, 'Giorgos Papas', true);
    const kbCalls = (telegramClient.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls;
    expect(kbCalls.some((c: [string, string]) => c[1].includes('Giorgos Papas'))).toBe(true);
  });

  test('handleRenameClientSubmit truncates an oversized name to at most 60 characters rather than rejecting it', async () => {
    const queries = require('../src/database/queries');
    const longName = 'A'.repeat(100);

    await handleRenameClientSubmit('123', mockBusiness, 42, longName);

    expect(queries.updateClientRelationshipName).toHaveBeenCalledTimes(1);
    const writtenName = (queries.updateClientRelationshipName as jest.Mock).mock.calls[0][2];
    expect(writtenName.length).toBeLessThanOrEqual(60);
  });

  test('handleRenameClientSubmit rejects (no write) when the re-loaded relationship businessId does not match, even if already staged', async () => {
    const queries = require('../src/database/queries');
    queries.findClientBusinessRelationshipById.mockResolvedValue({ ...REL_FIXTURE, businessId: 999 });

    // Simulate "already staged for this (business, owner) pair" per the behavior spec.
    stagePendingRename(mockBusiness.id, '123', 42);

    await handleRenameClientSubmit('123', mockBusiness, 42, 'New Name');

    expect(queries.updateClientRelationshipName).not.toHaveBeenCalled();
  });

  test('clearPendingReply also clears a pending rename staged for the same (businessId, ownerTelegramId) key', () => {
    stagePendingRename(mockBusiness.id, '123', 42);
    expect(pendingRenames.has(`${mockBusiness.id}:123`)).toBe(true);

    clearPendingReply(mockBusiness.id, '123');

    expect(pendingRenames.has(`${mockBusiness.id}:123`)).toBe(false);
    expect(consumePendingRename(mockBusiness.id, '123')).toBeNull();
  });

  test('the Μετονομασία button (menu:clients:rename:<relId>) is present in showClientBalance keyboard both with and without a membership', async () => {
    const billingQueries = require('../src/billing/queries');
    const telegramClient = require('../src/telegram/client');

    billingQueries.getClientActiveMembership.mockResolvedValue({
      packageName: 'Pilates 10',
      sessionsRemaining: 5,
      expiresAt: new Date('2026-09-01'),
      isUnlimited: false,
    });
    await showClientBalance('123', mockBusiness, 42);
    let keyboard = (telegramClient.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0][2];
    expect(keyboard.flat()).toContainEqual({ text: 'Μετονομασία', callback_data: 'menu:clients:rename:42' });

    jest.clearAllMocks();
    telegramClient.sendTelegramMessageWithKeyboard.mockResolvedValue({ messageId: 2 });
    const queries = require('../src/database/queries');
    queries.findClientBusinessRelationshipById.mockResolvedValue({ ...REL_FIXTURE });
    billingQueries.getClientActiveMembership.mockResolvedValue(null);
    await showClientBalance('123', mockBusiness, 42);
    keyboard = (telegramClient.sendTelegramMessageWithKeyboard as jest.Mock).mock.calls[0][2];
    expect(keyboard.flat()).toContainEqual({ text: 'Μετονομασία', callback_data: 'menu:clients:rename:42' });
  });
});
