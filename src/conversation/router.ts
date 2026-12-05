import { Business, findLatestConversationTurn, insertConversationTurn, withBusinessContext } from '../database/queries';
import { getOrCreateClientRelationship, CONSENT_PROMPT_GREEK_TEMPLATE, CONSENT_KEYBOARD } from '../consent/checker';
import { resolveGreekTemporalExpressions } from './greek-preprocessor';
import { aiBookingAgent } from './ai-agent';
import { logger } from '../utils/logger';

export interface ConversationChannel {
  sendMessage(chatId: string, text: string): Promise<{ messageId: number }>;
  sendMessageWithKeyboard(
    chatId: string,
    text: string,
    keyboard: Array<Array<{ text: string; callback_data: string }>>
  ): Promise<{ messageId: number }>;
}

// D-03: the channel-agnostic conversation core. Any channel adapter (Telegram
// today, WhatsApp again once Business Verification clears) calls this with
// its own thin ConversationChannel implementation; all consent, Greek
// temporal preprocessing, AI conversation, and turn-persistence logic lives
// here exactly once.
export async function routeConversationMessage(
  business: Business,
  senderId: string,
  rawMessageText: string,
  channel: ConversationChannel
): Promise<void> {
  const routeStartedAt = Date.now();
  logger.info({ businessId: business.id, senderId }, 'Routing conversation message');

  // Debug (db-connection-churn-and-transaction-scope, 261205-k13): this used
  // to be one long transaction spanning the whole function, including the
  // Gemini call below — production logs showed it sometimes staying open
  // 4-20+ seconds, past idle_in_transaction_session_timeout (15s,
  // src/database/db.ts), and being rolled back by a transient Telegram error
  // thrown mid-transaction. Mirrors the already-fixed owner-onboarding
  // pattern in handleFoundBusiness's onboarding branch (src/webhooks/telegram.ts):
  // one short pre-AI transaction, the Gemini/Telegram calls with no
  // transaction open, then a separate short post-AI transaction.
  let stageStartedAt = Date.now();
  const { consentGiven, previousTurn } = await withBusinessContext(business.id, async () => {
    const { consentGiven: cg } = await getOrCreateClientRelationship(business.id, senderId);
    const pt = cg ? await findLatestConversationTurn(business.id, senderId) : null;
    return { consentGiven: cg, previousTurn: pt };
  });
  logger.info(
    { businessId: business.id, senderId, consentGiven, elapsedMs: Date.now() - stageStartedAt },
    'routeConversationMessage: getOrCreateClientRelationship returned'
  );

  // Phase 27 (COMP-01/COMP-02, D-02/D-03): hard consent gate — a client who
  // has not yet accepted the merged Ναι/Όχι consent+registration prompt gets
  // ONLY that prompt. No AI call, no persisted conversation turn. This is a
  // real behavior change from the old soft/after-the-fact prepended notice.
  if (!consentGiven) {
    logger.info({ businessId: business.id, senderId }, 'routeConversationMessage: consent gate blocked message');
    await channel.sendMessageWithKeyboard(
      senderId,
      CONSENT_PROMPT_GREEK_TEMPLATE(business),
      CONSENT_KEYBOARD
    );
    return;
  }

  const { annotatedText } = resolveGreekTemporalExpressions(rawMessageText, new Date());

  stageStartedAt = Date.now();
  const result = await aiBookingAgent(
    annotatedText,
    business,
    senderId,
    previousTurn?.interactionId ?? null
  );
  logger.info(
    {
      businessId: business.id,
      senderId,
      requestId: result.requestId,
      toolCalls: result.toolCalls.map((t) => t.name),
      elapsedMs: Date.now() - stageStartedAt,
    },
    'AI agent turn completed'
  );

  // Persist the RAW message text (never the Gemini-facing annotated
  // version) so conversation history reflects what the client actually
  // typed.
  stageStartedAt = Date.now();
  await withBusinessContext(business.id, () =>
    insertConversationTurn({
      businessId: business.id,
      clientPhone: senderId,
      interactionId: result.interactionId,
      requestId: result.requestId,
      messageText: rawMessageText,
      responseText: result.text,
      toolCalls: result.toolCalls.length ? JSON.stringify(result.toolCalls) : null,
    })
  );
  logger.info(
    { businessId: business.id, senderId, elapsedMs: Date.now() - stageStartedAt },
    'routeConversationMessage: insertConversationTurn returned'
  );

  stageStartedAt = Date.now();
  await channel.sendMessage(senderId, result.text);
  logger.info(
    {
      businessId: business.id,
      senderId,
      elapsedMs: Date.now() - stageStartedAt,
      totalElapsedMs: Date.now() - routeStartedAt,
    },
    'Message sent to client'
  );
}
