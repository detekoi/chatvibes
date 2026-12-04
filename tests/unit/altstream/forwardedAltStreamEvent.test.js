// tests/unit/altstream/forwardedAltStreamEvent.test.js
// The channel inbox hands every forwarded webhook to
// eventsub.handleForwardedNotification. An AltStream body (platform
// "altstream") goes to the AltStream webhook module; a Twitch notification is
// handled as before.

import { jest } from '@jest/globals';
import { createMockFirestore, FieldValue } from '../../helpers/mockFirestore.js';
import { messageEvent, webhookBody } from '../../fixtures/altstreamEvents.js';

const mockForwardedAltStream = jest.fn();
const mockHandleChatMessage = jest.fn();

jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('@google-cloud/firestore', () => ({
    Firestore: jest.fn(() => createMockFirestore()),
    FieldValue,
    Timestamp: { fromMillis: ms => ({ toMillis: () => ms }) },
}));
jest.unstable_mockModule('../../../src/lib/firestoreClaim.js', () => ({ claimOnce: jest.fn().mockResolvedValue(true) }));
jest.unstable_mockModule('../../../src/lib/instanceId.js', () => ({ INSTANCE_ID: 'me' }));
jest.unstable_mockModule('../../../src/lib/allowList.js', () => ({ isChannelActive: jest.fn(() => true) }));
jest.unstable_mockModule('../../../src/components/tts/ttsState.js', () => ({
    getTtsState: jest.fn().mockResolvedValue({ engineEnabled: true, speakEvents: true }),
}));
jest.unstable_mockModule('../../../src/lib/channelOwnership.js', () => ({
    isOwnershipEnabled: jest.fn(() => false), ownsBroadcaster: jest.fn(), getLeaseOwner: jest.fn(),
}));
jest.unstable_mockModule('../../../src/lib/channelInbox.js', () => ({ forwardToInbox: jest.fn() }));
jest.unstable_mockModule('../../../src/components/twitch/handlers/chatHandler.js', () => ({ handleChatMessage: mockHandleChatMessage }));
jest.unstable_mockModule('../../../src/components/twitch/handlers/redemptionHandler.js', () => ({
    handleChannelPointsRedemption: jest.fn(), handleRedemptionAnnouncement: jest.fn(),
}));
jest.unstable_mockModule('../../../src/components/twitch/handlers/notificationHandler.js', () => ({
    handleNotification: jest.fn(), WATCH_STREAK_TYPE: 'a', SUB_GIFT_TYPE: 'b', COMMUNITY_SUB_GIFT_TYPE: 'c',
}));
jest.unstable_mockModule('../../../src/components/twitch/handlers/moderationHandler.js', () => ({
    CHAT_REMOVAL_TYPES: [], handleChatRemoval: jest.fn(),
}));
jest.unstable_mockModule('../../../src/components/twitch/handlers/sharedChatHandler.js', () => ({
    onBegin: jest.fn(), onUpdate: jest.fn(), onEnd: jest.fn(),
}));
jest.unstable_mockModule('../../../src/components/altstream/webhook.js', () => ({
    handleForwardedAltStreamEvent: mockForwardedAltStream,
}));

const { handleForwardedNotification } = await import('../../../src/components/twitch/eventsub.js');

beforeEach(() => jest.clearAllMocks());

it('sends a forwarded AltStream body to the AltStream module with its timing', async () => {
    const body = webhookBody('message', messageEvent());
    const timing = { source: 'altstream', originMs: 1 };
    await handleForwardedNotification(body, timing);
    expect(mockForwardedAltStream).toHaveBeenCalledWith(body, timing);
    expect(mockHandleChatMessage).not.toHaveBeenCalled();
});

it('still handles a forwarded Twitch chat message as Twitch', async () => {
    await handleForwardedNotification({
        subscription: { type: 'channel.chat.message' },
        event: { broadcaster_user_id: '1', broadcaster_user_login: 'parfaitfair', message: { text: 'hi' } },
    }, null);
    expect(mockForwardedAltStream).not.toHaveBeenCalled();
    expect(mockHandleChatMessage).toHaveBeenCalledTimes(1);
});
