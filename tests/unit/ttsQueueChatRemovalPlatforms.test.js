// tests/unit/ttsQueueChatRemovalPlatforms.test.js
// Chat removal works per platform. A message ID or a viewer ID names a message or
// a viewer only on its own platform, so a Twitch removal never takes an AltStream
// clip, and the reverse, even when the IDs are equal. Items without a platform are
// Twitch chat, as they always were.

import { jest } from '@jest/globals';
import { createMockFirestore, FieldValue } from '../helpers/mockFirestore.js';
import { mockChannelConfig } from '../helpers/testData.js';

const TWITCH = 'samename';
const ALT = 'as:samename';

describe('ttsQueue chat removal across platforms', () => {
    let ttsQueue;

    const queue = (channel) => ttsQueue.getOrCreateChannelQueue(channel).queue.map(i => i.text);
    const chat = (channel, text, extra = {}) => ttsQueue.enqueue(channel, {
        text, user: 'viewer', userId: '7', type: 'chat', messageId: 'same-id', chatAtMs: Date.now(), ...extra,
    });

    beforeEach(async () => {
        jest.resetModules();
        jest.unstable_mockModule('@google-cloud/firestore', () => ({ Firestore: jest.fn(() => createMockFirestore()), FieldValue }));
        jest.unstable_mockModule('../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        jest.unstable_mockModule('../../src/components/tts/ttsService.js', () => ({ generateSpeech: jest.fn() }));
        jest.unstable_mockModule('../../src/components/web/server.js', () => ({
            hasActiveClients: jest.fn().mockReturnValue(true),
            sendAudioToChannel: jest.fn(),
            openClipStream: jest.fn(() => null),
            sendClipMeta: jest.fn(() => new Set()),
            dropClips: jest.fn(() => 1),
            STOP_CURRENT_AUDIO: 'STOP_CURRENT_AUDIO',
        }));
        jest.unstable_mockModule('../../src/components/tts/ttsState.js', () => ({
            getTtsState: jest.fn(async () => ({ ...mockChannelConfig, engineEnabled: true })),
            getChannelTtsConfig: jest.fn().mockResolvedValue(mockChannelConfig),
            getGlobalUserPreferences: jest.fn().mockResolvedValue({}),
            getChannelUserPreferences: jest.fn().mockResolvedValue({}),
        }));

        ttsQueue = await import('../../src/components/tts/ttsQueue.js');
        const allowList = await import('../../src/lib/allowList.js');
        allowList.updateAllowedChannels([
            { name: TWITCH, twitchUserId: '111', isActive: true },
            { name: ALT, twitchUserId: 'as:usr_1', isActive: true },
        ]);
        ttsQueue.pauseQueue(TWITCH);
        ttsQueue.pauseQueue(ALT);
    });

    it('a Twitch message deletion leaves an AltStream message with the same ID', async () => {
        await chat(TWITCH, 'twitch msg');
        await chat(ALT, 'alt msg', { platform: 'altstream' });
        ttsQueue.removeChatClips(TWITCH, { messageId: 'same-id', atMs: Date.now() });
        expect(queue(TWITCH)).toEqual([]);
        expect(queue(ALT)).toEqual(['alt msg']);
    });

    it('an AltStream message deletion leaves a Twitch message with the same ID', async () => {
        await chat(TWITCH, 'twitch msg');
        await chat(ALT, 'alt msg', { platform: 'altstream' });
        ttsQueue.removeChatClips(ALT, { messageId: 'same-id', platform: 'altstream', atMs: Date.now() });
        expect(queue(ALT)).toEqual([]);
        expect(queue(TWITCH)).toEqual(['twitch msg']);
    });

    it('an AltStream timeout removes that viewer\'s messages under the "as:" ID', async () => {
        await chat(ALT, 'one', { platform: 'altstream', messageId: 'a1' });
        await chat(ALT, 'other viewer', { platform: 'altstream', messageId: 'a2', userId: '8' });
        ttsQueue.removeChatClips(ALT, { userId: 'as:7', platform: 'altstream', atMs: Date.now() });
        expect(queue(ALT)).toEqual(['other viewer']);
    });

    it('an AltStream timeout stops a message of that viewer that is still on its way', async () => {
        ttsQueue.removeChatClips(ALT, { userId: 'as:7', platform: 'altstream', atMs: Date.now() });
        // The chat handler sends the bare author ID, and names the platform.
        await chat(ALT, 'late', { platform: 'altstream', messageId: 'a3' });
        // An item without a platform on an AltStream channel is an AltStream viewer.
        await chat(ALT, 'late too', { messageId: 'a4' });
        await chat(ALT, 'other viewer', { platform: 'altstream', messageId: 'a5', userId: '8' });
        expect(queue(ALT)).toEqual(['other viewer']);
    });

    it('a Twitch timeout does not reach an AltStream viewer with the same ID', async () => {
        await chat(ALT, 'alt', { platform: 'altstream', messageId: 'a1' });
        ttsQueue.removeChatClips(ALT, { userId: '7', atMs: Date.now() });
        expect(queue(ALT)).toEqual(['alt']);
    });

    it('remembers a removal per platform for a message still on its way', async () => {
        ttsQueue.removeChatClips(ALT, { messageId: 'late', platform: 'altstream', atMs: Date.now() });
        await chat(TWITCH, 'twitch late', { messageId: 'late' });
        await chat(ALT, 'alt late', { messageId: 'late', platform: 'altstream' });
        expect(queue(TWITCH)).toEqual(['twitch late']);
        expect(queue(ALT)).toEqual([]);
    });
});
