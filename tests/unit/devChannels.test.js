// tests/unit/devChannels.test.js
// Local development: the test channels of both platforms are in the allow-list
// together. An empty allow-list permits every channel, so the first AltStream
// test channel must not shut out the Twitch test channels.

import { jest } from '@jest/globals';
import { createFakeFirestore } from '../helpers/fakeFirestore.js';

const db = createFakeFirestore();

jest.unstable_mockModule('../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn() },
}));
jest.unstable_mockModule('@google-cloud/firestore', () => ({ Firestore: jest.fn(() => db) }));
jest.unstable_mockModule('../../src/components/twitch/twitchSubs.js', () => ({
    subscribeChannelToTtsEvents: jest.fn(),
    deleteChannelEventSubSubscriptions: jest.fn(),
}));
jest.unstable_mockModule('../../src/components/twitch/helixClient.js', () => ({ getUsersByLogin: jest.fn() }));

const channelManager = await import('../../src/components/twitch/channelManager.js');
const allowList = await import('../../src/lib/allowList.js');

describe('development test channels', () => {
    beforeAll(async () => {
        db._seed('managedChannels/111', { channelName: 'devtwitch', twitchUserId: '111', isActive: false });
        db._seed('managedChannels/222', { channelName: 'production', twitchUserId: '222', isActive: true });
        db._seed('managedChannels/as:usr_1', { channelName: 'devalt', platform: 'altstream', platformUserId: 'usr_1', isActive: false });
        db._seed('managedChannels/as:usr_2', { channelName: 'devtwitch', platform: 'altstream', platformUserId: 'usr_2', isActive: false });
        await channelManager.initializeChannelManager();
        allowList.updateAllowedChannels([]);
    });

    test('an AltStream test channel leaves the Twitch test channels allowed', async () => {
        await channelManager.activateDevTwitchChannels(['devtwitch', 'nodoc']);
        await expect(channelManager.activateDevAltStreamChannels(['devalt'])).resolves.toEqual(['as:devalt']);

        expect(allowList.isChannelActive('as:devalt')).toBe(true);
        expect(allowList.isChannelActive('as:usr_1')).toBe(true);
        // With a managedChannels document: by name and by Twitch user ID.
        expect(allowList.isChannelActive('devtwitch')).toBe(true);
        expect(allowList.isChannelActive('111')).toBe(true);
        expect(allowList.getChannelIdFromName('devtwitch')).toBe('111');
        // Without one: by name.
        expect(allowList.isChannelAllowed('nodoc')).toBe(true);
        expect(allowList.isChannelActive('nodoc')).toBe(true);
    });

    test('channels that are not named stay out', () => {
        expect(allowList.isChannelAllowed('production')).toBe(false);
        expect(allowList.isChannelAllowed('222')).toBe(false);
        // The AltStream channel with the same login as a Twitch test channel.
        expect(allowList.isChannelAllowed('as:devtwitch')).toBe(false);
        expect(allowList.isChannelAllowed('as:usr_2')).toBe(false);
    });
});
