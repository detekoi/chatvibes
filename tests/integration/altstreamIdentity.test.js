// tests/integration/altstreamIdentity.test.js
// A Twitch channel and an AltStream channel with the same login, and a Twitch
// viewer and an AltStream viewer with the same account ID, never share data. Real
// allowList, ttsState and ttsQueue over a mock Firestore: the channel config is
// read under each channel's own key, and an AltStream viewer reads and writes only
// ttsUserPreferences/as:<id>, never the Twitch viewer's document.

import { jest } from '@jest/globals';
import { createMockFirestore, FieldValue, FieldPath } from '../helpers/mockFirestore.js';
import { mockChannelConfig } from '../helpers/testData.js';

const TWITCH_CHANNEL = 'samename';
const TWITCH_CHANNEL_ID = '111';
const ALT_CHANNEL = 'as:samename';
const ALT_CHANNEL_ID = 'as:usr_1';
const SHARED_ACCOUNT_ID = '42';

describe('AltStream identity: same names, same IDs, separate data', () => {
    let mockDb;
    let ttsState;
    let ttsQueue;
    let mockGenerateSpeech;

    const settle = () => new Promise(resolve => setTimeout(resolve, 50));
    const spokenVoices = () => mockGenerateSpeech.mock.calls.map(call => call[1]);

    beforeEach(async () => {
        jest.resetModules();
        mockDb = createMockFirestore();
        jest.unstable_mockModule('@google-cloud/firestore', () => ({
            Firestore: jest.fn(() => mockDb),
            FieldValue,
            FieldPath,
        }));
        mockGenerateSpeech = jest.fn().mockResolvedValue({
            kind: 'buffer', data: Buffer.from([0x52, 0x49, 0x46, 0x46]), mime: 'audio/wav',
        });
        jest.unstable_mockModule('../../src/components/tts/ttsService.js', () => ({
            generateSpeech: mockGenerateSpeech,
            getAvailableVoices: jest.fn().mockResolvedValue([]),
        }));
        jest.unstable_mockModule('../../src/components/web/server.js', () => ({
            sendAudioToChannel: jest.fn(),
            hasActiveClients: jest.fn(() => true),
            openClipStream: jest.fn(() => null),
            sendClipMeta: jest.fn(() => new Set()),
            dropClips: jest.fn(() => 0),
            STOP_CURRENT_AUDIO: 'STOP_CURRENT_AUDIO',
        }));

        ttsState = await import('../../src/components/tts/ttsState.js');
        ttsQueue = await import('../../src/components/tts/ttsQueue.js');
        const allowList = await import('../../src/lib/allowList.js');
        allowList.updateAllowedChannels([
            { name: TWITCH_CHANNEL, twitchUserId: TWITCH_CHANNEL_ID, isActive: true },
            { name: ALT_CHANNEL, twitchUserId: ALT_CHANNEL_ID, isActive: true },
        ]);

        await mockDb.collection('ttsChannelConfigs').doc(TWITCH_CHANNEL_ID).set({ ...mockChannelConfig, voiceId: 'kore' });
        await mockDb.collection('ttsChannelConfigs').doc(ALT_CHANNEL_ID).set({ ...mockChannelConfig, voiceId: 'charon' });
        await ttsState.initializeTtsState();
    });

    afterEach(() => jest.clearAllMocks());

    describe('channel config', () => {
        it('reads each channel from its own document', async () => {
            expect((await ttsState.getTtsState(TWITCH_CHANNEL)).voiceId).toBe('kore');
            expect((await ttsState.getTtsState(ALT_CHANNEL)).voiceId).toBe('charon');
            expect((await ttsState.getTtsState(ALT_CHANNEL_ID)).voiceId).toBe('charon');
        });

        it('writes each channel to its own document', async () => {
            expect(await ttsState.setTtsState(ALT_CHANNEL, 'voiceId', 'aoede')).toBe(true);
            expect((await mockDb.collection('ttsChannelConfigs').doc(ALT_CHANNEL_ID).get()).data().voiceId).toBe('aoede');
            expect((await mockDb.collection('ttsChannelConfigs').doc(TWITCH_CHANNEL_ID).get()).data().voiceId).toBe('kore');
        });

        it('refuses to write an AltStream channel the allow-list does not know', async () => {
            expect(await ttsState.setTtsState('as:stranger', 'voiceId', 'aoede')).toBe(false);
            expect((await mockDb.collection('ttsChannelConfigs').doc('as:stranger').get()).exists).toBe(false);
            expect((await mockDb.collection('ttsChannelConfigs').doc('stranger').get()).exists).toBe(false);
        });
    });

    describe('viewer preferences', () => {
        beforeEach(async () => {
            // The Twitch viewer 42 chose a voice and opted out everywhere.
            await mockDb.collection('ttsUserPreferences').doc(SHARED_ACCOUNT_ID).set({ voiceId: 'zephyr', globalOptOut: true });
        });

        it('never applies the Twitch viewer\'s preferences or opt-out to the AltStream viewer with the same ID', async () => {
            await ttsQueue.enqueue(ALT_CHANNEL, { text: 'hi from altstream', user: 'alt', userId: SHARED_ACCOUNT_ID, type: 'chat', platform: 'altstream' });
            await settle();
            expect(spokenVoices()).toEqual(['charon']);
        });

        it('treats an item without a platform on an AltStream channel as an AltStream viewer', async () => {
            await ttsQueue.enqueue(ALT_CHANNEL, { text: 'no platform field', user: 'alt', userId: SHARED_ACCOUNT_ID, type: 'chat' });
            await settle();
            expect(spokenVoices()).toEqual(['charon']);
        });

        it('still applies the opt-out to the Twitch viewer', async () => {
            await ttsQueue.enqueue(TWITCH_CHANNEL, { text: 'hi from twitch', user: 'tw', userId: SHARED_ACCOUNT_ID, type: 'chat' });
            await settle();
            expect(mockGenerateSpeech).not.toHaveBeenCalled();
        });

        it('applies the AltStream viewer\'s own preferences, read from as:<id>', async () => {
            await mockDb.collection('ttsUserPreferences').doc(`as:${SHARED_ACCOUNT_ID}`).set({ voiceId: 'aoede' });
            await ttsQueue.enqueue(ALT_CHANNEL, { text: 'my own voice', user: 'alt', userId: SHARED_ACCOUNT_ID, type: 'chat', platform: 'altstream' });
            await settle();
            expect(spokenVoices()).toEqual(['aoede']);
        });

        it('applies the AltStream viewer\'s own opt-out', async () => {
            await mockDb.collection('ttsUserPreferences').doc(`as:${SHARED_ACCOUNT_ID}`).set({ globalOptOut: true });
            await ttsQueue.enqueue(ALT_CHANNEL, { text: 'opted out', user: 'alt', userId: `as:${SHARED_ACCOUNT_ID}`, type: 'chat', platform: 'altstream' });
            await settle();
            expect(mockGenerateSpeech).not.toHaveBeenCalled();
            expect(await ttsState.isViewerGloballyOptedOut(`as:${SHARED_ACCOUNT_ID}`)).toBe(true);
        });

        it('keeps the AltStream viewer ID on the queue item in its "as:" form', async () => {
            ttsQueue.pauseQueue(ALT_CHANNEL);
            await ttsQueue.enqueue(ALT_CHANNEL, { text: 'queued', user: 'alt', userId: SHARED_ACCOUNT_ID, type: 'chat', platform: 'altstream' });
            const [item] = ttsQueue.getOrCreateChannelQueue(ALT_CHANNEL).queue;
            expect(item).toMatchObject({ userId: `as:${SHARED_ACCOUNT_ID}`, platform: 'altstream' });
        });

        it('reads no viewer record for a YouTube viewer, even with a numeric ID', async () => {
            await ttsQueue.enqueue(TWITCH_CHANNEL, { text: 'from youtube', user: 'yt', userId: SHARED_ACCOUNT_ID, type: 'chat', platform: 'youtube' });
            await settle();
            expect(spokenVoices()).toEqual(['kore']);
        });
    });
});
