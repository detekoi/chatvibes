// tests/integration/altstreamPipeline.test.js
// An AltStream chat message, end to end on one instance: the chat handler, the
// local dispatch, the queue (with the AltStream viewer's own record), and the
// audio sent to the "as:" browser source. A cleared chat then removes the
// AltStream clips and leaves the Twitch channel's queue alone.

import { jest } from '@jest/globals';
import { createMockFirestore, FieldValue, FieldPath } from '../helpers/mockFirestore.js';
import { mockChannelConfig } from '../helpers/testData.js';
import { CHANNEL_NAME, CHANNEL_KEY, CHANNEL_LOGIN, VIEWER_ID, messageEvent } from '../fixtures/altstreamEvents.js';

const TWITCH_CHANNEL = CHANNEL_LOGIN; // the same login on Twitch
const TWITCH_CHANNEL_ID = '1001';
const channel = { channelName: CHANNEL_NAME, channelKey: CHANNEL_KEY, login: CHANNEL_LOGIN };

let mockDb;
let ttsQueue;
let ttsState;
let handleAltStreamChat;
let handleAltStreamRemoval;
let sendAudioToChannel;
let generateSpeech;

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

beforeEach(async () => {
    jest.resetModules();
    mockDb = createMockFirestore();
    jest.unstable_mockModule('@google-cloud/firestore', () => ({
        Firestore: jest.fn(() => mockDb),
        FieldValue,
        FieldPath,
        Timestamp: { fromMillis: ms => ({ toMillis: () => ms }) },
    }));
    generateSpeech = jest.fn().mockResolvedValue({ kind: 'buffer', data: Buffer.from([0x52, 0x49, 0x46, 0x46]), mime: 'audio/wav' });
    jest.unstable_mockModule('../../src/components/tts/ttsService.js', () => ({
        generateSpeech,
        getAvailableVoices: jest.fn().mockResolvedValue([]),
    }));
    sendAudioToChannel = jest.fn();
    jest.unstable_mockModule('../../src/components/web/server.js', () => ({
        sendAudioToChannel,
        hasActiveClients: jest.fn(() => true),
        openClipStream: jest.fn(() => null),
        sendClipMeta: jest.fn(() => new Set()),
        dropClips: jest.fn(() => 0),
        STOP_CURRENT_AUDIO: 'STOP_CURRENT_AUDIO',
    }));
    jest.unstable_mockModule('../../src/lib/pubsub.js', () => ({ publishTtsEvent: jest.fn() }));
    jest.unstable_mockModule('../../src/components/commands/commandProcessor.js', () => ({
        processMessage: jest.fn().mockResolvedValue(null),
        hasPermission: jest.fn().mockReturnValue(true),
    }));
    jest.unstable_mockModule('../../src/lib/spotlight/spotlightBuffer.js', () => ({ offerSpotlightCandidate: jest.fn() }));
    jest.unstable_mockModule('../../src/lib/emotes/index.js', () => ({
        isGeminiAvailable: () => false,
        processMessageWithEmoteDescriptions: jest.fn(),
        describeEmoteFromUrl: jest.fn(),
    }));
    jest.unstable_mockModule('../../src/components/altstream/altstreamClient.js', () => ({
        getBotCredential: jest.fn().mockResolvedValue(null),
        getChannelEmotes: jest.fn().mockResolvedValue([]),
        idText: v => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''),
        settleRedemption: jest.fn(),
        ALTSTREAM_MAX_MESSAGE_LENGTH: 500,
    }));

    ttsState = await import('../../src/components/tts/ttsState.js');
    ttsQueue = await import('../../src/components/tts/ttsQueue.js');
    const allowList = await import('../../src/lib/allowList.js');
    allowList.updateAllowedChannels([
        { name: TWITCH_CHANNEL, twitchUserId: TWITCH_CHANNEL_ID, isActive: true },
        { name: CHANNEL_NAME, twitchUserId: CHANNEL_KEY, isActive: true },
    ]);
    await mockDb.collection('ttsChannelConfigs').doc(TWITCH_CHANNEL_ID).set({ ...mockChannelConfig, mode: 'all', voiceId: 'kore' });
    await mockDb.collection('ttsChannelConfigs').doc(CHANNEL_KEY).set({ ...mockChannelConfig, mode: 'all', voiceId: 'charon', emoteMode: 'read' });
    await ttsState.initializeTtsState();

    ({ handleAltStreamChat } = await import('../../src/components/altstream/chatHandler.js'));
    ({ handleAltStreamRemoval } = await import('../../src/components/altstream/events.js'));
});

afterEach(() => jest.clearAllMocks());

it('a chat message is spoken in the AltStream viewer\'s own voice and sent to the as: browser source', async () => {
    await mockDb.collection('ttsUserPreferences').doc(`as:${VIEWER_ID}`).set({ voiceId: 'aoede' });
    await handleAltStreamChat(messageEvent({ text: 'hello from altstream' }), channel);
    await settle();
    expect(generateSpeech).toHaveBeenCalledTimes(1);
    expect(generateSpeech.mock.calls[0][1]).toBe('aoede');
    expect(sendAudioToChannel.mock.calls.map(c => c[0])).toContain(CHANNEL_NAME);
    expect(sendAudioToChannel.mock.calls.map(c => c[0])).not.toContain(TWITCH_CHANNEL);
});

it('the AltStream viewer\'s opt-out is honoured, not the Twitch viewer\'s of the same id', async () => {
    await mockDb.collection('ttsUserPreferences').doc(VIEWER_ID).set({ globalOptOut: true });
    await handleAltStreamChat(messageEvent({ text: 'still read' }), channel);
    await settle();
    expect(generateSpeech).toHaveBeenCalledTimes(1);
});

it('a cleared AltStream chat removes its queued clips and leaves Twitch alone', async () => {
    ttsQueue.pauseQueue(CHANNEL_NAME);
    ttsQueue.pauseQueue(TWITCH_CHANNEL);
    await handleAltStreamChat(messageEvent({ id: '1', text: 'one' }), channel);
    await handleAltStreamChat(messageEvent({ id: '2', text: 'two' }), channel);
    await ttsQueue.enqueue(TWITCH_CHANNEL, { text: 'twitch msg', user: 'tw', userId: '55', type: 'chat', messageId: '1', chatAtMs: Date.now() });
    expect(ttsQueue.getOrCreateChannelQueue(CHANNEL_NAME).queue).toHaveLength(2);

    handleAltStreamRemoval('clear', {}, channel);

    expect(ttsQueue.getOrCreateChannelQueue(CHANNEL_NAME).queue).toHaveLength(0);
    expect(ttsQueue.getOrCreateChannelQueue(TWITCH_CHANNEL).queue.map(i => i.text)).toEqual(['twitch msg']);
});

it('a deleted AltStream message is removed by its id, and a Twitch message with the same id stays', async () => {
    ttsQueue.pauseQueue(CHANNEL_NAME);
    ttsQueue.pauseQueue(TWITCH_CHANNEL);
    await handleAltStreamChat(messageEvent({ id: '1', text: 'one' }), channel);
    await handleAltStreamChat(messageEvent({ id: '2', text: 'two' }), channel);
    await ttsQueue.enqueue(TWITCH_CHANNEL, { text: 'twitch msg', user: 'tw', userId: '55', type: 'chat', messageId: '1', chatAtMs: Date.now() });

    handleAltStreamRemoval('delete', { targetId: '1' }, channel);

    expect(ttsQueue.getOrCreateChannelQueue(CHANNEL_NAME).queue.map(i => i.text)).toEqual(['two']);
    expect(ttsQueue.getOrCreateChannelQueue(TWITCH_CHANNEL).queue.map(i => i.text)).toEqual(['twitch msg']);
});
