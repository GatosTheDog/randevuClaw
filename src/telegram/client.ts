import { AsyncLocalStorage } from 'async_hooks';
import { logger } from '../utils/logger';

// Per-request Telegram bot token store (D-02, D-04).
// Set by the webhook handler via botTokenStore.run(business.botToken, ...) before
// calling withBusinessContext. Read by callTelegramApi for each outbound API call.
// Never falls back to a global env var — the token must be present in the store.
export const botTokenStore = new AsyncLocalStorage<string>();

export interface SendMessageResult {
  messageId: number;
}

export type InlineKeyboard = Array<Array<{ text: string; callback_data: string }>>;

interface TelegramApiResponse<T> {
  ok: boolean;
  description?: string;
  result?: T;
}

// Debug (webhook-hang-no-reply): this fetch() previously had NO timeout at
// all. It sits in the outbound-reply path used by every single message the
// bot sends (sendTelegramMessage, answerCallbackQuery, etc.), so a stalled
// TCP connection or a non-responding api.telegram.org would hang this call
// forever — the exact same "unbounded network call blocks the awaited
// webhook chain" bug class already found and fixed for the Gemini call
// sites, but in a location the earlier investigation cycle never examined.
// AbortSignal.timeout() bounds it deterministically; the caught
// AbortError/DOMException below is logged with enough detail to tell it
// apart from a Telegram-side 4xx/5xx.
const TELEGRAM_API_TIMEOUT_MS = 15_000;

async function callTelegramApi<T>(method: string, body: Record<string, unknown>): Promise<T> {
  const botToken = botTokenStore.getStore();
  if (!botToken) {
    throw new Error(
      'callTelegramApi called without botTokenStore context — wrap the call in botTokenStore.run(business.botToken, ...)'
    );
  }
  const url = `https://api.telegram.org/bot${botToken}/${method}`;

  const startedAt = Date.now();
  logger.debug({ method }, 'Calling Telegram API');

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
    });
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    logger.error(
      { err, method, elapsedMs, timeoutMs: TELEGRAM_API_TIMEOUT_MS },
      'Telegram API fetch failed or timed out'
    );
    throw err;
  }

  // Telegram can return HTTP 200 with { ok: false, description: '...' } for
  // some validation errors, so both the HTTP-level and the JSON envelope's
  // own `ok` field must be checked before trusting the response.
  const data = (await response.json()) as TelegramApiResponse<T>;
  const elapsedMs = Date.now() - startedAt;

  if (!response.ok || !data.ok) {
    const description = data.description ?? `Telegram API error: ${response.status}`;
    logger.error({ method, status: response.status, description, elapsedMs }, 'Telegram API call failed');
    throw new Error(description);
  }

  logger.debug({ method, elapsedMs }, 'Telegram API call succeeded');
  return data.result as T;
}

export async function sendTelegramMessage(chatId: string, text: string): Promise<SendMessageResult> {
  const result = await callTelegramApi<{ message_id: number }>('sendMessage', {
    chat_id: chatId,
    text,
  });
  logger.info({ chatId, messageId: result.message_id }, 'Telegram message sent');
  return { messageId: result.message_id };
}

export async function sendTelegramMessageWithKeyboard(
  chatId: string,
  text: string,
  inlineKeyboard: InlineKeyboard
): Promise<SendMessageResult> {
  const result = await callTelegramApi<{ message_id: number }>('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
  logger.info({ chatId, messageId: result.message_id }, 'Telegram message with keyboard sent');
  return { messageId: result.message_id };
}

/**
 * Sends a photo message (Telegram sendPhoto) using a multipart/form-data body.
 * Cannot reuse callTelegramApi (JSON-only) — mirrors its botTokenStore guard,
 * AbortSignal.timeout, and try/catch + ok-double-check + logging shape.
 */
export async function sendTelegramPhoto(
  chatId: string,
  photoBuffer: Buffer,
  caption?: string
): Promise<SendMessageResult> {
  const botToken = botTokenStore.getStore();
  if (!botToken) {
    throw new Error(
      'sendTelegramPhoto called without botTokenStore context — wrap the call in botTokenStore.run(business.botToken, ...)'
    );
  }
  const url = `https://api.telegram.org/bot${botToken}/sendPhoto`;

  const formData = new FormData();
  formData.append('chat_id', chatId);
  formData.append('photo', new Blob([photoBuffer], { type: 'image/png' }), 'invite.png');
  if (caption !== undefined) formData.append('caption', caption);

  const startedAt = Date.now();
  logger.debug({ method: 'sendPhoto' }, 'Calling Telegram API');

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
    });
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    logger.error(
      { err, method: 'sendPhoto', elapsedMs, timeoutMs: TELEGRAM_API_TIMEOUT_MS },
      'Telegram API fetch failed or timed out'
    );
    throw err;
  }

  const data = (await response.json()) as TelegramApiResponse<{ message_id: number }>;
  const elapsedMs = Date.now() - startedAt;

  if (!response.ok || !data.ok) {
    const description = data.description ?? `Telegram API error: ${response.status}`;
    logger.error({ method: 'sendPhoto', status: response.status, description, elapsedMs }, 'Telegram API call failed');
    throw new Error(description);
  }

  logger.debug({ method: 'sendPhoto', elapsedMs }, 'Telegram API call succeeded');
  logger.info({ chatId, messageId: data.result?.message_id }, 'Telegram photo sent');
  return { messageId: data.result?.message_id ?? 0 };
}

/**
 * Sends a document message (Telegram sendDocument) using a multipart/form-data
 * body. Mirrors sendTelegramPhoto's exact structure (botTokenStore guard,
 * FormData, AbortSignal.timeout, ok-double-check, logging) — the only
 * differences are the endpoint name, the 'document' form field (no hardcoded
 * MIME type), and using the caller-supplied filename instead of a fixed one.
 */
export async function sendTelegramDocument(
  chatId: string,
  fileBuffer: Buffer,
  filename: string,
  caption?: string
): Promise<SendMessageResult> {
  const botToken = botTokenStore.getStore();
  if (!botToken) {
    throw new Error(
      'sendTelegramDocument called without botTokenStore context — wrap the call in botTokenStore.run(business.botToken, ...)'
    );
  }
  const url = `https://api.telegram.org/bot${botToken}/sendDocument`;

  const formData = new FormData();
  formData.append('chat_id', chatId);
  formData.append('document', new Blob([fileBuffer]), filename);
  if (caption !== undefined) formData.append('caption', caption);

  const startedAt = Date.now();
  logger.debug({ method: 'sendDocument', filename }, 'Calling Telegram API');

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
    });
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    logger.error(
      { err, method: 'sendDocument', filename, elapsedMs, timeoutMs: TELEGRAM_API_TIMEOUT_MS },
      'Telegram API fetch failed or timed out'
    );
    throw err;
  }

  const data = (await response.json()) as TelegramApiResponse<{ message_id: number }>;
  const elapsedMs = Date.now() - startedAt;

  if (!response.ok || !data.ok) {
    const description = data.description ?? `Telegram API error: ${response.status}`;
    logger.error(
      { method: 'sendDocument', status: response.status, description, elapsedMs },
      'Telegram API call failed'
    );
    throw new Error(description);
  }

  logger.debug({ method: 'sendDocument', elapsedMs }, 'Telegram API call succeeded');
  logger.info({ chatId, messageId: data.result?.message_id }, 'Telegram document sent');
  return { messageId: data.result?.message_id ?? 0 };
}

export async function answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
  const body: Record<string, unknown> = {
    callback_query_id: callbackQueryId,
    show_alert: false,
  };
  if (text !== undefined) body.text = text;

  await callTelegramApi<unknown>('answerCallbackQuery', body);
  logger.debug({ callbackQueryId }, 'Answered callback query');
}

export async function editTelegramMessageReplyMarkup(
  chatId: string,
  messageId: number,
  inlineKeyboard: InlineKeyboard
): Promise<void> {
  await callTelegramApi<unknown>('editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
  logger.debug({ chatId, messageId }, 'Cleared inline keyboard');
}

/**
 * 261222-ewx (Part 2): counterpart to editTelegramMessageReplyMarkup above,
 * letting menu navigation replace a screen instead of sending a new message
 * every tap (v1.8-standing-schedule-BRIEF.md section 13a). Telegram rejects
 * an edit whose text+markup are byte-for-byte identical to the message's
 * current content with the description "Bad Request: message is not
 * modified", so that SPECIFIC case is swallowed as a no-op (an idempotent
 * re-render, e.g. a client double-tapping the same button, must not throw);
 * every other error still propagates to the caller unchanged.
 */
export async function editTelegramMessageText(
  chatId: string,
  messageId: number,
  text: string,
  inlineKeyboard?: InlineKeyboard
): Promise<void> {
  const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
  if (inlineKeyboard !== undefined) {
    body.reply_markup = { inline_keyboard: inlineKeyboard };
  }
  try {
    await callTelegramApi<unknown>('editMessageText', body);
    logger.debug({ chatId, messageId }, 'Edited message text');
  } catch (err) {
    if (err instanceof Error && err.message.includes('message is not modified')) {
      logger.debug({ chatId, messageId }, 'editTelegramMessageText no-op: message is not modified');
      return;
    }
    throw err;
  }
}

/**
 * Quick task 261205-hqn: returns Telegram's Chat object for a private chat
 * with a user who has previously interacted with the bot (Telegram's
 * documented getChat behavior). Used by scripts/backfill-client-names.ts to
 * re-derive a client's current first_name/last_name/username outside the
 * normal webhook message flow. Goes through callTelegramApi (not
 * callTelegramApiDirect) — every caller already has a business row, and
 * therefore a botTokenStore context, available.
 */
export async function getChat(
  chatId: string
): Promise<{ id: number; first_name?: string; last_name?: string; username?: string }> {
  return callTelegramApi<{ id: number; first_name?: string; last_name?: string; username?: string }>(
    'getChat',
    { chat_id: chatId }
  );
}

// --- Platform Bot Helpers (Plan 05-02) ---
// These functions call the Telegram API with an EXPLICIT bot token parameter,
// bypassing botTokenStore entirely. Used for out-of-band registration calls
// (getMe, setWebhook, deleteWebhook) on an owner's bot token during onboarding.
// Security: botToken is NEVER passed to logger — only method name is logged (T-05-03).

async function callTelegramApiDirect<T>(
  botToken: string,
  method: string,
  body: Record<string, unknown>
): Promise<T> {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;

  const startedAt = Date.now();
  logger.debug({ method }, 'Calling Telegram API');

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TELEGRAM_API_TIMEOUT_MS),
    });
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    logger.error(
      { err, method, elapsedMs, timeoutMs: TELEGRAM_API_TIMEOUT_MS },
      'Telegram API fetch failed or timed out (direct)'
    );
    throw err;
  }

  const data = (await response.json()) as TelegramApiResponse<T>;
  const elapsedMs = Date.now() - startedAt;

  if (!response.ok || !data.ok) {
    const description = data.description ?? `Telegram API error: ${response.status}`;
    logger.error({ method, status: response.status, description, elapsedMs }, 'Telegram API call failed');
    throw new Error(description);
  }

  logger.debug({ method, elapsedMs }, 'Telegram API call succeeded (direct)');
  return data.result as T;
}

/**
 * Validates a bot token by calling Telegram's getMe endpoint.
 * Returns basic bot identity — id, username, firstName.
 * Throws if the token is invalid (Telegram returns 401 Unauthorized).
 */
export async function getMeBotInfo(
  botToken: string
): Promise<{ id: number; username: string | undefined; firstName: string }> {
  const result = await callTelegramApiDirect<{
    id: number;
    username?: string;
    first_name: string;
    is_bot: boolean;
  }>(botToken, 'getMe', {});
  return { id: result.id, username: result.username, firstName: result.first_name };
}

/**
 * Registers a webhook for the given bot token.
 * secretToken is sent by Telegram on every update as X-Telegram-Bot-Api-Secret-Token.
 * STATE.md blocker: always call unregisterBotWebhook() before this on re-registration.
 */
export async function registerBotWebhook(
  botToken: string,
  webhookUrl: string,
  secretToken: string
): Promise<void> {
  await callTelegramApiDirect<boolean>(botToken, 'setWebhook', {
    url: webhookUrl,
    secret_token: secretToken,
  });
}

/**
 * Removes any active webhook for the given bot token.
 * Must be called before registerBotWebhook on re-registration to avoid
 * "another webhook is active" conflicts from Telegram.
 */
export async function unregisterBotWebhook(botToken: string): Promise<void> {
  await callTelegramApiDirect<boolean>(botToken, 'deleteWebhook', {});
}

/**
 * Sets the persistent Telegram menu button for a chat (or bot-wide when
 * chatId is omitted). type: 'commands' shows the bot's registered command
 * list as a one-tap menu instead of requiring the user to type a command.
 */
export async function setChatMenuButton(botToken: string, chatId?: string): Promise<void> {
  const body: Record<string, unknown> = { menu_button: { type: 'commands' } };
  if (chatId) body.chat_id = chatId;
  await callTelegramApiDirect<boolean>(botToken, 'setChatMenuButton', body);
}

/**
 * Registers the bot's slash-command list, optionally scoped to a specific
 * chat (BotCommandScope) — otherwise applies as the bot's default scope.
 * Telegram's wire format expects scope.type as the lowercase string
 * ("chat" | "all_private_chats"), not a BotCommandScope* class name.
 */
export async function setMyCommands(
  botToken: string,
  commands: Array<{ command: string; description: string }>,
  scope?: { type: 'chat' | 'all_private_chats'; chat_id?: string }
): Promise<void> {
  const body: Record<string, unknown> = { commands };
  if (scope) body.scope = scope;
  await callTelegramApiDirect<boolean>(botToken, 'setMyCommands', body);
}
