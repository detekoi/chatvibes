// tests/unit/lib/platform.test.js
// The identity scheme shared by every platform: Twitch values bare, AltStream
// values prefixed "as:", YouTube a satellite with no keys of its own.

import {
    PLATFORM_TWITCH,
    PLATFORM_YOUTUBE,
    PLATFORM_ALTSTREAM,
    PLATFORMS,
    ALTSTREAM_PREFIX,
    CAPABILITIES,
    isKnownPlatform,
    normalizePlatform,
    platformOf,
    stripPlatform,
    withPlatform,
    platformDisplayName,
    isValidAltStreamLogin,
    isValidAltStreamId,
    isTwitchId,
    isChannelDocKey,
    hasFirstClassViewers,
    viewerKey,
    platformCapabilities,
    channelSupports,
} from '../../../src/lib/platform.js';

describe('platform constants', () => {
    it('names the three platforms and the AltStream prefix', () => {
        expect(PLATFORMS).toEqual(['twitch', 'youtube', 'altstream']);
        expect(ALTSTREAM_PREFIX).toBe('as:');
    });

    it('knows only its own platforms', () => {
        expect(isKnownPlatform('altstream')).toBe(true);
        expect(isKnownPlatform('kick')).toBe(false);
        expect(isKnownPlatform(undefined)).toBe(false);
    });

    it('normalizes an absent or unknown platform to Twitch', () => {
        expect(normalizePlatform(undefined)).toBe(PLATFORM_TWITCH);
        expect(normalizePlatform(null)).toBe(PLATFORM_TWITCH);
        expect(normalizePlatform('kick')).toBe(PLATFORM_TWITCH);
        expect(normalizePlatform('youtube')).toBe(PLATFORM_YOUTUBE);
        expect(normalizePlatform('altstream')).toBe(PLATFORM_ALTSTREAM);
        expect(normalizePlatform('kick', null)).toBeNull();
    });
});

describe('platformOf', () => {
    it.each([
        ['foo', PLATFORM_TWITCH],
        ['#foo', PLATFORM_TWITCH],
        ['12345', PLATFORM_TWITCH],
        ['', PLATFORM_TWITCH],
        [undefined, PLATFORM_TWITCH],
        ['UCabcdef', PLATFORM_TWITCH], // a YouTube id is not self-describing
        ['as:foo', PLATFORM_ALTSTREAM],
        ['#as:foo', PLATFORM_ALTSTREAM],
        ['AS:foo', PLATFORM_ALTSTREAM],
        ['as:usr_10492819', PLATFORM_ALTSTREAM],
    ])('%p is %p', (value, platform) => {
        expect(platformOf(value)).toBe(platform);
    });

    it('never answers youtube', () => {
        expect(platformOf('youtube:UC123')).toBe(PLATFORM_TWITCH);
    });
});

describe('stripPlatform', () => {
    it.each([
        ['as:foo', 'foo'],
        ['#as:foo', 'foo'],
        ['#foo', 'foo'],
        ['foo', 'foo'],
        ['as:usr_1', 'usr_1'],
        [null, ''],
    ])('%p -> %p', (value, raw) => {
        expect(stripPlatform(value)).toBe(raw);
    });
});

describe('withPlatform', () => {
    it('prefixes AltStream values once', () => {
        expect(withPlatform(PLATFORM_ALTSTREAM, 'foo')).toBe('as:foo');
        expect(withPlatform(PLATFORM_ALTSTREAM, 'as:foo')).toBe('as:foo');
        expect(withPlatform(PLATFORM_ALTSTREAM, 'AS:usr_1')).toBe('as:usr_1');
    });

    it('leaves Twitch and YouTube values bare and unchanged', () => {
        expect(withPlatform(PLATFORM_TWITCH, '12345')).toBe('12345');
        expect(withPlatform(PLATFORM_TWITCH, 12345)).toBe('12345');
        expect(withPlatform(PLATFORM_YOUTUBE, 'UCabc')).toBe('UCabc');
    });

    it('refuses to turn an AltStream value into a Twitch or YouTube one', () => {
        expect(withPlatform(PLATFORM_TWITCH, 'as:42')).toBeNull();
        expect(withPlatform(PLATFORM_YOUTUBE, 'as:42')).toBeNull();
    });

    it('returns null for an empty value or an unknown platform', () => {
        expect(withPlatform(PLATFORM_ALTSTREAM, '')).toBeNull();
        expect(withPlatform(PLATFORM_ALTSTREAM, 'as:')).toBeNull();
        expect(withPlatform(PLATFORM_ALTSTREAM, null)).toBeNull();
        expect(withPlatform(PLATFORM_TWITCH, undefined)).toBeNull();
        expect(withPlatform('kick', 'foo')).toBeNull();
    });
});

describe('platformDisplayName', () => {
    it('gives the brand name, Twitch for anything unknown', () => {
        expect(platformDisplayName('twitch')).toBe('Twitch');
        expect(platformDisplayName('youtube')).toBe('YouTube');
        expect(platformDisplayName('altstream')).toBe('AltStream');
        expect(platformDisplayName(undefined)).toBe('Twitch');
    });
});

describe('validators', () => {
    it('checks an AltStream login', () => {
        expect(isValidAltStreamLogin('letsgo_ashe')).toBe(true);
        expect(isValidAltStreamLogin('Upper')).toBe(false);
        expect(isValidAltStreamLogin('as:foo')).toBe(false);
        expect(isValidAltStreamLogin('')).toBe(false);
        expect(isValidAltStreamLogin('a'.repeat(41))).toBe(false);
        expect(isValidAltStreamLogin(42)).toBe(false);
    });

    it('checks an AltStream id', () => {
        expect(isValidAltStreamId('usr_10492819')).toBe(true);
        expect(isValidAltStreamId('u-AbC_9')).toBe(true);
        expect(isValidAltStreamId('as:usr_1')).toBe(false);
        expect(isValidAltStreamId('a/b')).toBe(false);
        expect(isValidAltStreamId('')).toBe(false);
    });

    it('checks a Twitch id', () => {
        expect(isTwitchId('12345')).toBe(true);
        expect(isTwitchId(12345)).toBe(true);
        expect(isTwitchId('foo')).toBe(false);
        expect(isTwitchId('as:123')).toBe(false);
        expect(isTwitchId(undefined)).toBe(false);
    });

    it('recognises a channel document key of either platform', () => {
        expect(isChannelDocKey('12345')).toBe(true);
        expect(isChannelDocKey('as:usr_1')).toBe(true);
        expect(isChannelDocKey('foo')).toBe(false);
        expect(isChannelDocKey('#as:usr_1')).toBe(false);
        expect(isChannelDocKey('as:')).toBe(false);
        expect(isChannelDocKey('as:a/b')).toBe(false);
    });
});

describe('viewer records', () => {
    it('exist for Twitch and AltStream viewers, never for YouTube ones', () => {
        expect(hasFirstClassViewers(PLATFORM_TWITCH)).toBe(true);
        expect(hasFirstClassViewers(PLATFORM_ALTSTREAM)).toBe(true);
        expect(hasFirstClassViewers(PLATFORM_YOUTUBE)).toBe(false);
        expect(hasFirstClassViewers('kick')).toBe(false);
    });

    it('key a Twitch viewer bare and an AltStream viewer with the prefix', () => {
        expect(viewerKey(PLATFORM_TWITCH, '42')).toBe('42');
        expect(viewerKey(PLATFORM_ALTSTREAM, '42')).toBe('as:42');
        expect(viewerKey(PLATFORM_ALTSTREAM, 'as:42')).toBe('as:42');
    });

    it('give an AltStream viewer and the Twitch viewer with the same id different keys', () => {
        expect(viewerKey(PLATFORM_ALTSTREAM, '42')).not.toBe(viewerKey(PLATFORM_TWITCH, '42'));
    });

    it('give no key to a YouTube viewer, a missing id or a mismatched id', () => {
        expect(viewerKey(PLATFORM_YOUTUBE, 'UCabc')).toBeNull();
        expect(viewerKey(PLATFORM_TWITCH, null)).toBeNull();
        expect(viewerKey(PLATFORM_TWITCH, 'as:42')).toBeNull();
    });
});

describe('capabilities', () => {
    it('lists the capability names', () => {
        expect(CAPABILITIES).toEqual([
            'cheers', 'follows', 'vip', 'subscribers', 'rewardCreate',
            'sharedChat', 'emoteFragments', 'externalPronouns', 'watchStreaks', 'giftSubs',
        ]);
    });

    it('gives Twitch every capability', () => {
        for (const name of CAPABILITIES) expect(platformCapabilities(PLATFORM_TWITCH)[name]).toBe(true);
    });

    it('gives AltStream only subscribers', () => {
        const caps = platformCapabilities(PLATFORM_ALTSTREAM);
        expect(Object.keys(caps).filter(name => caps[name])).toEqual(['subscribers']);
    });

    it('gives YouTube and unknown platforms nothing', () => {
        for (const name of CAPABILITIES) {
            expect(platformCapabilities(PLATFORM_YOUTUBE)[name]).toBe(false);
            expect(platformCapabilities('kick')[name]).toBe(false);
        }
    });

    it('cannot be changed by a caller', () => {
        expect(Object.isFrozen(platformCapabilities(PLATFORM_TWITCH))).toBe(true);
    });

    it('answers per channel from the channel name or key', () => {
        expect(channelSupports('foo', 'cheers')).toBe(true);
        expect(channelSupports('#foo', 'vip')).toBe(true);
        expect(channelSupports('as:foo', 'cheers')).toBe(false);
        expect(channelSupports('#as:foo', 'subscribers')).toBe(true);
        expect(channelSupports('as:usr_1', 'sharedChat')).toBe(false);
        expect(channelSupports('foo', 'notACapability')).toBe(false);
    });
});
