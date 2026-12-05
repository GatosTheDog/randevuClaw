import * as queries from '../src/database/queries';
import * as greekPreprocessor from '../src/conversation/greek-preprocessor';
import * as aiAgent from '../src/conversation/ai-agent';
import { CONSENT_PROMPT_GREEK_TEMPLATE, CONSENT_KEYBOARD } from '../src/consent/checker';
import { routeConversationMessage, ConversationChannel } from '../src/conversation/router';

jest.mock('../src/database/queries');
jest.mock('../src/conversation/greek-preprocessor');
jest.mock('../src/conversation/ai-agent');
// Partial mock: keep the real CONSENT_NOTICE_GREEK_TEMPLATE (used for the
// test's own assertions) while replacing only getOrCreateClientRelationship.
jest.mock('../src/consent/checker', () => ({
  ...jest.requireActual('../src/consent/checker'),
  getOrCreateClientRelationship: jest.fn(),
}));
import { getOrCreateClientRelationship } from '../src/consent/checker';

const mockedGetOrCreateClientRelationship = getOrCreateClientRelationship as jest.MockedFunction<
  typeof getOrCreateClientRelationship
>;
const mockedFindLatestConversationTurn = queries.findLatestConversationTurn as jest.MockedFunction<
  typeof queries.findLatestConversationTurn
>;
const mockedInsertConversationTurn = queries.insertConversationTurn as jest.MockedFunction<
  typeof queries.insertConversationTurn
>;
const mockedResolveGreekTemporalExpressions = greekPreprocessor.resolveGreekTemporalExpressions as jest.MockedFunction<
  typeof greekPreprocessor.resolveGreekTemporalExpressions
>;
const mockedAiBookingAgent = aiAgent.aiBookingAgent as jest.MockedFunction<typeof aiAgent.aiBookingAgent>;
const mockedWithBusinessContext = queries.withBusinessContext as jest.MockedFunction<typeof queries.withBusinessContext>;

const BUSINESS: queries.Business = {
  id: 1,
  name: 'Pilates Athens',
  slug: 'pilates-athens',
  phoneNumberId: null,
  ownerTelegramId: '999999999',
  googleRefreshToken: null,
  agendaSentDate: null,
  botToken: null,
  webhookId: null,
  webhookSecret: null,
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

function makeConversationTurn(overrides: Partial<queries.ConversationTurn> = {}): queries.ConversationTurn {
  return {
    id: 1,
    businessId: 1,
    clientPhone: 'tg123',
    interactionId: 'int9',
    requestId: 'req9',
    messageText: 'θέλω ραντεβού αύριο',
    responseText: 'Εντάξει!',
    toolCalls: null,
    createdAt: new Date(),
    ...overrides,
  };
}

function makeChannel(): ConversationChannel & { sendMessage: jest.Mock; sendMessageWithKeyboard: jest.Mock } {
  return {
    sendMessage: jest.fn().mockResolvedValue({ messageId: 1 }),
    sendMessageWithKeyboard: jest.fn().mockResolvedValue({ messageId: 2 }),
  };
}

describe('routeConversationMessage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedResolveGreekTemporalExpressions.mockReturnValue({
      resolvedDate: '2026-07-09',
      resolvedTime: null,
      annotatedText: 'θέλω ραντεβού αύριο [ΣΥΣΤΗΜΑ: πιθανή ημερομηνία=2026-07-09, πιθανή ώρα=άγνωστη]',
    });
    mockedAiBookingAgent.mockResolvedValue({
      text: 'Εντάξει!',
      interactionId: 'int9',
      requestId: 'req9',
      toolCalls: [],
    });
    mockedInsertConversationTurn.mockResolvedValue(makeConversationTurn());
    mockedFindLatestConversationTurn.mockResolvedValue(null);
    mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: false, consentGiven: true });
    mockedWithBusinessContext.mockImplementation((_businessId, callback) => callback());
  });

  it('Test 1: returning client -> no consent prefix; turn persisted with the RAW message text', async () => {
    const channel = makeChannel();

    await routeConversationMessage(BUSINESS, 'tg123', 'θέλω ραντεβού αύριο', channel);

    expect(channel.sendMessage).toHaveBeenCalledWith('tg123', 'Εντάξει!');
    expect(mockedInsertConversationTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: 1,
        clientPhone: 'tg123',
        interactionId: 'int9',
        requestId: 'req9',
        messageText: 'θέλω ραντεβού αύριο',
        responseText: 'Εντάξει!',
      })
    );
  });

  it('Test 2: consentGiven=false -> hard gate: consent prompt+keyboard sent, aiBookingAgent/insertConversationTurn/sendMessage NOT called', async () => {
    mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: true, consentGiven: false });
    const channel = makeChannel();

    await routeConversationMessage(BUSINESS, 'tg123', 'θέλω ραντεβού αύριο', channel);

    expect(channel.sendMessageWithKeyboard).toHaveBeenCalledWith(
      'tg123',
      CONSENT_PROMPT_GREEK_TEMPLATE(BUSINESS),
      CONSENT_KEYBOARD
    );
    expect(mockedAiBookingAgent).not.toHaveBeenCalled();
    expect(mockedInsertConversationTurn).not.toHaveBeenCalled();
    expect(channel.sendMessage).not.toHaveBeenCalled();
  });

  it('Test 3: aiBookingAgent receives the preprocessed annotated text, not the raw message', async () => {
    const channel = makeChannel();

    await routeConversationMessage(BUSINESS, 'tg123', 'θέλω ραντεβού αύριο', channel);

    expect(mockedAiBookingAgent).toHaveBeenCalledWith(
      'θέλω ραντεβού αύριο [ΣΥΣΤΗΜΑ: πιθανή ημερομηνία=2026-07-09, πιθανή ώρα=άγνωστη]',
      BUSINESS,
      'tg123',
      null
    );
  });

  it('Test 4: previousInteractionId is derived from findLatestConversationTurn (present vs null)', async () => {
    mockedFindLatestConversationTurn.mockResolvedValue(makeConversationTurn({ interactionId: 'priorInt' }));
    await routeConversationMessage(BUSINESS, 'tg123', 'msg', makeChannel());
    expect(mockedAiBookingAgent).toHaveBeenCalledWith(expect.any(String), BUSINESS, 'tg123', 'priorInt');

    jest.clearAllMocks();
    mockedResolveGreekTemporalExpressions.mockReturnValue({
      resolvedDate: null,
      resolvedTime: null,
      annotatedText: 'msg',
    });
    mockedAiBookingAgent.mockResolvedValue({ text: 'Εντάξει!', interactionId: 'int9', requestId: 'req9', toolCalls: [] });
    mockedInsertConversationTurn.mockResolvedValue(makeConversationTurn());
    mockedGetOrCreateClientRelationship.mockResolvedValue({ isFirstContact: false, consentGiven: true });
    mockedFindLatestConversationTurn.mockResolvedValue(null);

    await routeConversationMessage(BUSINESS, 'tg123', 'msg', makeChannel());
    expect(mockedAiBookingAgent).toHaveBeenCalledWith(expect.any(String), BUSINESS, 'tg123', null);
  });

  // Regression coverage (261205-k13, R4): proves Gemini/Telegram calls run
  // with no open transaction, and that a Telegram failure does not roll back
  // DB work that already committed.
  it('Test 5 (261205-k13): aiBookingAgent and channel.sendMessage are both invoked with no transaction open', async () => {
    let txOpen = false;
    mockedWithBusinessContext.mockImplementation(async (_id, cb) => {
      txOpen = true;
      try {
        return await cb();
      } finally {
        txOpen = false;
      }
    });
    mockedAiBookingAgent.mockImplementation(async () => {
      expect(txOpen).toBe(false);
      return { text: 'Εντάξει!', interactionId: 'int9', requestId: 'req9', toolCalls: [] };
    });
    const channel = makeChannel();
    channel.sendMessage.mockImplementation(async () => {
      expect(txOpen).toBe(false);
      return { messageId: 1 };
    });

    await routeConversationMessage(BUSINESS, 'tg123', 'θέλω ραντεβού αύριο', channel);

    expect(mockedAiBookingAgent).toHaveBeenCalledTimes(1);
    expect(channel.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('Test 6 (261205-k13): a channel.sendMessage failure does not roll back the already-committed insertConversationTurn write', async () => {
    const channel = makeChannel();
    const sendError = new Error('Telegram API error: query is too old');
    channel.sendMessage.mockRejectedValue(sendError);

    await expect(
      routeConversationMessage(BUSINESS, 'tg123', 'θέλω ραντεβού αύριο', channel)
    ).rejects.toThrow(sendError);

    expect(mockedInsertConversationTurn).toHaveBeenCalledTimes(1);

    // withBusinessContext is invoked twice in the happy-consent flow: once
    // wrapping the pre-AI consent/history read, once wrapping the post-AI
    // insertConversationTurn write. The second invocation's call order must
    // be strictly before channel.sendMessage's call order — proving the
    // conversation-turn write already committed before the Telegram send
    // (which rejected) was even attempted.
    expect(mockedWithBusinessContext.mock.invocationCallOrder).toHaveLength(2);
    const secondWithBusinessContextOrder = mockedWithBusinessContext.mock.invocationCallOrder[1];
    const sendMessageOrder = channel.sendMessage.mock.invocationCallOrder[0];
    expect(secondWithBusinessContextOrder).toBeLessThan(sendMessageOrder);
  });
});
