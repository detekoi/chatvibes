// tests/unit/lib/allowListPlatforms.test.js
// A Twitch channel and an AltStream channel with the same login are two channels.
// The allow-list holds the AltStream one as "as:<login>" / "as:<id>", so no lookup
// by name or by ID can cross from one to the other.

const {
    isChannelAllowed,
    isChannelActive,
    updateAllowedChannels,
    setChannelActive,
    removeAllowedChannel,
    getChannelIdFromName,
    getChannelNameFromId,
    resolveToChannelName,
    resolveToChannelId,
    getActiveChannels,
} = await import('../../../src/lib/allowList.js');

describe('allowList: the same login on Twitch and AltStream', () => {
    beforeEach(() => {
        updateAllowedChannels([
            { name: 'samename', twitchUserId: '111', isActive: true },
            { name: 'as:samename', twitchUserId: 'as:usr_1', isActive: true },
            { name: 'twitchonly', twitchUserId: '222', isActive: true },
        ]);
    });

    it('maps each name to its own ID and back', () => {
        expect(getChannelIdFromName('samename')).toBe('111');
        expect(getChannelIdFromName('as:samename')).toBe('as:usr_1');
        expect(getChannelNameFromId('111')).toBe('samename');
        expect(getChannelNameFromId('as:usr_1')).toBe('as:samename');
    });

    it('does not approve an AltStream channel because the Twitch one of that name is approved', () => {
        expect(isChannelAllowed('twitchonly')).toBe(true);
        expect(isChannelAllowed('as:twitchonly')).toBe(false);
        expect(isChannelAllowed('as:222')).toBe(false);
    });

    it('switches one platform off without touching the other', () => {
        setChannelActive('as:samename', 'as:usr_1', false);
        expect(isChannelActive('as:samename')).toBe(false);
        expect(isChannelActive('as:usr_1')).toBe(false);
        expect(isChannelActive('samename')).toBe(true);
        expect(isChannelActive('111')).toBe(true);
    });

    it('removes one platform without revoking the other', () => {
        removeAllowedChannel('samename', '111');
        expect(isChannelAllowed('samename')).toBe(false);
        expect(isChannelAllowed('as:samename')).toBe(true);
        expect(isChannelAllowed('as:usr_1')).toBe(true);
    });

    it('resolves each identifier to its own channel name', () => {
        expect(resolveToChannelName('111')).toBe('samename');
        expect(resolveToChannelName('as:usr_1')).toBe('as:samename');
        expect(resolveToChannelName('as:samename')).toBe('as:samename');
        expect(resolveToChannelName('samename')).toBe('samename');
    });

    it('resolves each identifier to its own config document key', () => {
        expect(resolveToChannelId('samename')).toBe('111');
        expect(resolveToChannelId('111')).toBe('111');
        expect(resolveToChannelId('as:samename')).toBe('as:usr_1');
        expect(resolveToChannelId('as:usr_1')).toBe('as:usr_1');
    });

    it('resolves an unknown AltStream value to nothing, never to itself', () => {
        expect(resolveToChannelId('as:stranger')).toBeNull();
        expect(resolveToChannelId('as:twitchonly')).toBeNull();
        expect(resolveToChannelId('unknownlogin')).toBeNull();
        expect(resolveToChannelId('')).toBeNull();
    });

    it('still resolves any numeric value to itself, as before', () => {
        expect(resolveToChannelId('999')).toBe('999');
    });

    it('lists active channels by platform', () => {
        const all = getActiveChannels().map(c => c.broadcasterId).sort();
        expect(all).toEqual(['111', '222', 'as:usr_1']);
        expect(getActiveChannels({ platform: 'twitch' }).map(c => c.channelName).sort()).toEqual(['samename', 'twitchonly']);
        expect(getActiveChannels({ platform: 'altstream' })).toEqual([{ broadcasterId: 'as:usr_1', channelName: 'as:samename' }]);
    });
});
