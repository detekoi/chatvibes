// tests/unit/ignoreListAltStream.test.js
// AltStream accounts on the ignore list. The key is "altstream:<id>", whether the
// caller holds the ID bare or in the "as:<id>" form used everywhere else, and it
// never matches the Twitch account with the same ID.

import {
    ignoreKey,
    isIgnored,
    isTwitchUserIgnored,
    parseIgnoreKey,
    getIgnoreEntry,
    listIgnoredAccounts,
    PLATFORM_ALTSTREAM,
    PLATFORM_TWITCH,
} from '../../src/lib/ignoreList.js';

describe('ignore list: AltStream accounts', () => {
    it('exports the AltStream platform', () => {
        expect(PLATFORM_ALTSTREAM).toBe('altstream');
    });

    it('keys an AltStream account as altstream:<id>, without a second prefix', () => {
        expect(ignoreKey(PLATFORM_ALTSTREAM, 'usr_1')).toBe('altstream:usr_1');
        expect(ignoreKey(PLATFORM_ALTSTREAM, 'as:usr_1')).toBe('altstream:usr_1');
        expect(ignoreKey(PLATFORM_ALTSTREAM, ' as:usr_1 ')).toBe('altstream:usr_1');
        expect(ignoreKey(PLATFORM_ALTSTREAM, 'as:')).toBeNull();
    });

    it('leaves Twitch keys as they were', () => {
        expect(ignoreKey(PLATFORM_TWITCH, '42')).toBe('twitch:42');
    });

    it('parses an AltStream key back into its parts', () => {
        expect(parseIgnoreKey('altstream:usr_1')).toEqual({ platform: 'altstream', accountId: 'usr_1' });
    });

    it('never confuses an AltStream account with the Twitch account of the same ID', () => {
        const config = { ignoredUserIds: { 'twitch:42': { label: 'TwitchUser', source: 'moderator' } } };
        expect(isTwitchUserIgnored(config, '42')).toBe(true);
        expect(isIgnored(config, PLATFORM_ALTSTREAM, '42')).toBe(false);
        expect(isIgnored(config, PLATFORM_ALTSTREAM, 'as:42')).toBe(false);

        const altConfig = { ignoredUserIds: { 'altstream:42': { label: 'AltUser', source: 'self' } } };
        expect(isIgnored(altConfig, PLATFORM_ALTSTREAM, 'as:42')).toBe(true);
        expect(isTwitchUserIgnored(altConfig, '42')).toBe(false);
    });

    it('reads an AltStream entry like any other', () => {
        const config = { ignoredUserIds: { 'altstream:usr_1': { label: 'ParfaitFair', source: 'self', by: 'altstream:usr_1', at: null } } };
        expect(getIgnoreEntry(config, PLATFORM_ALTSTREAM, 'as:usr_1')).toMatchObject({
            key: 'altstream:usr_1', platform: 'altstream', accountId: 'usr_1', label: 'ParfaitFair', source: 'self',
        });
        expect(listIgnoredAccounts(config)[0].platform).toBe('altstream');
    });
});
