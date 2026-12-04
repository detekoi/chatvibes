// tests/unit/altstream/altstreamPlatformSeams.test.js
// The places where AltStream meets shared code: the approval script's helpers,
// YouTube staying off on an AltStream channel, the inbox carrying a platform,
// the managedChannels listener handing AltStream changes to the proxy sync, and
// a cleared chat in the queue's removal rules.

import { jest } from '@jest/globals';
import { createFakeFirestore, flush } from '../../helpers/fakeFirestore.js';

describe('approval helpers (scripts/approve-altstream-channel.js)', () => {
    let lib;
    let db;
    beforeEach(async () => {
        lib = await import('../../../scripts/lib/altstreamApprovals.js');
        db = createFakeFirestore();
    });

    it('normalizes a login and refuses one AltStream would not have', () => {
        expect(lib.normalizeApprovalLogin('@ParfaitFair')).toBe('parfaitfair');
        expect(lib.normalizeApprovalLogin('as:parfait_fair')).toBe('parfait_fair');
        expect(lib.normalizeApprovalLogin('no spaces')).toBeNull();
        expect(lib.normalizeApprovalLogin('')).toBeNull();
    });

    it('approves once, keeps the first time, revokes, and lists', async () => {
        const first = new Date('2026-12-01T00:00:00Z');
        await expect(lib.approveAltStreamChannel(db, 'parfaitfair', { now: first })).resolves.toEqual({ login: 'parfaitfair', created: true });
        await expect(lib.approveAltStreamChannel(db, 'parfaitfair')).resolves.toEqual({ login: 'parfaitfair', created: false });
        await lib.approveAltStreamChannel(db, 'another');
        const rows = await lib.listAltStreamApprovals(db);
        expect(rows.map(r => r.login)).toEqual(['another', 'parfaitfair']);
        expect(rows[1].approvedAt.getTime()).toBe(first.getTime());
        await expect(lib.revokeAltStreamChannel(db, 'parfaitfair')).resolves.toEqual({ login: 'parfaitfair', existed: true });
        await expect(lib.revokeAltStreamChannel(db, 'parfaitfair')).resolves.toEqual({ login: 'parfaitfair', existed: false });
        expect((await lib.listAltStreamApprovals(db)).map(r => r.login)).toEqual(['another']);
    });
});

describe('YouTube on an AltStream channel', () => {
    it('is off whatever youtubeEnabled says', async () => {
        jest.resetModules();
        jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        jest.unstable_mockModule('../../../src/components/tts/ttsState.js', () => ({
            getTtsState: jest.fn(), getAllChannelConfigs: jest.fn(() => new Map()), onYouTubeConfigChange: jest.fn(),
        }));
        jest.unstable_mockModule('../../../src/lib/ttsDispatch.js', () => ({ dispatchYouTubeTtsEvent: jest.fn() }));
        const { youTubeEnabledFor } = await import('../../../src/components/youtube/ytChatClient.js');
        const on = { youtubeEnabled: true, youtubeHandle: '@parfaitfair' };
        expect(youTubeEnabledFor('as:usr-1', on)).toBe(false);
        expect(youTubeEnabledFor('12345', on)).toBe(true);
        expect(youTubeEnabledFor('12345', { youtubeEnabled: true })).toBe(false);
    });
});

describe('the channel inbox', () => {
    it('carries the platform of an AltStream event, and reads Twitch for a document without one', async () => {
        jest.resetModules();
        jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        const { createChannelInbox } = await import('../../../src/lib/channelInbox.js');
        const db = createFakeFirestore();
        const inbox = id => createChannelInbox({ getDb: () => db, instanceId: id, ownsBroadcaster: () => id === 'owner', now: () => 1000 });
        const sender = inbox('sender');
        const owner = inbox('owner');
        const handled = [];
        owner.startInbox('as:usr-1', e => handled.push(e));

        await sender.forwardToInbox('as:usr-1', { messageId: 'as:parfaitfair:message:1', payload: JSON.stringify({ platform: 'altstream' }), platform: 'altstream' });
        await sender.forwardToInbox('as:usr-1', { messageId: 'twitch-1', payload: JSON.stringify({ subscription: {} }) });
        await flush();

        expect(handled.map(e => [e.messageId, e.platform])).toEqual([
            ['as:parfaitfair:message:1', 'altstream'],
            ['twitch-1', 'twitch'],
        ]);
        owner.stopAllInboxes();
    });
});

describe('the managedChannels listener', () => {
    it('hands AltStream changes to onAltStreamChanges, the first snapshot included, and keeps them from EventSub', async () => {
        jest.resetModules();
        const db = createFakeFirestore();
        const subscribe = jest.fn();
        jest.unstable_mockModule('@google-cloud/firestore', () => ({ Firestore: jest.fn(() => db) }));
        jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        jest.unstable_mockModule('../../../src/components/twitch/twitchSubs.js', () => ({
            subscribeChannelToTtsEvents: subscribe,
            deleteChannelEventSubSubscriptions: jest.fn().mockResolvedValue({ deleted: 0, errors: 0 }),
        }));
        jest.unstable_mockModule('../../../src/components/twitch/helixClient.js', () => ({ getUsersByLogin: jest.fn().mockResolvedValue([]) }));
        const channelManager = await import('../../../src/components/twitch/channelManager.js');
        await channelManager.initializeChannelManager();

        db._seed('managedChannels/as:usr-1', { channelName: 'parfaitfair', platform: 'altstream', platformUserId: 'usr-1', isActive: true });
        const onAltStreamChanges = jest.fn().mockResolvedValue(undefined);
        const unsubscribe = channelManager.listenForChannelChanges({ onAltStreamChanges });
        await flush();

        expect(onAltStreamChanges).toHaveBeenCalledWith([
            expect.objectContaining({ channelName: 'as:parfaitfair', twitchUserId: 'as:usr-1', isActive: true, platform: 'altstream' }),
        ], { initial: true });

        db._seed('managedChannels/as:usr-1', { channelName: 'parfaitfair', platform: 'altstream', platformUserId: 'usr-1', isActive: false });
        await flush();
        expect(onAltStreamChanges).toHaveBeenLastCalledWith([
            expect.objectContaining({ type: 'modified', isActive: false }),
        ], { initial: false });
        expect(subscribe).not.toHaveBeenCalled();
        unsubscribe();
    });
});

describe('a cleared chat in the queue', () => {
    it('removes earlier AltStream chat clips of the channel, not announcements or Twitch clips', async () => {
        jest.resetModules();
        jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        jest.unstable_mockModule('../../../src/components/web/server.js', () => ({
            sendAudioToChannel: jest.fn(), hasActiveClients: jest.fn(() => true), openClipStream: jest.fn(() => null),
            sendClipMeta: jest.fn(() => new Set()), dropClips: jest.fn(() => 0), STOP_CURRENT_AUDIO: 'STOP',
        }));
        jest.unstable_mockModule('../../../src/components/tts/ttsService.js', () => ({ generateSpeech: jest.fn() }));
        jest.unstable_mockModule('../../../src/components/tts/ttsState.js', () => ({
            getTtsState: jest.fn().mockResolvedValue({}),
            getChannelTtsConfig: jest.fn().mockResolvedValue({}),
            getGlobalUserPreferences: jest.fn().mockResolvedValue({}),
            getChannelUserPreferences: jest.fn().mockResolvedValue({}),
        }));
        const ttsQueue = await import('../../../src/components/tts/ttsQueue.js');
        const cq = ttsQueue.getOrCreateChannelQueue('as:parfaitfair');
        const now = Date.now();
        cq.queue = [
            { text: 'chat', messageId: '1', platform: 'altstream', chatAtMs: now - 1000 },
            { text: 'event', type: 'event', platform: 'altstream' },
            { text: 'later chat', messageId: '3', platform: 'altstream', chatAtMs: now + 60_000 },
            { text: 'twitch chat', messageId: '4', chatAtMs: now - 1000 },
        ];
        const result = ttsQueue.removeChatClips('as:parfaitfair', { all: true, platform: 'altstream', atMs: now });
        expect(result.queued).toBe(1);
        expect(cq.queue.map(i => i.text)).toEqual(['event', 'later chat', 'twitch chat']);
    });
});
