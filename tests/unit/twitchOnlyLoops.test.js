// tests/unit/twitchOnlyLoops.test.js
// Code that only knows Twitch skips AltStream channels ("as:" names and keys):
// the Helix language sync. The chat sender sends an AltStream channel's messages
// through the AltStream client instead. An AltStream ID or login must never
// reach a Twitch API.

import { jest } from '@jest/globals';

jest.unstable_mockModule('../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const mockAllowList = { getActiveChannels: jest.fn() };
jest.unstable_mockModule('../../src/lib/allowList.js', () => mockAllowList);
const mockHelix = { getChannelInformation: jest.fn() };
jest.unstable_mockModule('../../src/components/twitch/helixClient.js', () => mockHelix);
const mockTtsState = {
    getStoredLanguageBoost: jest.fn(),
    setChannelDefaultLanguage: jest.fn(),
    getTtsState: jest.fn(),
};
jest.unstable_mockModule('../../src/components/tts/ttsState.js', () => mockTtsState);
const mockChatClient = { sendMessage: jest.fn() };
jest.unstable_mockModule('../../src/components/twitch/chatClient.js', () => mockChatClient);
jest.unstable_mockModule('../../src/lib/timeUtils.js', () => ({ sleep: jest.fn().mockResolvedValue() }));
const mockAltStreamClient = { sendToChannel: jest.fn() };
jest.unstable_mockModule('../../src/components/altstream/altstreamClient.js', () => mockAltStreamClient);

const { syncChannelLanguages } = await import('../../src/lib/channelLanguageSync.js');
const { enqueueMessage, clearMessageQueue } = await import('../../src/lib/chatSender.js');

beforeEach(() => {
    jest.clearAllMocks();
    clearMessageQueue();
});

describe('channel language sync', () => {
    test('asks Helix only for Twitch channels', async () => {
        mockAllowList.getActiveChannels.mockReturnValue([
            { broadcasterId: '1', channelName: 'samename' },
            { broadcasterId: 'as:usr_1', channelName: 'as:samename' },
        ]);
        mockHelix.getChannelInformation.mockResolvedValue([{ broadcaster_id: '1', broadcaster_language: 'es' }]);
        mockTtsState.getStoredLanguageBoost.mockResolvedValue('auto');
        mockTtsState.setChannelDefaultLanguage.mockResolvedValue(true);

        await expect(syncChannelLanguages()).resolves.toEqual({ checked: 1, updated: 1, skipped: 0 });
        expect(mockHelix.getChannelInformation).toHaveBeenCalledWith(['1']);
        expect(mockTtsState.setChannelDefaultLanguage).toHaveBeenCalledWith('samename', 'Spanish');
        expect(mockTtsState.setChannelDefaultLanguage).not.toHaveBeenCalledWith('as:samename', expect.anything());
    });

    test('makes no Helix call when only AltStream channels are active', async () => {
        mockAllowList.getActiveChannels.mockReturnValue([{ broadcasterId: 'as:usr_1', channelName: 'as:samename' }]);
        await expect(syncChannelLanguages()).resolves.toEqual({ checked: 0, updated: 0, skipped: 0 });
        expect(mockHelix.getChannelInformation).not.toHaveBeenCalled();
    });
});

describe('chat sender', () => {
    test('sends to an AltStream channel through AltStream, never through Twitch', async () => {
        mockTtsState.getTtsState.mockResolvedValue({ botRespondsInChat: true });
        mockAltStreamClient.sendToChannel.mockResolvedValue(true);
        await enqueueMessage('#as:samename', 'hello', { replyToId: 'm1' });
        await enqueueMessage('as:samename', 'hello');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mockChatClient.sendMessage).not.toHaveBeenCalled();
        expect(mockAltStreamClient.sendToChannel).toHaveBeenCalledWith('#as:samename', 'hello', { replyToId: 'm1' });
        expect(mockAltStreamClient.sendToChannel).toHaveBeenCalledWith('as:samename', 'hello', { replyToId: null });
    });

    test('an AltStream channel with chat replies off gets nothing', async () => {
        mockTtsState.getTtsState.mockResolvedValue({ botRespondsInChat: false });
        await enqueueMessage('#as:samename', 'hello');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mockAltStreamClient.sendToChannel).not.toHaveBeenCalled();
    });

    test('a slow AltStream send does not hold up Twitch', async () => {
        mockTtsState.getTtsState.mockResolvedValue({ botRespondsInChat: true });
        mockChatClient.sendMessage.mockResolvedValue(true);
        let release;
        mockAltStreamClient.sendToChannel.mockReturnValue(new Promise(resolve => { release = resolve; }));
        await enqueueMessage('#as:samename', 'first');
        await enqueueMessage('#samename', 'second');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mockChatClient.sendMessage).toHaveBeenCalledWith('#samename', 'second', { replyToId: null });
        release(true);
    });


    test('still sends to the Twitch channel of the same name', async () => {
        mockTtsState.getTtsState.mockResolvedValue({ botRespondsInChat: true });
        mockChatClient.sendMessage.mockResolvedValue(true);
        await enqueueMessage('#samename', 'hello');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mockChatClient.sendMessage).toHaveBeenCalledWith('#samename', 'hello', { replyToId: null });
    });
});
