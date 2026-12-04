// tests/unit/channelManagerPlatforms.test.js
// managedChannels documents of both platforms. An AltStream document (keyed
// "as:<id>", platform 'altstream') is approved under "as:<login>" and "as:<id>",
// next to a Twitch channel with the same login, and EventSub and Helix are never
// asked about it.

import { jest } from '@jest/globals';
import { createFakeFirestore, flush } from '../helpers/fakeFirestore.js';

const db = createFakeFirestore();

jest.unstable_mockModule('../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn() },
}));
jest.unstable_mockModule('@google-cloud/firestore', () => ({ Firestore: jest.fn(() => db) }));
const mockSubs = {
    subscribeChannelToTtsEvents: jest.fn().mockResolvedValue({ successful: [], failed: [] }),
    deleteChannelEventSubSubscriptions: jest.fn().mockResolvedValue({ deleted: 0, errors: 0 }),
};
jest.unstable_mockModule('../../src/components/twitch/twitchSubs.js', () => mockSubs);
const mockHelix = { getUsersByLogin: jest.fn().mockResolvedValue([]) };
jest.unstable_mockModule('../../src/components/twitch/helixClient.js', () => mockHelix);

const channelManager = await import('../../src/components/twitch/channelManager.js');
const allowList = await import('../../src/lib/allowList.js');
const { managedChannelIdentity } = channelManager;

describe('managedChannelIdentity', () => {
    test('reads a document without a platform as Twitch, exactly as before', () => {
        expect(managedChannelIdentity('111', { channelName: 'SameName', twitchUserId: '111' }))
            .toEqual({ platform: 'twitch', name: 'samename', key: '111' });
        expect(managedChannelIdentity('legacylogin', { channelName: 'legacylogin' }))
            .toEqual({ platform: 'twitch', name: 'legacylogin', key: null });
    });

    test('prefixes the name and key of an AltStream document', () => {
        expect(managedChannelIdentity('as:usr_1', { channelName: 'samename', platform: 'altstream', platformUserId: 'usr_1' }))
            .toEqual({ platform: 'altstream', name: 'as:samename', key: 'as:usr_1' });
    });

    test('takes the key from the document ID when platformUserId is missing', () => {
        expect(managedChannelIdentity('as:usr_1', { channelName: 'samename', platform: 'altstream' }))
            .toEqual({ platform: 'altstream', name: 'as:samename', key: 'as:usr_1' });
        expect(managedChannelIdentity('as:usr_1', { channelName: 'samename' }))
            .toEqual({ platform: 'altstream', name: 'as:samename', key: 'as:usr_1' });
    });

    test('skips a document on a platform the bot cannot run on, rather than guessing Twitch', () => {
        expect(managedChannelIdentity('x', { channelName: 'samename', platform: 'kick' })).toBeNull();
        expect(managedChannelIdentity('x', { channelName: 'samename', platform: 'youtube' })).toBeNull();
        expect(managedChannelIdentity('x', { platform: 'altstream' })).toBeNull();
    });
});

describe('managed channels on two platforms', () => {
    let unsubscribe;

    beforeAll(async () => {
        db._seed('managedChannels/111', { channelName: 'samename', twitchUserId: '111', isActive: true });
        db._seed('managedChannels/as:usr_1', { channelName: 'samename', platform: 'altstream', platformUserId: 'usr_1', isActive: true });
        await channelManager.initializeChannelManager();
    });

    afterAll(() => unsubscribe?.());

    test('approves both channels separately and lists them by platform', async () => {
        await expect(channelManager.getActiveManagedChannels()).resolves.toEqual(['samename', 'as:samename']);
        await expect(channelManager.getActiveManagedChannels({ platform: 'twitch' })).resolves.toEqual(['samename']);
        await expect(channelManager.getActiveManagedChannels({ platform: 'altstream' })).resolves.toEqual(['as:samename']);

        expect(allowList.getChannelIdFromName('samename')).toBe('111');
        expect(allowList.getChannelIdFromName('as:samename')).toBe('as:usr_1');
        expect(allowList.isChannelActive('as:usr_1')).toBe(true);
    });

    test('lists every managed channel with its platform', async () => {
        const all = await channelManager.getAllManagedChannels();
        expect(all.map(c => [c.channelName, c.platform])).toEqual([['samename', 'twitch'], ['as:samename', 'altstream']]);
        const alt = await channelManager.getAllManagedChannels({ platform: 'altstream' });
        expect(alt.map(c => c.channelName)).toEqual(['as:samename']);
    });

    test('subscribes and unsubscribes EventSub for the Twitch channel only', async () => {
        unsubscribe = channelManager.listenForChannelChanges();
        await flush();

        // Switch both off, then both on, then delete the AltStream one.
        db._seed('managedChannels/as:usr_1', { channelName: 'samename', platform: 'altstream', platformUserId: 'usr_1', isActive: false });
        await flush();
        expect(allowList.isChannelActive('as:samename')).toBe(false);
        expect(allowList.isChannelActive('samename')).toBe(true);

        db._seed('managedChannels/as:usr_1', { channelName: 'samename', platform: 'altstream', platformUserId: 'usr_1', isActive: true });
        await flush();
        expect(allowList.isChannelActive('as:samename')).toBe(true);

        await db.collection('managedChannels').doc('as:usr_1').delete();
        await flush();
        expect(allowList.isChannelAllowed('as:samename')).toBe(false);
        expect(allowList.isChannelAllowed('samename')).toBe(true);

        expect(mockSubs.subscribeChannelToTtsEvents).not.toHaveBeenCalled();
        expect(mockSubs.deleteChannelEventSubSubscriptions).not.toHaveBeenCalled();
        expect(mockHelix.getUsersByLogin).not.toHaveBeenCalled();

        db._seed('managedChannels/111', { channelName: 'samename', twitchUserId: '111', isActive: false });
        await flush();
        expect(mockSubs.deleteChannelEventSubSubscriptions).toHaveBeenCalledWith('111');
        expect(allowList.isChannelActive('samename')).toBe(false);
    });
});
