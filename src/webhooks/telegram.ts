import crypto from 'crypto';
import express, { Router, Request, Response } from 'express';
import { logger } from '../utils/logger';
import {
  Booking,
  Business,
  findBookingByIdUnscoped,
  findBusinessById,
  findServiceById,
  insertOrIgnoreTelegramUpdate,
  insertClientBusinessRelationship,
  markTelegramUpdateProcessed,
  updateBookingStatus,
  updateBookingStatusIfPending,
  updateClientConsentGiven,
  findBusinessByWebhookId,
  withBusinessContext,
  findBookingsByRebookGroupId,
} from '../database/queries';
import { getOrCreateClientRelationship, CONSENT_PROMPT_GREEK_TEMPLATE, CONSENT_KEYBOARD } from '../consent/checker';
import { answerCallbackQuery, editTelegramMessageReplyMarkup, sendTelegramMessage, sendTelegramMessageWithKeyboard, botTokenStore, InlineKeyboard } from '../telegram/client';
import { getOrCreateBotInstance } from '../telegram/registry';
import { routeConversationMessage } from '../conversation/router';
import { deleteBookingFromCalendar } from '../calendar/sync';
import { processBookingConfirmedForCalendar } from '../calendar/confirmation';
import { sendBookingConfirmationIcs } from '../calendar/ics';
import { appendCancelCalendarNote } from '../calendar/client-link';
import { aiOwnerAgent, handleOwnerToolConfirmCallback, OwnerToolConfirmParams } from '../onboarding/ai-owner-agent';
import { aiOnboardingAgent } from '../onboarding/ai-onboarding-agent';
import { findBusinessByOwnerTelegramId } from '../onboarding/queries';
import {
  handleConfirmMembership,
  handleCancelPackage,
  handleConfirmPackage,
  showPackageSelection,
  showMembershipConfirmation,
  showClientSelection,
} from '../telegram/handlers/payment-flow';
import {
  handleMenuCallback,
  MenuCallbackResult,
  showAdminRootMenu,
  showSettingsMenu,
  showClassesMenu,
  showClientsList,
  showTodaysAgenda,
  handleInviteGeneration,
  showNotifyMenu,
  handleRenameClientSubmit,
} from '../telegram/handlers/admin-menu';
import { handleCalendarCommand } from '../telegram/handlers/calendar-connect';
import {
  ClientMenuCallbackResult,
  showClientRootMenu,
  handleClientMenuCallback,
  showBookDateList,
  showClientBookings,
  showCancelBookingList,
  showClientBalance,
} from '../telegram/handlers/client-menu';
import { stagePendingReply, consumePendingReply, clearPendingReply, hasPendingReply, consumePendingRename, hasPendingRename } from '../telegram/handlers/pending-reply';
import { findMembershipByBooking, restoreCredit } from '../billing/queries';
import { isoDateInAthens } from '../utils/timezone';
import { approveSlotlessRequest, rejectSlotlessRequest } from '../session/slotless-requests';
import { pendingRenewalBatches } from '../scheduler/membership-expiry';
import { bookSessionInstance, releaseSessionCapacity, findSessionInstanceById } from '../session/manager';
import { BACK_MENU_LABELS } from '../utils/greek-messages';

export interface TelegramFrom {
  id: number;
  /** Nullable: Telegram does not require users to set a first name. */
  first_name?: string;
  /** Nullable: Telegram does not require users to set a last (sur)name either. */
  last_name?: string;
  /** Optional Telegram @username (without the @); used as a name fallback (D-07). */
  username?: string;
}

/**
 * D-04/D-07 combined-name builder (quick 261205-fei). Returns "First Last"
 * when both first_name and last_name are present and non-blank; falls back to
 * first_name alone, then '@username', then undefined — never the literal
 * string "undefined" and never a trailing space. Exported specifically so it
 * can be unit-tested directly without driving the full webhook/DB mock chain.
 */
export function buildClientDisplayName(from: TelegramFrom): string | undefined {
  const firstName = from.first_name?.trim();
  const lastName = from.last_name?.trim();
  if (firstName && lastName) {
    return `${firstName} ${lastName}`;
  }
  if (firstName) {
    return firstName;
  }
  if (from.username) {
    return '@' + from.username;
  }
  return undefined;
}

interface TelegramMessage {
  message_id: number;
  from: TelegramFrom;
  chat: { id: number };
  text?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramFrom;
  data?: string;
  /** The message the button was attached to. Optional per Telegram spec (absent for inline-mode callbacks). */
  message?: { message_id: number };
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

// Quick task 260729-rjv: shared dispatch for the 4 new client text-commands
// (/book, /mybookings, /cancel, /balance) registered in the Telegram native
// command menu. Mirrors handleFoundBusiness's own /start branch's exact
// structure (consent gate -> action or consent prompt -> mark processed),
// so each new text command behaves identically to tapping the equivalent
// cmenu: root-menu button, gated by the same consent check /start already has.
async function dispatchClientCommand(
  commandLabel: string,
  updateId: string,
  business: Business,
  senderTelegramId: string,
  startedAt: number,
  runAction: () => Promise<void>
): Promise<void> {
  await withBusinessContext(business.id, async () => {
    clearPendingReply(business.id, senderTelegramId);
    const { consentGiven } = await getOrCreateClientRelationship(business.id, senderTelegramId);
    if (!consentGiven) {
      await sendTelegramMessageWithKeyboard(
        senderTelegramId,
        CONSENT_PROMPT_GREEK_TEMPLATE(business),
        CONSENT_KEYBOARD
      );
    } else {
      await runAction();
    }
    await markTelegramUpdateProcessed(updateId, business.id);
  });
  logger.info(
    { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
    `handleFoundBusiness: exit (${commandLabel} branch)`
  );
}

// ---------------------------------------------------------------------------
// Dev/test-only role override — hidden `/testrole <code> owner|client|clear`
// command (never registered in setMyCommands, so it never appears in
// Telegram's command menu — it only fires for whoever types it verbatim).
//
// Completely inert unless the TEST_ROLE_SECRET fly secret is set: with no
// secret configured, handleTestRoleCommand's code check can never pass.
//
// In-memory only (never persisted to the DB) — self-clears on redeploy/
// restart, and scoped per (businessId, senderTelegramId) so it can only ever
// affect the tester's own session, never another user's.
//
// business.ownerTelegramId itself is NEVER mutated — every routing decision
// in this file goes through isSenderOwner() below instead of comparing
// business.ownerTelegramId directly, so the override only changes which
// branch a message/callback takes. Owner-bound side effects that read
// business.ownerTelegramId directly (e.g. "new booking pending approval"
// alerts) are untouched and keep going to the real owner even while a
// tester is impersonating the client role — otherwise testing the full
// client-books → owner-approves loop from one Telegram account would be
// impossible (the approval alert would vanish into the override instead of
// reaching whoever needs to tap Έγκριση).
// ---------------------------------------------------------------------------
const testRoleOverrides = new Map<string, 'owner' | 'client'>();

function testRoleOverrideKey(businessId: number, senderTelegramId: string): string {
  return `${businessId}:${senderTelegramId}`;
}

function isSenderOwner(business: Business, senderTelegramId: string): boolean {
  const override = testRoleOverrides.get(testRoleOverrideKey(business.id, senderTelegramId));
  if (override) return override === 'owner';
  return business.ownerTelegramId !== null && business.ownerTelegramId === senderTelegramId;
}

/**
 * Returns true if `text` was a /testrole command (handled here and should
 * short-circuit normal routing), false otherwise (caller proceeds as usual).
 */
async function handleTestRoleCommand(
  business: Business,
  senderTelegramId: string,
  text: string
): Promise<boolean> {
  const match = text.trim().match(/^\/testrole\s+(\S+)\s+(owner|client|clear)$/);
  if (!match) return false;

  const [, code, role] = match;
  const secret = process.env.TEST_ROLE_SECRET;
  if (!secret || code !== secret) {
    await sendTelegramMessage(senderTelegramId, '❌ Άκυρη εντολή.');
    return true;
  }

  const key = testRoleOverrideKey(business.id, senderTelegramId);
  if (role === 'clear') {
    testRoleOverrides.delete(key);
    await sendTelegramMessage(senderTelegramId, '✅ Test role override cleared — normal routing restored. Send /start.');
  } else {
    testRoleOverrides.set(key, role as 'owner' | 'client');
    await sendTelegramMessage(
      senderTelegramId,
      `✅ Test role set to "${role}" for this business (this chat only). Send /start.`
    );
  }
  return true;
}

async function handleFoundBusiness(
  updateId: string,
  business: Business,
  senderTelegramId: string,
  messageText: string
): Promise<void> {
  const startedAt = Date.now();
  logger.info({ updateId, businessId: business.id, senderTelegramId }, 'handleFoundBusiness: entry');
  try {
    // T-16-04: explicit null guard before comparison — a business with no owner
    // set (ownerTelegramId=null) must never match any sender.
    if (isSenderOwner(business, senderTelegramId)) {
      if (!business.onboardingCompleted) {
        // ARCH-03: owner messages bot before onboarding is complete — route to
        // the new stateless AI onboarding agent (D-01/D-02). No session lookup
        // needed: aiOnboardingAgent re-derives everything from DB state.
        // AI calls run outside any transaction — each tool call opens its own
        // short withBusinessContext. Holding a connection open across Gemini
        // round-trips triggers Neon's idle_in_transaction timeout (~24 s).
        const today = isoDateInAthens(new Date());
        const reply = await aiOnboardingAgent(business, senderTelegramId, messageText, today);
        // D-03: a tool may already have sent its own Telegram message; skip
        // sending an additional reply when reply === ''.
        if (reply) {
          await sendTelegramMessage(senderTelegramId, reply);
        }
        await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (onboarding branch)'
        );
        return;
      }

      // AMENU-01: /menu command — structured keyboard, no Gemini round-trip.
      // Pre-empt aiOwnerAgent to avoid wasting Gemini API quota on a known command.
      // CR-02 fix: also pre-empt on '/start' for owners. The dedicated
      // '/start' branch further below (CMENU-01) is structurally unreachable
      // for owners — every path through this owner branch returns before
      // control could ever reach it — so D-03 ("cancelled by any /menu or
      // /start tap") was previously only implemented for /menu; an owner
      // typing /start with a reply staged had the literal "/start" text
      // relayed to the escalating client instead of the pending reply being
      // cancelled. Treating owner '/start' identically to '/menu' (clear +
      // show the admin root menu) satisfies D-03 for both commands.
      if (messageText.trim() === '/menu' || messageText.trim() === '/start') {
        await withBusinessContext(business.id, async () => {
          // Phase 28 (D-03): navigating away via /menu or /start clears any
          // pending escalation reply — a stale pending reply must never
          // accidentally relay a later, unrelated message to the wrong
          // client. CR-01: scoped by business.id (not just
          // senderTelegramId), since one Telegram account can own multiple
          // businesses.
          clearPendingReply(business.id, senderTelegramId);
          await showAdminRootMenu(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/menu or /start branch)'
        );
        return;
      }

      // Quick 260729-s9c: native-menu-routed owner sub-menu commands, mirroring
      // the /menu-or-/start block above exactly (clear pending reply -> handler
      // -> mark processed). No consent gate needed — the owner branch's entry
      // condition (business.ownerTelegramId === senderTelegramId) already gates
      // all 6 of these.
      if (messageText.trim() === '/settings') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await showSettingsMenu(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/settings branch)'
        );
        return;
      }

      if (messageText.trim() === '/classes') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await showClassesMenu(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/classes branch)'
        );
        return;
      }

      if (messageText.trim() === '/clients') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await showClientsList(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/clients branch)'
        );
        return;
      }

      if (messageText.trim() === '/agenda') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await showTodaysAgenda(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/agenda branch)'
        );
        return;
      }

      if (messageText.trim() === '/payment') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await showClientSelection(business.id, senderTelegramId);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/payment branch)'
        );
        return;
      }

      if (messageText.trim() === '/invite') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await handleInviteGeneration(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/invite branch)'
        );
        return;
      }

      if (messageText.trim() === '/notify') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await showNotifyMenu(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/notify branch)'
        );
        return;
      }

      // Phase 31 (D-01, D-02): /calendar mirrors the same
      // clearPendingReply -> handler -> markTelegramUpdateProcessed shape as
      // every other owner sub-menu text command above. handleCalendarCommand
      // is the same single state-aware entry point used by the Settings menu
      // button (admin-menu.ts) — satisfies D-01's "both trigger the same flow".
      if (messageText.trim() === '/calendar') {
        await withBusinessContext(business.id, async () => {
          clearPendingReply(business.id, senderTelegramId);
          await handleCalendarCommand(senderTelegramId, business);
          await markTelegramUpdateProcessed(updateId, business.id);
        });
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (/calendar branch)'
        );
        return;
      }

      // Phase 28 (ADMIN-01, D-01): a reply staged via the escalation "Απάντηση
      // πελάτη" button (escl:reply callback below) is consumed here, BEFORE
      // the unconditional aiOwnerAgent call — placing this after aiOwnerAgent
      // would mean a staged reply is always silently swallowed by the AI
      // agent instead of relayed, defeating ADMIN-01 end-to-end.
      // CR-01: scoped by business.id, since one Telegram account can own
      // multiple businesses — an unscoped key would allow a reply staged
      // for Business A to be consumed by an unrelated message sent to a
      // different business's bot.
      //
      // WR-03 fix: only intercept when messageText is non-empty. A photo,
      // sticker, or voice note arrives here as '' (handleFoundBusiness is
      // called with update.message.text ?? ''); consuming the pending reply
      // for an empty relay attempt would both throw (Telegram rejects empty
      // `text`) AND destroy the staged entry, forcing the owner to re-tap
      // escl:reply from scratch with no explanation. Peek without consuming
      // so a media-only message while a reply is pending leaves the pending
      // reply intact and tells the owner only text replies are relayed
      // (D-05), instead of falling through to consume+fail or to aiOwnerAgent.
      if (
        messageText.trim() === '' &&
        (hasPendingReply(business.id, senderTelegramId) || hasPendingRename(business.id, senderTelegramId))
      ) {
        await sendTelegramMessage(
          senderTelegramId,
          'Μόνο κείμενο προωθείται στον πελάτη. Γράψε την απάντησή σου σε μήνυμα κειμένου.'
        );
        await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (reply-relay branch, non-text message)'
        );
        return;
      }

      // Quick task 261205-i3x: a pending admin "Μετονομασία" (rename) is
      // consumed BEFORE the pending reply / aiOwnerAgent call, mirroring the
      // escl:reply pattern immediately below — a staged rename must never be
      // silently swallowed by the AI agent instead of applied.
      const pendingRename = consumePendingRename(business.id, senderTelegramId);
      if (pendingRename) {
        await handleRenameClientSubmit(senderTelegramId, business, pendingRename.relId, messageText);
        await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (rename-submit branch)'
        );
        return;
      }

      const pendingReply = consumePendingReply(business.id, senderTelegramId);
      if (pendingReply) {
        try {
          await botTokenStore.run(business.botToken!, async () => {
            await sendTelegramMessage(pendingReply.clientTelegramId, messageText);
          });
          await sendTelegramMessage(senderTelegramId, 'Η απάντηση στάλθηκε.');
        } catch (err) {
          logger.error(
            { err, clientTelegramId: pendingReply.clientTelegramId },
            'Reply relay failed'
          );
          await sendTelegramMessage(senderTelegramId, 'Σφάλμα: δεν ήταν δυνατή η αποστολή της απάντησης.');
        }
        await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
        logger.info(
          { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
          'handleFoundBusiness: exit (reply-relay branch)'
        );
        return;
      }

      // WR-04: use Athens calendar date instead of UTC slice — between midnight
      // and 02:00–03:00 Athens time, UTC would still be "yesterday", causing
      // the AI agent to show the wrong day's schedule and use the wrong date
      // for NLU about "today's" bookings or packages.
      const today = isoDateInAthens(new Date());
      const reply = await aiOwnerAgent(business, senderTelegramId, messageText, today);
      // D-03/D-08: tools that send their own keyboards (create_package, record_payment)
      // return '' to signal that no additional reply should be sent. Skip empty replies.
      if (reply) {
        await sendTelegramMessage(senderTelegramId, reply);
      }
      await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
      logger.info(
        { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
        'handleFoundBusiness: exit (owner branch)'
      );
      return;
    }

    // CMENU-01: /start command — structured keyboard, no Gemini round-trip.
    if (messageText.trim() === '/start') {
      // Phase 28 (D-03): defensively clear any pending escalation reply
      // keyed to this sender before proceeding. In this codebase's current
      // control flow, an owner always returns earlier (the owner branch
      // above), so this only ever executes for non-owner senders today —
      // included to match D-03's literal "any /menu or /start tap" wording
      // and to defend against any future restructuring that lets an owner
      // reach this branch. CR-01: scoped by business.id, since one
      // Telegram account can own multiple businesses. Synchronous/in-memory,
      // no DB — stays outside any transaction either way.
      clearPendingReply(business.id, senderTelegramId);
      // Debug (db-connection-churn-and-transaction-scope, 261205-k13): the
      // consent read and the trailing markTelegramUpdateProcessed each get
      // their own short transaction; the Telegram send in between (consent
      // prompt or showClientRootMenu) runs with no transaction open.
      // Phase 27 (COMP-01/COMP-02, D-01/D-02): hard consent gate — a client
      // who has not yet accepted the merged Ναι/Όχι consent+registration
      // prompt sees ONLY that prompt, never the client menu.
      const { consentGiven } = await withBusinessContext(business.id, () =>
        getOrCreateClientRelationship(business.id, senderTelegramId)
      );
      if (!consentGiven) {
        await sendTelegramMessageWithKeyboard(
          senderTelegramId,
          CONSENT_PROMPT_GREEK_TEMPLATE(business),
          CONSENT_KEYBOARD
        );
      } else {
        await showClientRootMenu(senderTelegramId, business);
      }
      await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
      logger.info(
        { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
        'handleFoundBusiness: exit (/start branch)'
      );
      return;
    }

    // Quick task 260729-rjv: /book, /mybookings, /cancel, /balance as real,
    // routed Telegram text-commands (matching the Telegram native command
    // menu registered by reassertMenuButtonAndCommands/finish_onboarding).
    // Placed structurally after the owner branch's unconditional return
    // above (mirroring /start), so these remain unreachable for owners.
    if (messageText.trim() === '/book') {
      await dispatchClientCommand('/book', updateId, business, senderTelegramId, startedAt, () =>
        showBookDateList(senderTelegramId, business)
      );
      return;
    }

    if (messageText.trim() === '/mybookings') {
      await dispatchClientCommand('/mybookings', updateId, business, senderTelegramId, startedAt, () =>
        showClientBookings(senderTelegramId, business)
      );
      return;
    }

    if (messageText.trim() === '/cancel') {
      await dispatchClientCommand('/cancel', updateId, business, senderTelegramId, startedAt, () =>
        // senderTelegramId === chatId for private Telegram chats
        showCancelBookingList(senderTelegramId, business, senderTelegramId)
      );
      return;
    }

    if (messageText.trim() === '/balance') {
      await dispatchClientCommand('/balance', updateId, business, senderTelegramId, startedAt, () =>
        showClientBalance(senderTelegramId, business)
      );
      return;
    }

    // Debug (db-connection-churn-and-transaction-scope, 261205-k13): mirrors
    // the owner-onboarding branch's shape above — routeConversationMessage
    // (which calls Gemini) runs with no wrapping transaction, and
    // markTelegramUpdateProcessed runs afterward in its own short trailing
    // transaction.
    await routeConversationMessage(business, senderTelegramId, messageText, {
      sendMessage: sendTelegramMessage,
      sendMessageWithKeyboard: sendTelegramMessageWithKeyboard,
    });
    await withBusinessContext(business.id, () => markTelegramUpdateProcessed(updateId, business.id));
    logger.info(
      { updateId, businessId: business.id, elapsedMs: Date.now() - startedAt },
      'handleFoundBusiness: exit (client conversation branch)'
    );
  } catch (err) {
    // Debug (webhook-hang-no-reply): this catch previously ONLY logged —
    // any error thrown anywhere above (Gemini failure that escaped its own
    // fallback, a DB error, a Telegram send failure, etc.) resulted in the
    // client receiving literally zero response, indistinguishable from the
    // original silent-hang symptom from the client's point of view even
    // though the webhook itself acks promptly. Send a best-effort fallback
    // so the client is never left with total silence; this send is itself
    // best-effort (wrapped) so a failure here can never throw back out.
    logger.error(
      { err, updateId, businessId: business.id, senderTelegramId, elapsedMs: Date.now() - startedAt },
      'Failed to route Telegram conversation message'
    );
    try {
      await sendTelegramMessage(senderTelegramId, 'Παρουσιάστηκε πρόβλημα. Δοκιμάστε ξανά σε λίγο.');
    } catch (sendErr) {
      logger.error(
        { err: sendErr, updateId, senderTelegramId },
        'handleFoundBusiness: failed to send fallback error message to client'
      );
    }

    // DIAG-01: best-effort owner diagnostic. This catch is shared by every
    // branch above (owner /menu, owner free-chat, onboarding, AND the client
    // conversation branch) — re-check the sender against the owner (T-16-04
    // style) to only notify when the failing branch was actually the
    // client-facing one. When the sender IS the owner, the fallback text
    // above already reached them directly — sending a second "diagnostic"
    // about their own error would be a confusing duplicate (24-RESEARCH.md
    // Pitfall 2).
    const isClientSender = !isSenderOwner(business, senderTelegramId);
    if (isClientSender && business.ownerTelegramId && business.botToken) {
      try {
        const errorType = err instanceof Error ? err.name : 'UnknownError';
        const errorMessage = err instanceof Error ? err.message : String(err);
        const diagnosticText =
          `⚠️ Σφάλμα bot (πελάτης)\n` +
          `Τύπος: ${errorType}\n` +
          `Μήνυμα: ${errorMessage}\n` +
          `Update ID: ${updateId}`;
        await botTokenStore.run(business.botToken, async () => {
          await sendTelegramMessage(business.ownerTelegramId!, diagnosticText);
        });
      } catch (notifyErr) {
        logger.error(
          { err: notifyErr, updateId, businessId: business.id },
          'handleFoundBusiness: owner diagnostic notification failed'
        );
      }
    }
  }
}

// Regex-validates callback_query.data BEFORE it is ever used to look up a
// booking (T-02-17): only the exact "approve_<digits>" / "reject_<digits>"
// shape is accepted, anything else (including a totally different action
// name) is rejected as malformed.
//
// Phase 7 extension: also parses billing callback_data patterns of the form
// "billing:<action>:<id1>[:id2]". The billing discriminant ('firstId' in result)
// separates the two result shapes so TypeScript narrows the union correctly.
export type BookingCallbackResult = { action: 'approve' | 'reject' | 'client_cancel'; bookingId: number };
export type BillingCallbackResult = {
  action:
    | 'billing:client'
    | 'billing:package'
    | 'billing:mem_confirm'
    | 'billing:mem_cancel'
    | 'billing:pkg_confirm'
    | 'billing:pkg_cancel';
  firstId: number;
  optionalSecondId?: number;
};
export type SlotlessCallbackResult = {
  action: 'slotless:req_approve' | 'slotless:req_reject';
  slotlessRequestId: number;
};
export type RenewalCallbackResult = {
  action: 'renewal:approve' | 'renewal:skip';
  businessId: number;
};
export type EscalationCallbackResult = {
  escalationAction: 'approve' | 'reply';
  /** instanceId — present only for approve */
  instanceId?: number;
  /** clientTelegramId to notify or approve for */
  clientTelegramId: string;
};
// Phase 22 (OWNR-05/06/07): owner approve/reject tap on a session-class booking.
export type SessionBookingCallbackResult = {
  sbkAction: 'approve' | 'reject';
  bookingId: number;
};
// Quick task 261102-az0 (R5/R6): owner approve/reject tap on an entire
// "rebook last month's recurring slots" batch — rbk:<approve|reject>:<rebookGroupId>.
export type RebookGroupCallbackResult = {
  rbkAction: 'approve' | 'reject';
  rebookGroupId: number;
};
// Phase 26 (CONF-01): owner confirm/abort tap on one of the 4 non-cancel_session
// free-chat destructive tool-call confirmations — otc:<action>:<id>[:<secondId>]:<yes|no>.
// Structurally identical to OwnerToolConfirmParams (ai-owner-agent.ts) so the
// parsed value can be passed straight through to handleOwnerToolConfirmCallback.
export type OwnerToolConfirmCallbackResult = {
  otcAction: 'svc_del' | 'svc_price' | 'hrs_close' | 'assign';
  id: number;
  secondId?: number;
  confirmed: boolean;
};
// Phase 27 (COMP-01/COMP-02): client tap on the hard consent gate's Ναι/Όχι
// keyboard — consent:yes / consent:no. No ids in the callback_data itself;
// the handler trusts only the webhook-scoped `business` param plus
// Telegram's own callback_query.from.id (T-27-04).
export type ConsentCallbackResult = { consentAction: 'yes' | 'no' };

export function parseCallbackData(
  data: string | undefined
): BookingCallbackResult | BillingCallbackResult | SlotlessCallbackResult | RenewalCallbackResult | EscalationCallbackResult | MenuCallbackResult | ClientMenuCallbackResult | SessionBookingCallbackResult | RebookGroupCallbackResult | OwnerToolConfirmCallbackResult | ConsentCallbackResult | null {
  // Existing booking action pattern (unchanged — T-02-17)
  const bookingMatch = data?.match(/^(approve|reject|client_cancel)_(\d+)$/);
  if (bookingMatch) {
    return {
      action: bookingMatch[1] as BookingCallbackResult['action'],
      bookingId: Number(bookingMatch[2]),
    };
  }

  // Phase 7: billing action pattern — IDs only, never prices in callback_data (T-07-05)
  const billingMatch = data?.match(
    /^billing:(pkg_confirm|pkg_cancel|client|package|mem_confirm|mem_cancel):(\d+)(?::(\d+))?$/
  );
  if (billingMatch) {
    return {
      action: `billing:${billingMatch[1]}` as BillingCallbackResult['action'],
      firstId: Number(billingMatch[2]),
      optionalSecondId: billingMatch[3] ? Number(billingMatch[3]) : undefined,
    };
  }

  // Phase 13: slotless request action pattern
  const slotlessMatch = data?.match(/^slotless:(req_approve|req_reject):(\d+)$/);
  if (slotlessMatch) {
    return {
      action: `slotless:${slotlessMatch[1]}` as SlotlessCallbackResult['action'],
      slotlessRequestId: Number(slotlessMatch[2]),
    };
  }

  // Phase 14: renewal nudge batch approval pattern
  const renewalMatch = data?.match(/^renewal:(approve|skip):(\d+)$/);
  if (renewalMatch) {
    return {
      action: `renewal:${renewalMatch[1]}` as RenewalCallbackResult['action'],
      businessId: Number(renewalMatch[2]),
    };
  }

  // Phase 20: escalation callback pattern
  // escl:approve:<instanceId>:<clientTelegramId>  — approve exception (instanceId present)
  // escl:reply:<clientTelegramId>                 — send reply prompt to admin
  const escalationMatch = data?.match(/^escl:(approve|reply):(\d+)(?::(\d+))?$/);
  if (escalationMatch) {
    const action = escalationMatch[1] as 'approve' | 'reply';
    if (action === 'approve') {
      // approve form: escl:approve:<instanceId>:<clientTelegramId>
      return {
        escalationAction: 'approve',
        instanceId: Number(escalationMatch[2]),
        clientTelegramId: escalationMatch[3] ?? '',
      };
    } else {
      // reply form: escl:reply:<clientTelegramId>
      return {
        escalationAction: 'reply',
        clientTelegramId: String(escalationMatch[2]),
      };
    }
  }

  // Phase 17: admin menu callback pattern — menu:<action>[:<numericId>]
  // The menuAction discriminant is unique across all result types (RESEARCH.md Pitfall 1).
  const menuMatch = data?.match(/^menu:([\w:]+?)(?::(\d+))?$/);
  if (menuMatch) {
    return {
      menuAction: menuMatch[1],
      id: menuMatch[2] ? Number(menuMatch[2]) : undefined,
    };
  }

  // Phase 18: client menu callback pattern — cmenu:<action>[:<numericId>]
  // The clientMenuAction discriminant is unique across all existing result types (RESEARCH.md Pitfall 1).
  const clientMenuMatch = data?.match(/^cmenu:([\w:]+?)(?::(\d+))?$/);
  if (clientMenuMatch) {
    return {
      clientMenuAction: clientMenuMatch[1],
      id: clientMenuMatch[2] ? Number(clientMenuMatch[2]) : undefined,
    };
  }

  // Phase 22: owner approve/reject on a session-class booking — sbk:<approve|reject>:<bookingId>
  const sbkMatch = data?.match(/^sbk:(approve|reject):(\d+)$/);
  if (sbkMatch) {
    return {
      sbkAction: sbkMatch[1] as 'approve' | 'reject',
      bookingId: Number(sbkMatch[2]),
    };
  }

  // Quick task 261102-az0: owner approve/reject on an entire rebook batch —
  // rbk:<approve|reject>:<rebookGroupId>
  const rbkMatch = data?.match(/^rbk:(approve|reject):(\d+)$/);
  if (rbkMatch) {
    return {
      rbkAction: rbkMatch[1] as 'approve' | 'reject',
      rebookGroupId: Number(rbkMatch[2]),
    };
  }

  // Phase 26 (CONF-01): owner confirm/abort tap on a free-chat destructive
  // tool-call confirmation — otc:<action>:<id>[:<secondId>]:<yes|no>
  const otcMatch = data?.match(/^otc:(svc_del|svc_price|hrs_close|assign):(\d+)(?::(\d+))?:(yes|no)$/);
  if (otcMatch) {
    return {
      otcAction: otcMatch[1] as OwnerToolConfirmCallbackResult['otcAction'],
      id: Number(otcMatch[2]),
      secondId: otcMatch[3] ? Number(otcMatch[3]) : undefined,
      confirmed: otcMatch[4] === 'yes',
    };
  }

  // Phase 27 (COMP-01/COMP-02): client tap on the hard consent gate —
  // consent:yes / consent:no.
  const consentMatch = data?.match(/^consent:(yes|no)$/);
  if (consentMatch) {
    return { consentAction: consentMatch[1] as 'yes' | 'no' };
  }

  return null;
}

// OWNER_APPROVE_ACK_GREEK / OWNER_REJECT_ACK_GREEK removed (WR-01/WR-04):
// answerCallbackQuery now dismisses the spinner without text to prevent false
// confirmation for non-owners. If action-specific text is added back later,
// restore these constants and call answerCallbackQuery after ownership + CAS.
const CLIENT_REJECT_NOTICE_GREEK =
  'Δυστυχώς η επιχείρηση δεν μπόρεσε να επιβεβαιώσει το ραντεβού σας. Δοκιμάστε άλλη ώρα.';

// Phase 27 (COMP-01/COMP-02, D-02): acknowledges a client's Όχι tap on the
// consent gate. The gate re-appears on their very next message — this text
// makes that recoverability explicit rather than leaving a silent dead end.
const CONSENT_DECLINE_ACK_GREEK =
  'Εντάξει, δεν αποθηκεύσαμε τα στοιχεία σας. Στείλτε μας μήνυμα οποτεδήποτε αν αλλάξετε γνώμη.';

// Client tap handler for the 🚫 Ακύρωση κράτησης inline-keyboard button.
// Validates client ownership via clientPhone, cancels the booking, removes the
// calendar event (best-effort), and notifies the owner.
async function handleClientCancelCallback(
  bookingId: number,
  senderTelegramId: string
): Promise<void> {
  const booking = await findBookingByIdUnscoped(bookingId);
  if (!booking) return;

  // Client ownership: clientPhone stores Telegram user ID as string
  if (booking.clientPhone !== senderTelegramId) {
    logger.warn({ bookingId, senderTelegramId }, 'client_cancel from non-client, ignoring');
    return;
  }

  const CANCELLABLE = ['pending_owner_approval', 'confirmed'];
  if (!CANCELLABLE.includes(booking.bookingStatus)) return;

  await updateBookingStatus(booking.id, 'cancelled');

  // Phase 8: credit restore (SESS-02/D-03) — after updateBookingStatus, before notifications
  const membershipId = await findMembershipByBooking(booking.id);
  if (membershipId !== null) {
    await restoreCredit(membershipId, booking.id, `booking:${booking.id}:credit`);
  }

  const business = await findBusinessById(booking.businessId);
  const service = await findServiceById(booking.businessId, booking.serviceId);

  // Best-effort calendar delete
  try {
    if (business) await deleteBookingFromCalendar(booking, business);
  } catch (err) {
    logger.error({ err, bookingId }, 'Client cancel: calendar delete failed (best-effort)');
  }

  // Notify owner
  try {
    if (business?.ownerTelegramId) {
      const ownerText = `Ακύρωση ραντεβού από πελάτη:\nΥπηρεσία: ${service?.name ?? 'άγνωστη'}\nΗμερομηνία: ${booking.calendarDate}\nΏρα: ${booking.calendarTime}\nΠελάτης: ${booking.clientPhone}`;
      await sendTelegramMessage(business.ownerTelegramId, ownerText);
    }
  } catch (err) {
    logger.error({ err, bookingId }, 'Client cancel: owner notification failed (best-effort)');
  }

  // D-03: only a booking that was confirmed ever got a calendar link, so only
  // then do we tell the client to remove the event themselves (no client-calendar API call).
  await sendTelegramMessage(
    senderTelegramId,
    appendCancelCalendarNote('Το ραντεβού σας ακυρώθηκε.', booking.bookingStatus === 'confirmed')
  );
}

/**
 * Quick task 261102-az0: approves one pending session booking. Extracted
 * from the single-booking sbkAction branch so the new batched rbkAction
 * branch (owner approves an entire rebook group in one tap) can reuse the
 * exact same CAS/cascade/calendar/client-notify logic without duplicating
 * it. Message-sending stays the CALLER's job (not done here) — this is
 * what lets the group path aggregate into one owner message instead of
 * spamming one per booking.
 */
async function approveSessionBooking(
  bookingId: number,
  business: Business
): Promise<{ ok: true; updated: Booking } | { ok: false; currentStatus: string | null | undefined }> {
  // T-22-03: idempotent CAS — a second tap on an already-resolved booking
  // finds no pending_owner_approval row and returns null, treated as a
  // safe no-op (identical pattern to the existing plain-booking flow).
  const updated = await updateBookingStatusIfPending(bookingId, 'confirmed');
  if (!updated) {
    const currentBooking = await findBookingByIdUnscoped(bookingId);
    return { ok: false, currentStatus: currentBooking?.bookingStatus };
  }

  // Phase 26 (CONF-02/D-03): if this booking is a reschedule's new slot,
  // cascade-cancel the OLD (superseded) booking now that the owner has
  // approved the new one. Mirrors the existing reschedule-cascade pattern
  // elsewhere in this file. No credit restore here — CR-01 fix:
  // rescheduleSessionTool now passes null into bookSessionInstance for
  // the new booking (link-only via linkRescheduledBooking, no fresh
  // deduction), so the old booking's original credit is still the only
  // one ever spent for this reschedule; restoring it now would refund a
  // credit that was genuinely consumed for the attended session.
  if (updated.rescheduledFromBookingId) {
    await updateBookingStatus(updated.rescheduledFromBookingId, 'cancelled');
    try {
      const oldBooking = await findBookingByIdUnscoped(updated.rescheduledFromBookingId);
      if (oldBooking) await deleteBookingFromCalendar(oldBooking, business);
    } catch (err) {
      logger.error(
        { err, bookingId: updated.rescheduledFromBookingId },
        "sbk approve: failed to delete superseded booking's calendar event"
      );
    }
  }

  // Booking just became confirmed (D-05): owner calendar sync + client link via
  // the single helper (D-01/D-02). Phase 26 reschedule approval reuses this call.
  const calendarOutcome = await processBookingConfirmedForCalendar({ booking: updated, business });
  try {
    await sendTelegramMessage(
      updated.clientPhone,
      `Η κράτησή σας εγκρίθηκε από τον διαχειριστή! Θα σας δούμε σύντομα.${calendarOutcome.clientCalendarMessage}`
    );
  } catch (err) {
    logger.error({ err, bookingId: updated.id }, 'sbk approve: client notification failed (best-effort)');
  }

  return { ok: true, updated };
}

/**
 * Quick task 261102-az0: rejects one pending session booking. Extracted
 * from the single-booking sbkAction branch — see approveSessionBooking's
 * docstring above for the shared-helper rationale.
 */
async function rejectSessionBooking(
  bookingId: number,
  business: Business
): Promise<{ ok: true; updated: Booking } | { ok: false; currentStatus: string | null | undefined }> {
  const updated = await updateBookingStatusIfPending(bookingId, 'rejected');
  if (!updated) {
    const currentBooking = await findBookingByIdUnscoped(bookingId);
    return { ok: false, currentStatus: currentBooking?.bookingStatus };
  }

  // T-22-04: capacity release + credit restore run inside the ambient
  // withBusinessContext transaction that already wraps this entire
  // handleCallbackQuery call (see handleTelegramWebhookPost) — true
  // single-transaction atomicity, no new wrapper needed here.
  if (updated.sessionInstanceId !== null) {
    await releaseSessionCapacity(updated.sessionInstanceId);
    // CR-01 fix: skip credit restore when this rejected booking is a
    // reschedule's new slot (rescheduledFromBookingId set). A reschedule's
    // new booking is only LINKED to the original's membership ledger row
    // (linkRescheduledBooking, sessionsDeducted: 0) — no fresh credit was
    // ever deducted for it, since the original booking (left untouched on
    // reject, still active) already spent its own credit. findMembershipByBooking
    // would still resolve the linked membership here regardless of the
    // linked row's sessionsDeducted value, so restoring unconditionally
    // would hand the client back a credit they never actually lost.
    // Only a genuinely fresh (non-reschedule) booking — whose own credit
    // really was deducted at creation time — should be restored on reject.
    if (!updated.rescheduledFromBookingId) {
      const membershipId = await findMembershipByBooking(updated.id);
      if (membershipId !== null) {
        await restoreCredit(membershipId, updated.id, `booking:${updated.id}:credit`);
      }
    }
  }

  try {
    await sendTelegramMessage(updated.clientPhone, 'Δυστυχώς η αίτησή σας απορρίφθηκε. Δοκιμάστε άλλη ώρα.');
  } catch (err) {
    logger.error({ err, bookingId: updated.id }, 'sbk reject: client notification failed (best-effort)');
  }

  return { ok: true, updated };
}

// Owner tap handler for the Αποδοχή/Απόρριψη inline-keyboard buttons
// (Plan 02-02/02-04 sent them, this is what makes tapping them do something —
// D-08). Never touches `res` directly; the caller sends the HTTP response.
async function handleCallbackQuery(
  callbackQuery: TelegramCallbackQuery,
  senderTelegramId: string,
  business: Business
): Promise<void> {
  const parsed = parseCallbackData(callbackQuery.data);

  // Debug (db-connection-churn-and-transaction-scope, 261205-k13): the caller
  // (handleTelegramWebhookPost) now calls answerCallbackQuery BEFORE opening
  // this function's wrapping withBusinessContext transaction, so a
  // late/expired callback_query token ("query is too old") can no longer
  // trigger a rollback of DB work already performed inside this dispatch.
  // Previously this was the first statement here, running as the first
  // thing inside the already-open transaction (RESEARCH.md Pitfall 4).

  if (!parsed) {
    logger.warn({ data: callbackQuery.data }, 'Malformed callback_query data');
    // D-05 Layer 1: previously a fully silent drop (beyond the automatic
    // spinner-dismiss above) — a stale/expired button tap or Telegram
    // redelivering old callback_query data now gets a Greek recovery
    // message with a working back-to-menu button instead of a dead end.
    // Identity check mirrors the escalationAction/menuAction/sbkAction
    // branches' exact `business.ownerTelegramId === senderTelegramId`
    // idiom used elsewhere in this file.
    const isAdmin = isSenderOwner(business, senderTelegramId);
    const keyboard: InlineKeyboard = [
      [
        {
          text: isAdmin ? BACK_MENU_LABELS.ADMIN : BACK_MENU_LABELS.CLIENT,
          callback_data: isAdmin ? 'menu:root' : 'cmenu:root',
        },
      ],
    ];
    await sendTelegramMessageWithKeyboard(senderTelegramId, 'Η ενέργεια δεν αναγνωρίστηκε.', keyboard);
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 27 (COMP-01/COMP-02): client tap on the hard consent gate.
  // Discriminant: 'consentAction' in result → ConsentCallbackResult
  // T-27-04: no ids in callback_data — the UPDATE targets exactly
  // (business.id, senderTelegramId), both derived from authenticated context.
  // ---------------------------------------------------------------------------
  if ('consentAction' in parsed) {
    const consentResult = parsed as ConsentCallbackResult;
    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    if (consentResult.consentAction === 'yes') {
      await updateClientConsentGiven(business.id, senderTelegramId, true);
      await showClientRootMenu(senderTelegramId, business);
    } else {
      await sendTelegramMessage(senderTelegramId, CONSENT_DECLINE_ACK_GREEK);
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 20: Escalation callback routing (ESCL-03)
  // Discriminant: 'escalationAction' in result → EscalationCallbackResult
  // Cross-tenant guard: reuse the webhook-scoped `business` (HMAC-verified upstream,
  // one business per bot) rather than re-deriving via findBusinessByOwnerTelegramId,
  // which has no uniqueness guarantee if one Telegram account owns multiple businesses.
  // ---------------------------------------------------------------------------
  if ('escalationAction' in parsed) {
    const escl = parsed as EscalationCallbackResult;
    if (!isSenderOwner(business, senderTelegramId)) {
      logger.warn({ senderTelegramId }, 'escl callback from non-owner, ignoring');
      return;
    }
    const ownerBusiness = business;

    if (escl.escalationAction === 'approve') {
      // Approve-exception: book instanceId for clientTelegramId bypassing enforcement,
      // still subject to capacity DB lock (bookSessionInstance's SELECT FOR UPDATE).
      if (!escl.instanceId || !escl.clientTelegramId) {
        await sendTelegramMessage(senderTelegramId, 'Σφάλμα: ελλιπή δεδομένα εξαίρεσης.');
        return;
      }

      // Resolve serviceId from instanceId via the businessId-scoped D-06
      // helper (replaces the old ad-hoc, businessId-unscoped Drizzle join —
      // T-29-06: incidentally closes a cross-business information-read gap,
      // since a crafted instanceId belonging to another business now
      // resolves to null instead of leaking that business's serviceId).
      const session = await findSessionInstanceById(ownerBusiness.id, escl.instanceId);
      if (!session) {
        await sendTelegramMessage(senderTelegramId, 'Το μάθημα δεν βρέθηκε.');
        return;
      }
      const serviceId = session.serviceId;

      const idempotencyKey = `escl:approve:${escl.clientTelegramId}:${escl.instanceId}`;
      const result = await bookSessionInstance(
        ownerBusiness.id,
        escl.instanceId,
        escl.clientTelegramId,
        serviceId,
        idempotencyKey,
        null,   // activeMembership=null: bypass enforcement, use no-deduction path
        // Phase 22 changed bookSessionInstance's default to pending_owner_approval;
        // this call site must override it since the owner already approved this
        // exception via the escl: keyboard tap.
        'confirmed'
      );

      if (!result || result.status !== 'success') {
        const msg =
          result?.status === 'full'
            ? 'Δεν ήταν δυνατή η εξαίρεση: το μάθημα παραμένει πλήρες.'
            : 'Δεν ήταν δυνατή η εξαίρεση: το μάθημα δεν βρέθηκε ή δεν ανήκει σε αυτή την επιχείρηση.';
        await sendTelegramMessage(senderTelegramId, msg);
        return;
      }

      // Booking just became confirmed (owner-approved exception): calendar sync +
      // client link via the single helper (D-01/D-02; Phase 26 reuses this call).
      // Cross-tenant guard: the re-read booking must belong to the owner's business.
      let calendarMessage = '';
      if (result.bookingId !== undefined) {
        try {
          const confirmedBooking = await findBookingByIdUnscoped(result.bookingId);
          if (confirmedBooking && confirmedBooking.businessId === ownerBusiness.id) {
            const outcome = await processBookingConfirmedForCalendar({
              booking: confirmedBooking,
              business: ownerBusiness,
            });
            calendarMessage = outcome.clientCalendarMessage;
          }
        } catch (err) {
          logger.error({ err, bookingId: result.bookingId }, 'escl approve: calendar processing failed (best-effort)');
        }
      }

      // Notify client of approval
      try {
        await botTokenStore.run(ownerBusiness.botToken!, async () => {
          await sendTelegramMessage(
            escl.clientTelegramId,
            `Η κράτησή σας εγκρίθηκε από τον διαχειριστή! Θα σας δούμε σύντομα.${calendarMessage}`
          );
        });
      } catch (err) {
        logger.error({ err }, 'escl approve: client notification failed (best-effort)');
      }
      await sendTelegramMessage(senderTelegramId, 'Εξαίρεση εγκρίθηκε. Η κράτηση δημιουργήθηκε.');

    } else {
      // Reply action: stage the pending reply (Phase 28, D-01/D-02) then
      // prompt the admin to type a message to the client. The owner's next
      // free-text message is intercepted and relayed in handleFoundBusiness's
      // owner branch, before the aiOwnerAgent call. CR-01: scoped by
      // ownerBusiness.id (the webhook-scoped, HMAC-verified business already
      // available here) so a reply staged for this business can never be
      // consumed by an unrelated message sent to a different business's bot
      // under the same Telegram account.
      stagePendingReply(ownerBusiness.id, senderTelegramId, escl.clientTelegramId);
      await sendTelegramMessage(
        senderTelegramId,
        `Γράψε το μήνυμα που θέλεις να στείλεις στον πελάτη (${escl.clientTelegramId}) και αποστολή.`
      );
    }

    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 17: Admin menu callback routing (AMENU-01, AMENU-06)
  // Discriminant: 'menuAction' in result → MenuCallbackResult
  // Cross-tenant guard: reuse the webhook-scoped `business` (HMAC-verified upstream,
  // one business per bot) rather than re-deriving via findBusinessByOwnerTelegramId,
  // which has no uniqueness guarantee if one Telegram account owns multiple businesses.
  // Placed BEFORE the 'action' check so TypeScript narrows cleanly —
  // MenuCallbackResult has no 'action' field; checking it first excludes it
  // from the union before any 'parsed.action' reference below.
  // ---------------------------------------------------------------------------
  if ('menuAction' in parsed) {
    const menuResult = parsed as MenuCallbackResult;
    if (!isSenderOwner(business, senderTelegramId)) {
      logger.warn({ senderTelegramId }, 'menu callback from non-owner, ignoring');
      return;
    }
    // WR-01 fix: mirror the '/menu' text-command's D-03 behavior — navigating
    // via an inline "back to menu" (or any other still-active menu) button
    // tap must cancel a stale pending reply too, not just the typed /menu
    // command. Telegram does not auto-clear old inline keyboards, so a
    // previously-sent menu message stays tappable; without this, tapping it
    // while a reply is staged leaves the pending reply intact and the
    // owner's next free-text message still relays to the earlier escalating
    // client.
    clearPendingReply(business.id, senderTelegramId);
    // Clear old keyboard before sending sub-menu (RESEARCH.md Pitfall 6)
    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    await handleMenuCallback(menuResult, business, senderTelegramId);
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 18: Client menu callback routing (CMENU-01, CMENU-02, CMENU-03, CMENU-04, CMENU-05)
  // Discriminant: 'clientMenuAction' in result → ClientMenuCallbackResult
  // business is passed in from handleCallbackQuery (HMAC-verified upstream).
  // ---------------------------------------------------------------------------
  if ('clientMenuAction' in parsed) {
    const clientResult = parsed as ClientMenuCallbackResult;
    // Inert calendar cells (book:none) must leave the grid in place.
    if (clientResult.clientMenuAction === 'book:none') return;
    // Picker toggles edit the keyboard in place, so don't clear it first.
    const isPickToggle = /^book:pick:\d+$/.test(clientResult.clientMenuAction);
    if (callbackQuery.message?.message_id && !isPickToggle) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    await handleClientMenuCallback(clientResult, business, senderTelegramId, callbackQuery.message?.message_id);
    return;
  }

  // ---------------------------------------------------------------------------
  // Quick task 260908-dwj: status-aware sbk: approve/reject CAS-miss messaging.
  // currentStatus MUST come from a FRESH findBookingByIdUnscoped lookup taken
  // AFTER an updateBookingStatusIfPending CAS miss — never from the pre-CAS
  // `targetBooking` snapshot read earlier in the sbkAction block (used for the
  // T-22-02 cross-tenant guard), since a race could change the booking's
  // status between those two reads.
  // ---------------------------------------------------------------------------
  function resolveSbkCasFailureMessage(currentStatus: string | null | undefined): string {
    switch (currentStatus) {
      case 'expired':
        return 'Η κράτηση έληξε αυτόματα (πέρασαν 2 ώρες χωρίς απάντηση). Ζητήστε από τον πελάτη να κάνει νέα κράτηση.';
      case 'confirmed':
        return 'Η κράτηση έχει ήδη εγκριθεί.';
      case 'cancelled':
      case 'rejected':
        return 'Η κράτηση έχει ήδη απορριφθεί.';
      default:
        return 'Η κράτηση δεν βρέθηκε ή έχει ήδη επεξεργαστεί.';
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 22: Session booking owner approve/reject routing (OWNR-05/06/07)
  // Discriminant: 'sbkAction' in result → SessionBookingCallbackResult
  // T-22-01/T-22-02/T-22-03: owner-only + same-business + idempotent-CAS
  // guards, in that order, before any DB mutation runs.
  // ---------------------------------------------------------------------------
  if ('sbkAction' in parsed) {
    const sbk = parsed as SessionBookingCallbackResult;

    // T-22-01: owner-only guard — reuse the webhook-scoped, HMAC-verified
    // `business` param (mirrors the escalationAction branch's own guard),
    // never re-derived via findBusinessByOwnerTelegramId.
    if (!isSenderOwner(business, senderTelegramId)) {
      logger.warn({ senderTelegramId }, 'sbk callback from non-owner, ignoring');
      return;
    }

    // T-22-02: cross-tenant guard — findBookingByIdUnscoped is intentionally
    // unscoped by business; this explicit businessId check is what makes
    // that safe (never re-derived via findBusinessByOwnerTelegramId, which
    // has no uniqueness guarantee if one Telegram account owns multiple
    // businesses).
    const targetBooking = await findBookingByIdUnscoped(sbk.bookingId);
    if (!targetBooking || targetBooking.businessId !== business.id) {
      logger.warn(
        { bookingId: sbk.bookingId, businessId: business.id, senderTelegramId },
        'sbk callback for booking outside this business, ignoring'
      );
      return;
    }

    const result =
      sbk.sbkAction === 'approve'
        ? await approveSessionBooking(sbk.bookingId, business)
        : await rejectSessionBooking(sbk.bookingId, business);

    if (!result.ok) {
      await sendTelegramMessage(senderTelegramId, resolveSbkCasFailureMessage(result.currentStatus));
      return;
    }

    await sendTelegramMessage(
      senderTelegramId,
      sbk.sbkAction === 'approve' ? 'Κράτηση εγκρίθηκε.' : 'Κράτηση απορρίφθηκε.'
    );

    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Quick task 261102-az0 (R5/R6, T-quick-01): batched rebook-group owner
  // approval/rejection — one tap resolves every booking in the group.
  // Discriminant: 'rbkAction' in result → RebookGroupCallbackResult
  // ---------------------------------------------------------------------------
  if ('rbkAction' in parsed) {
    const rbk = parsed as RebookGroupCallbackResult;

    // Owner-only guard, identical ordering to the sbkAction branch above.
    if (!isSenderOwner(business, senderTelegramId)) {
      logger.warn({ senderTelegramId }, 'rbk callback from non-owner, ignoring');
      return;
    }

    // businessId-scoped lookup IS the cross-tenant guard (T-quick-01) — a
    // crafted rebookGroupId belonging to another tenant's batch resolves to
    // an empty array, never another business's rows.
    const groupBookings = await findBookingsByRebookGroupId(business.id, rbk.rebookGroupId);
    if (groupBookings.length === 0) {
      await sendTelegramMessage(senderTelegramId, 'Η ομάδα κρατήσεων δεν βρέθηκε.');
      return;
    }

    let successCount = 0;
    for (const booking of groupBookings) {
      const result =
        rbk.rbkAction === 'approve'
          ? await approveSessionBooking(booking.id, business)
          : await rejectSessionBooking(booking.id, business);
      if (result.ok) successCount += 1;
    }

    await sendTelegramMessage(
      senderTelegramId,
      `Κράτηση ομάδας: ${successCount} από ${groupBookings.length} ${
        rbk.rbkAction === 'approve' ? 'εγκρίθηκαν' : 'απορρίφθηκαν'
      }.`
    );

    // The ONE shared owner message every booking in the group was stamped
    // with via updateBookingOwnerMessageId (client-menu.ts's
    // handleRebookExecute) — no extra DB read needed to find it.
    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 26 (CONF-01): owner confirm/abort tap on a free-chat destructive
  // tool-call confirmation (delete_service, update_service_price, close_day,
  // assign_client_to_session). cancel_session's free-chat confirmation is NOT
  // routed here — it reuses the existing menuAction branch above (D-04).
  // Discriminant: 'otcAction' in result → OwnerToolConfirmCallbackResult
  // ---------------------------------------------------------------------------
  if ('otcAction' in parsed) {
    const otc = parsed as OwnerToolConfirmCallbackResult;
    // Owner-only guard, mirroring every other owner-only branch's exact style
    // (menuAction/sbkAction): reuse the webhook-scoped, HMAC-verified
    // `business` param rather than re-deriving via
    // findBusinessByOwnerTelegramId.
    if (!isSenderOwner(business, senderTelegramId)) {
      logger.warn({ senderTelegramId }, 'otc callback from non-owner, ignoring');
      return;
    }
    // Clear old keyboard before executing (matches the menuAction branch's
    // exact pattern).
    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    // Structurally identical to OwnerToolConfirmParams — passed straight
    // through, no field-by-field reconstruction needed.
    await handleOwnerToolConfirmCallback(otc as OwnerToolConfirmParams, business, senderTelegramId);
    return;
  }

  if (parsed.action === 'client_cancel') {
    await handleClientCancelCallback(parsed.bookingId, senderTelegramId);
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 7: Billing callback routing (T-07-01, T-07-05, T-07-06)
  // Discriminant: 'firstId' in result → BillingCallbackResult
  // ---------------------------------------------------------------------------
  if ('firstId' in parsed) {
    const { firstId, optionalSecondId } = parsed;
    logger.debug({ action: parsed.action, firstId, optionalSecondId }, 'Billing callback parsed');

    // T-07-01: resolve business from owner's Telegram ID before any mutation.
    // T-07-06: businessId is derived from authenticated senderTelegramId, not
    // from untrusted callback_data, to prevent multi-tenant data leaks.
    const ownerBusiness = await findBusinessByOwnerTelegramId(senderTelegramId);
    if (!ownerBusiness) {
      logger.warn({ senderTelegramId, action: parsed.action }, 'billing callback from unregistered owner, ignoring');
      return;
    }
    const businessId = ownerBusiness.id;

    if (parsed.action === 'billing:client') {
      // Client selected → show package selection keyboard
      await showPackageSelection(businessId, senderTelegramId, firstId);
    } else if (parsed.action === 'billing:package') {
      // Package selected → show membership confirmation
      if (optionalSecondId === undefined) {
        logger.warn({ data: callbackQuery.data }, 'billing:package callback missing packageId, ignoring');
        return;
      }
      await showMembershipConfirmation(businessId, senderTelegramId, firstId, optionalSecondId);
    } else if (parsed.action === 'billing:mem_confirm') {
      // Owner confirmed membership → create membership record
      if (optionalSecondId === undefined) {
        logger.warn({ data: callbackQuery.data }, 'billing:mem_confirm callback missing packageId, ignoring');
        return;
      }
      await handleConfirmMembership(businessId, firstId, optionalSecondId, senderTelegramId, callbackQuery.id);
      if (callbackQuery.message?.message_id) {
        await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
      }
    } else if (parsed.action === 'billing:mem_cancel') {
      // Owner cancelled payment flow
      await sendTelegramMessage(senderTelegramId, '❌ Ακυρώθηκε η πληρωμή.');
      if (callbackQuery.message?.message_id) {
        await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
      }
    } else if (parsed.action === 'billing:pkg_confirm') {
      // Owner confirmed package creation → activate pending package
      await handleConfirmPackage(firstId, businessId, senderTelegramId, callbackQuery.id);
      if (callbackQuery.message?.message_id) {
        await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
      }
    } else if (parsed.action === 'billing:pkg_cancel') {
      // Owner cancelled package creation → delete pending package
      await handleCancelPackage(firstId, businessId, senderTelegramId, callbackQuery.id);
      if (callbackQuery.message?.message_id) {
        await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
      }
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Phase 13: Slotless request callback routing (SLOT-03, SLOT-04)
  // Discriminant: 'slotlessRequestId' in result → SlotlessCallbackResult
  // ---------------------------------------------------------------------------
  if ('slotlessRequestId' in parsed) {
    const slotlessResult = parsed as SlotlessCallbackResult;
    // T-13-07: resolve business from owner's Telegram ID (cross-tenant guard)
    const ownerBusiness = await findBusinessByOwnerTelegramId(senderTelegramId);
    if (!ownerBusiness) {
      logger.warn({ senderTelegramId, action: slotlessResult.action }, 'slotless callback from unregistered owner, ignoring');
      return;
    }

    if (slotlessResult.action === 'slotless:req_approve') {
      const result = await approveSlotlessRequest(slotlessResult.slotlessRequestId, ownerBusiness.id);
      if (result === null) {
        await sendTelegramMessage(senderTelegramId, 'Δεν ήταν δυνατή η έγκριση: η συνδρομή του πελάτη έχει λήξει ή το αίτημα δεν ισχύει πλέον.');
      } else {
        const { booking, request } = result;
        // Booking just became confirmed (committed in its own transaction): calendar
        // sync + client link via the single helper (D-01/D-02; Phase 26 reuses this call).
        const calendarOutcome = await processBookingConfirmedForCalendar({
          booking: booking as unknown as Booking,
          business: ownerBusiness,
        });
        try {
          await sendTelegramMessage(
            booking.clientPhone,
            `Το αίτημα σας εγκρίθηκε! Η κράτησή σας επιβεβαιώθηκε για ${booking.calendarDate} στις ${booking.calendarTime}.${calendarOutcome.clientCalendarMessage}`
          );
        } catch (err) {
          logger.error({ err, bookingId: booking.id }, 'Slotless approval client notification failed (best-effort)');
        }
        await sendTelegramMessage(senderTelegramId, `✅ Εγκρίθηκε. Κράτηση #${booking.id} δημιουργήθηκε.`);
        void request; // request is logged implicitly via approveSlotlessRequest
      }
    } else {
      // slotless:req_reject
      const request = await rejectSlotlessRequest(slotlessResult.slotlessRequestId);
      if (request === null) {
        await sendTelegramMessage(senderTelegramId, 'Το αίτημα δεν βρέθηκε ή έχει ήδη επιλυθεί.');
      } else {
        try {
          await sendTelegramMessage(
            request.clientPhone,
            'Το αίτημα κράτησής σας δεν εγκρίθηκε. Παρακαλώ επικοινωνήστε με την επιχείρηση για εναλλακτικές ώρες.'
          );
        } catch (err) {
          logger.error({ err, requestId: request.id }, 'Slotless rejection client notification failed (best-effort)');
        }
        await sendTelegramMessage(senderTelegramId, '❌ Απορρίφθηκε.');
      }
    }

    // Clear keyboard regardless of outcome
    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    return;
  }

  // Discriminant: 'businessId' in result with 'renewal:' prefix → RenewalCallbackResult
  if ('businessId' in parsed) {
    const renewalResult = parsed as RenewalCallbackResult;
    // T-14-01: cross-tenant guard — verify senderTelegramId owns the business in callback_data.
    const ownerBusiness = await findBusinessByOwnerTelegramId(senderTelegramId);
    if (!ownerBusiness || ownerBusiness.id !== renewalResult.businessId) {
      logger.warn({ senderTelegramId, businessId: renewalResult.businessId }, 'renewal callback from non-owner, ignoring');
      return;
    }

    const phones = pendingRenewalBatches.get(renewalResult.businessId) ?? [];
    pendingRenewalBatches.delete(renewalResult.businessId);

    if (renewalResult.action === 'renewal:approve' && phones.length > 0) {
      let sent = 0;
      for (const phone of phones) {
        try {
          await botTokenStore.run(ownerBusiness.botToken!, async () => {
            await sendTelegramMessage(
              phone,
              'Υπενθύμιση: Τα μαθήματά σας τελειώνουν σύντομα! Επικοινωνήστε για ανανέωση.'
            );
          });
          sent += 1;
        } catch (err) {
          logger.error({ err, phone, businessId: ownerBusiness.id }, 'Renewal nudge to client failed (best-effort)');
        }
      }
      await sendTelegramMessage(senderTelegramId, `✅ Στάλθηκαν ειδοποιήσεις σε ${sent} πελάτες.`);
    } else {
      await sendTelegramMessage(senderTelegramId, 'Παραλείφθηκε. Δεν στάλθηκαν ειδοποιήσεις.');
    }

    if (callbackQuery.message?.message_id) {
      await editTelegramMessageReplyMarkup(senderTelegramId, callbackQuery.message.message_id, []);
    }
    return;
  }

  const booking = await findBookingByIdUnscoped(parsed.bookingId);
  if (!booking) {
    logger.warn({ bookingId: parsed.bookingId }, 'callback_query for unknown booking');
    // D-05: this legacy approve_/reject_ path is reached only via the
    // owner-only Έγκριση/Απόρριψη button (client_cancel is handled earlier
    // in handleClientCancelCallback), so it always uses the ADMIN label
    // unconditionally — no ownership check needed here, none existed
    // before and none is needed for a pure "was it found" branch.
    const keyboard: InlineKeyboard = [[{ text: BACK_MENU_LABELS.ADMIN, callback_data: 'menu:root' }]];
    await sendTelegramMessageWithKeyboard(senderTelegramId, 'Η κράτηση δεν βρέθηκε.', keyboard);
    return;
  }

  // findBookingByIdUnscoped is intentionally unscoped by business (T-02-20) —
  // this immediate ownership check is what makes that safe. A non-owner
  // tapping a booking they somehow reference is ignored, never defaulted to
  // any action (T-02-17).
  // Named bookingBusiness to avoid shadowing the `business` parameter (added in Phase 18).
  const bookingBusiness = await findBusinessById(booking.businessId);
  if (!bookingBusiness || !isSenderOwner(bookingBusiness, senderTelegramId)) {
    logger.warn(
      { bookingId: booking.id, senderTelegramId },
      'callback_query from non-owner, ignoring'
    );
    return;
  }
  // The real owner's chat id — NOT senderTelegramId — since editTelegramMessageReplyMarkup
  // below targets a specific messageId that only exists in the real owner's chat history
  // (the notification originally sent to them), regardless of a /testrole override.
  const ownerTelegramId = bookingBusiness.ownerTelegramId ?? senderTelegramId;

  // Atomic compare-and-swap (WR-05): this single DB call is now the SOLE
  // gate for whether notify/cascade/button-clear run below. It replaces the
  // old read-then-write pre-check (read booking.bookingStatus, check it in
  // application code, THEN mutate separately), which left a race window
  // where two near-simultaneous taps — or Telegram redelivering the same
  // callback_query — could both pass the check and both notify the client.
  // The WHERE clause inside updateBookingStatusIfPending only matches a row
  // still `pending_owner_approval`, so of two racing callers, only the
  // first gets a non-null row back; the second gets null and is ignored
  // here, exactly like the old already-resolved re-tap case.
  const newStatus = parsed.action === 'approve' ? 'confirmed' : 'rejected';
  const updated = await updateBookingStatusIfPending(booking.id, newStatus);
  if (!updated) {
    logger.info(
      { bookingId: booking.id },
      'callback_query lost the race or booking already resolved, ignoring'
    );
    return;
  }

  if (parsed.action === 'approve') {
    if (updated.rescheduledFromBookingId) {
      // Reschedule cascade: confirming the new booking also releases the
      // original slot it replaced. This targets a DIFFERENT booking row
      // than the one just compare-and-swapped, so it stays a plain,
      // unconditional updateBookingStatus call.
      await updateBookingStatus(updated.rescheduledFromBookingId, 'cancelled');
      // Best-effort delete of the superseded booking's Calendar event
      // (D-15: never rethrows, a failure here is retried by the poller).
      try {
        const oldBooking = await findBookingByIdUnscoped(updated.rescheduledFromBookingId);
        if (oldBooking) await deleteBookingFromCalendar(oldBooking, bookingBusiness);
      } catch (err) {
        logger.error(
          { err, bookingId: updated.rescheduledFromBookingId },
          "Failed to delete superseded booking's calendar event"
        );
      }
    }
    const service = await findServiceById(updated.businessId, updated.serviceId);
    // Booking just became confirmed: owner calendar sync + client link via the
    // single helper (D-01/D-02). It never throws, so the client confirmation
    // below and the webhook's 200 are never blocked (D-15). It adds the
    // reschedule note itself when rescheduledFromBookingId is set (D-03).
    // Phase 26 reuses this call.
    const calendarOutcome = await processBookingConfirmedForCalendar({
      booking: updated,
      business: bookingBusiness,
      service,
    });
    await sendTelegramMessageWithKeyboard(
      updated.clientPhone,
      `Το ραντεβού σας επιβεβαιώθηκε! ${service?.name ?? ''}, ${updated.calendarDate} στις ${updated.calendarTime}.${calendarOutcome.clientCalendarMessage}`,
      [[{ text: '🚫 Ακύρωση κράτησης', callback_data: `client_cancel_${updated.id}` }]]
    );
    // D-05: best-effort .ics calendar invite alongside the text confirmation
    // above. sendBookingConfirmationIcs's own contract never throws (Task 1),
    // so no additional try/catch wrapper is needed here.
    if (service) {
      await sendBookingConfirmationIcs(updated.clientPhone, updated, bookingBusiness, service);
    }
  } else {
    // No cascade on reject: the original booking (if any) is left untouched.
    // Phase 8: credit restore (SESS-02/D-03) — after updateBookingStatusIfPending, before client notification
    const membershipId = await findMembershipByBooking(updated.id);
    if (membershipId !== null) {
      await restoreCredit(membershipId, updated.id, `booking:${updated.id}:credit`);
    }
    await sendTelegramMessage(updated.clientPhone, CLIENT_REJECT_NOTICE_GREEK);
  }

  if (updated.ownerTelegramMessageId) {
    await editTelegramMessageReplyMarkup(ownerTelegramId, updated.ownerTelegramMessageId, []);
  }
}

export async function handleTelegramWebhookPost(req: Request, res: Response): Promise<void> {
  // Debug (webhook-hang-no-reply): request-scoped correlation state, hoisted
  // above the try so the outer catch (and its best-effort fallback reply)
  // can use whatever was already discovered before the failure — this is
  // the single most valuable piece of context for reconstructing a request
  // timeline from fly logs after the fact.
  const requestStartedAt = Date.now();
  let updateId: string | undefined;
  let capturedBusiness: Business | undefined;
  let capturedSenderTelegramId: string | undefined;

  logger.info({ webhookIdParam: req.params.webhookId }, 'handleTelegramWebhookPost: entry');

  // Whole body wrapped in try/catch/finally — always return 200 to Telegram
  // so it never retries a message we already handled.
  try {
    // Step 1 — Extract webhookId from route parameter (D-04).
    // req.params values are always strings in Express routing; cast to narrow the type.
    const webhookId = req.params.webhookId as string | undefined;
    if (!webhookId) {
      res.status(400).send('Bad Request');
      return;
    }

    // Step 2 — Business lookup (pre-auth, admin db — per D-04).
    // findBusinessByWebhookId uses the admin db (bypasses RLS) so this lookup
    // works before withBusinessContext is entered. Log only the opaque UUID —
    // never the bot token or secret (STATE.md blocker: D-04).
    // Debug (webhook-hang-no-reply): timed — this is a DB query that runs
    // BEFORE botTokenStore/withBusinessContext, on the plain admin pool
    // (db.ts), so it's a distinct hang candidate from the one inside
    // withBusinessContext.
    const dbLookupStartedAt = Date.now();
    const business = await findBusinessByWebhookId(webhookId);
    logger.info(
      { webhookId, found: !!business, elapsedMs: Date.now() - dbLookupStartedAt },
      'handleTelegramWebhookPost: findBusinessByWebhookId returned'
    );
    if (!business || !business.webhookSecret || !business.botToken) {
      logger.warn({ webhookId }, 'Webhook ID not found or bot credentials incomplete');
      res.status(404).send('Not Found');
      return;
    }
    capturedBusiness = business;

    // Step 3 — Constant-time HMAC verification (per D-06 / T-04-10).
    // crypto.timingSafeEqual throws if buffers have different lengths, so the
    // try/catch maps that case to secretValid=false without leaking timing info.
    // Express headers can be string | string[] — coerce to string for Buffer.from.
    const rawHeader = req.headers['x-telegram-bot-api-secret-token'];
    const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const headerBuffer = Buffer.from(headerValue ?? '');
    const secretBuffer = Buffer.from(business.webhookSecret);
    let secretValid: boolean;
    try {
      secretValid = crypto.timingSafeEqual(headerBuffer, secretBuffer);
    } catch {
      secretValid = false;
    }
    if (!secretValid) {
      logger.warn({ webhookId }, 'Webhook secret verification failed');
      res.status(401).send('Unauthorized');
      return;
    }

    // Step 4 — Bot instance and update parsing.
    const update = req.body as TelegramUpdate;
    const bot = getOrCreateBotInstance(webhookId, business.botToken);
    updateId = String(update.update_id);

    // Early-exit for unsupported Telegram update types (WR-03).
    // Telegram delivers types beyond message/callback_query (edited_message,
    // channel_post, inline_query, poll, my_chat_member, etc.). Without this
    // guard, senderTelegramId becomes '' and updateType becomes 'callback_query',
    // corrupting the dedup log. Return 200 so Telegram never retries.
    if (!update.message && !update.callback_query) {
      logger.info(
        { updateId, updateType: Object.keys(update).filter((k) => k !== 'update_id') },
        'Unsupported Telegram update type, ignoring'
      );
      res.status(200).send('OK');
      return;
    }

    // Step 5 — Per-request context: botTokenStore so callTelegramApi reads the
    // correct bot token. Each DB write uses its own short withBusinessContext so
    // no Neon connection is held open during Gemini API calls — Neon free tier
    // has an idle_in_transaction timeout (~24 s) that kills the connection
    // before multi-round AI processing finishes (T-04-12).
    const boundUpdateId = updateId;
    await botTokenStore.run(business.botToken, async () => {
      const senderTelegramId = String(
        update.message?.from.id ?? update.callback_query?.from.id ?? ''
      );
      capturedSenderTelegramId = senderTelegramId;
      const updateType = update.message ? 'message' : 'callback_query';

      // Log webhookId (opaque UUID), never botToken (D-04 / T-04-11).
      logger.info({ updateId: boundUpdateId, webhookId, senderTelegramId, updateType }, 'Telegram update received');

      // Short transaction: dedup only. AI processing happens outside any
      // transaction; each tool call opens its own withBusinessContext.
      const dedupStartedAt = Date.now();
      const dedupResult = await withBusinessContext(business.id, () =>
        insertOrIgnoreTelegramUpdate(boundUpdateId, business.id, senderTelegramId, updateType)
      );
      logger.info(
        { updateId: boundUpdateId, dedupResult, elapsedMs: Date.now() - dedupStartedAt },
        'handleTelegramWebhookPost: insertOrIgnoreTelegramUpdate returned'
      );

      if (dedupResult === 'ignored') {
        logger.info({ updateId: boundUpdateId }, 'Duplicate Telegram update ignored');
        return;
      }

      // BOT-04: Telegraf as webhook adapter (D-03). No middleware attached in
      // Phase 4 — validates the update structure; dispatch is explicit below.
      const handleUpdateStartedAt = Date.now();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await bot.handleUpdate(update as any);
      logger.info(
        { updateId: boundUpdateId, elapsedMs: Date.now() - handleUpdateStartedAt },
        'handleTelegramWebhookPost: bot.handleUpdate returned'
      );

      if (update.callback_query) {
        // ARCH-03: owner tapping an inline-keyboard button (e.g. the Ναι/Όχι
        // prompts) before onboarding is complete must route to the onboarding
        // state machine, same as a typed message would (see the analogous
        // branch in handleFoundBusiness below) — otherwise the tap is silently
        // dropped by handleCallbackQuery, which only knows post-onboarding
        // menu/booking callback shapes.
        if (isSenderOwner(business, senderTelegramId) && !business.onboardingCompleted) {
          const dispatchStartedAt = Date.now();
          try {
            await answerCallbackQuery(update.callback_query.id);
            if (update.callback_query.message) {
              await editTelegramMessageReplyMarkup(
                senderTelegramId,
                update.callback_query.message.message_id,
                []
              );
            }
            const today = isoDateInAthens(new Date());
            const reply = await aiOnboardingAgent(
              business,
              senderTelegramId,
              update.callback_query.data ?? '',
              today
            );
            if (reply) {
              await sendTelegramMessage(senderTelegramId, reply);
            }
            await withBusinessContext(business.id, () => markTelegramUpdateProcessed(boundUpdateId, business.id));
            logger.info(
              { updateId: boundUpdateId, elapsedMs: Date.now() - dispatchStartedAt },
              'handleTelegramWebhookPost: exit (onboarding callback_query branch)'
            );
          } catch (err) {
            logger.error(
              { err, updateId: boundUpdateId, businessId: business.id, senderTelegramId, elapsedMs: Date.now() - dispatchStartedAt },
              'Onboarding callback_query branch failed'
            );
            try {
              await sendTelegramMessage(senderTelegramId, 'Παρουσιάστηκε πρόβλημα. Δοκιμάστε ξανά σε λίγο.');
            } catch (sendErr) {
              logger.error({ err: sendErr, updateId: boundUpdateId, senderTelegramId }, 'Failed to send fallback error message (onboarding callback_query)');
            }
          }
          return;
        }

        // Non-AI callbacks (booking approval, menu actions, billing) are fast
        // enough to complete within a single short transaction.
        //
        // Debug (db-connection-churn-and-transaction-scope, 261205-k13):
        // answerCallbackQuery now fires BEFORE the wrapping transaction opens
        // (moved out of handleCallbackQuery, which used to call it as its
        // first statement inside the transaction) — production logs showed a
        // "query is too old" Telegram error (expired callback_query token)
        // thrown from inside that transaction, triggering a needless
        // rollback of DB work. answerCallbackQuery performs no DB write, so
        // moving it earlier changes nothing about what it can do.
        const dispatchStartedAt = Date.now();
        await answerCallbackQuery(update.callback_query!.id);
        await withBusinessContext(business.id, () =>
          handleCallbackQuery(update.callback_query!, senderTelegramId, business)
        );
        logger.info(
          { updateId: boundUpdateId, elapsedMs: Date.now() - dispatchStartedAt },
          'handleTelegramWebhookPost: handleCallbackQuery returned'
        );
        return;
      }

      if (update.message) {
        if (await handleTestRoleCommand(business, senderTelegramId, update.message.text ?? '')) {
          return;
        }

        const dispatchStartedAt = Date.now();
        await handleFoundBusiness(boundUpdateId, business, senderTelegramId, update.message.text ?? '');
        logger.info(
          { updateId: boundUpdateId, elapsedMs: Date.now() - dispatchStartedAt },
          'handleTelegramWebhookPost: handleFoundBusiness returned'
        );

        // D-04: upsert clientName from Telegram from.first_name on every client message.
        // Called AFTER handleFoundBusiness so getOrCreateClientRelationship's
        // isFirstContact detection is not affected (it runs inside handleFoundBusiness →
        // routeConversationMessage → getOrCreateClientRelationship for client messages).
        // Owners are excluded: owner messages go to aiOwnerAgent, not consent checker,
        // so creating an owner clientBusinessRelationship record is unnecessary.
        if (!isSenderOwner(business, senderTelegramId)) {
          await withBusinessContext(business.id, () =>
            insertClientBusinessRelationship(
              business.id,
              senderTelegramId,
              // D-07/D-04 (quick 261205-fei): "First Last" -> first name ->
              // @username -> id chain for the owner's calendar title
              // (formatClientLabel falls back to the Telegram id when both are missing).
              buildClientDisplayName(update.message!.from)
            )
          );
        }
      }
    });

    // Step 6 — Always 200 to Telegram (success path).
    logger.info(
      { updateId, totalElapsedMs: Date.now() - requestStartedAt },
      'handleTelegramWebhookPost: acking 200 (success path)'
    );
    res.status(200).send('OK');
  } catch (err) {
    logger.error(
      { err, updateId, businessId: capturedBusiness?.id, elapsedMs: Date.now() - requestStartedAt },
      'Telegram webhook handler failed'
    );
    // Debug (webhook-hang-no-reply): best-effort fallback so an uncaught
    // error anywhere in the chain above (dedup insert, bot.handleUpdate,
    // handleCallbackQuery, insertClientBusinessRelationship, etc.) still
    // leaves the user with SOME reply instead of total silence. Only
    // attempted if we got far enough to know who to reply to and with which
    // bot token — deliberately re-enters botTokenStore since we're outside
    // the original .run() callback by the time we're in this catch.
    if (capturedBusiness?.botToken && capturedSenderTelegramId) {
      try {
        await botTokenStore.run(capturedBusiness.botToken, async () => {
          await sendTelegramMessage(capturedSenderTelegramId!, 'Παρουσιάστηκε πρόβλημα. Δοκιμάστε ξανά σε λίγο.');
        });
      } catch (sendErr) {
        logger.error({ err: sendErr, updateId }, 'Failed to send fallback error message after webhook handler failure');
      }
    }
  } finally {
    if (!res.headersSent) res.status(200).send('OK');
    logger.info(
      { updateId, totalElapsedMs: Date.now() - requestStartedAt, headersSent: res.headersSent },
      'handleTelegramWebhookPost: exit (finally)'
    );
  }
}

const router = Router();
router.post('/:webhookId', express.json(), handleTelegramWebhookPost);

export default router;
