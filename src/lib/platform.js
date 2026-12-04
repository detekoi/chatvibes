// src/lib/platform.js
//
// Which streaming platform a channel, a document key or a viewer belongs to.
//
// Twitch values are bare, exactly as they were before a second platform existed,
// so no Firestore document had to move. AltStream values carry the prefix `as:`:
//
//   what                         Twitch            AltStream
//   channel document key         <numeric id>      as:<id>      (managedChannels,
//                                                               ttsChannelConfigs, …)
//   in-memory channel name       <login>           as:<login>   (#as:<login> in chat)
//   viewer id                    <numeric id>      as:<id>      (ttsUserPreferences)
//   ignore-list key              twitch:<id>       altstream:<id>   (see ignoreList.js)
//
// YouTube is not a channel platform. Its chat is a satellite of a Twitch channel, so
// it has no keys of its own, and a YouTube viewer id ("UC…") is bare. platformOf
// therefore cannot tell a YouTube id from a Twitch one: code that holds a YouTube
// id carries the platform next to it, as the chat items do.
//
// The scheme is shared with twitch-knowledge-bot and both dashboards. Change it in
// all of them together.

export const PLATFORM_TWITCH = 'twitch';
export const PLATFORM_YOUTUBE = 'youtube';
export const PLATFORM_ALTSTREAM = 'altstream';

/** Every platform the bot knows, channel platforms and satellites. */
export const PLATFORMS = Object.freeze([PLATFORM_TWITCH, PLATFORM_YOUTUBE, PLATFORM_ALTSTREAM]);

/** The prefix of every AltStream channel name, document key and viewer id. */
export const ALTSTREAM_PREFIX = 'as:';

// Not confirmed against the AltStream API yet (step 0 of the AltStream plan). Kept
// in one place so the check can change without a search.
const ALTSTREAM_LOGIN_PATTERN = /^[a-z0-9_]{1,40}$/;
// An AltStream account id is opaque, for example "usr_10492819".
const ALTSTREAM_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
// A Twitch account id is numeric.
const TWITCH_ID_PATTERN = /^\d+$/;

// A leading "#" (an IRC-style channel), then the AltStream prefix in any case.
const ALTSTREAM_PREFIXED = /^#?as:/i;
// The prefix alone, for a value that is not a channel name.
const ALTSTREAM_PREFIX_ONLY = /^as:/i;

const DISPLAY_NAMES = Object.freeze({
    [PLATFORM_TWITCH]: 'Twitch',
    [PLATFORM_YOUTUBE]: 'YouTube',
    [PLATFORM_ALTSTREAM]: 'AltStream',
});

/**
 * True for one of PLATFORMS.
 * @param {unknown} platform
 * @returns {boolean}
 */
export function isKnownPlatform(platform) {
    return PLATFORMS.includes(platform);
}

/**
 * A known platform as itself, anything else as `fallback`. For stored values where
 * an absent platform has always meant Twitch.
 * @param {unknown} platform
 * @param {string} [fallback=PLATFORM_TWITCH]
 * @returns {string}
 */
export function normalizePlatform(platform, fallback = PLATFORM_TWITCH) {
    return isKnownPlatform(platform) ? platform : fallback;
}

/**
 * The platform of a channel name (with or without "#"), a channel document key or
 * a viewer id. Anything without the AltStream prefix is Twitch, including an empty
 * value. Never returns PLATFORM_YOUTUBE: see the note at the top of this file.
 * @param {unknown} value
 * @returns {string}
 */
export function platformOf(value) {
    return ALTSTREAM_PREFIXED.test(String(value ?? '')) ? PLATFORM_ALTSTREAM : PLATFORM_TWITCH;
}

/**
 * The value without a leading "#" and without the platform prefix: the login or
 * id as the platform itself knows it. "#as:foo" -> "foo", "#foo" -> "foo".
 * @param {unknown} value
 * @returns {string}
 */
export function stripPlatform(value) {
    return String(value ?? '').replace(ALTSTREAM_PREFIXED, '').replace(/^#/, '');
}

/**
 * The stored form of a raw login or id on a platform. Idempotent: a value that
 * already carries the platform's own prefix is returned with the prefix in lower
 * case. Returns null for an empty value, an unknown platform, or a value that
 * carries the prefix of another platform, so that an AltStream id can never be
 * turned into a Twitch one by mistake.
 * @param {string} platform
 * @param {unknown} raw
 * @returns {string|null}
 */
export function withPlatform(platform, raw) {
    if (raw === undefined || raw === null) return null;
    const value = String(raw);
    if (!value) return null;
    if (platform === PLATFORM_ALTSTREAM) {
        if (ALTSTREAM_PREFIX_ONLY.test(value)) {
            const rest = value.slice(ALTSTREAM_PREFIX.length);
            return rest ? ALTSTREAM_PREFIX + rest : null;
        }
        return ALTSTREAM_PREFIX + value;
    }
    if (platform === PLATFORM_TWITCH || platform === PLATFORM_YOUTUBE) {
        return platformOf(value) === PLATFORM_TWITCH ? value : null;
    }
    return null;
}

/**
 * The platform's name for people: "Twitch", "YouTube", "AltStream". It is a brand
 * name, so it is never translated.
 * @param {string} platform
 * @returns {string}
 */
export function platformDisplayName(platform) {
    return DISPLAY_NAMES[platform] || DISPLAY_NAMES[PLATFORM_TWITCH];
}

/** @param {unknown} login A bare AltStream login (no prefix). */
export function isValidAltStreamLogin(login) {
    return typeof login === 'string' && ALTSTREAM_LOGIN_PATTERN.test(login);
}

/** @param {unknown} id A bare AltStream account id (no prefix). */
export function isValidAltStreamId(id) {
    return typeof id === 'string' && ALTSTREAM_ID_PATTERN.test(id);
}

/** @param {unknown} id A Twitch account id. */
export function isTwitchId(id) {
    return TWITCH_ID_PATTERN.test(String(id ?? ''));
}

/**
 * True when the value has the shape of a channel document key: a numeric Twitch
 * broadcaster id, or "as:" and a valid AltStream id. This replaces the old
 * `/^\d+$/` test for "is this an id or a login". An AltStream key and an AltStream
 * channel name can have the same shape ("as:usr_1"), so for AltStream only the
 * allow-list can tell them apart (allowList.resolveToChannelId).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isChannelDocKey(value) {
    const text = String(value ?? '');
    if (platformOf(text) === PLATFORM_ALTSTREAM) {
        return !text.startsWith('#') && isValidAltStreamId(stripPlatform(text));
    }
    return isTwitchId(text);
}

// --- Viewers ---------------------------------------------------------------

// Platforms whose viewers have a record of their own: preferences, the global
// opt-out. A YouTube viewer has none; nothing writes one.
const FIRST_CLASS_VIEWERS = new Set([PLATFORM_TWITCH, PLATFORM_ALTSTREAM]);

/**
 * Whether a viewer on this platform can have preferences and a global opt-out.
 * @param {string} platform
 * @returns {boolean}
 */
export function hasFirstClassViewers(platform) {
    return FIRST_CLASS_VIEWERS.has(platform);
}

/**
 * The id of a viewer's own record (`ttsUserPreferences/<id>`, legacy
 * `userPreferences.<id>`): the bare id on Twitch, "as:<id>" on AltStream. Null for
 * a platform without viewer records, a missing id, or an id of another platform.
 * @param {string} platform
 * @param {unknown} accountId
 * @returns {string|null}
 */
export function viewerKey(platform, accountId) {
    if (!hasFirstClassViewers(platform)) return null;
    return withPlatform(platform, accountId);
}

// --- Capabilities ----------------------------------------------------------

/**
 * What a channel platform offers. Features and dashboard cards read this instead of
 * asking which platform a channel is on.
 *
 *   cheers            Bits and cheer messages
 *   follows           Follow events
 *   vip               A VIP role
 *   subscribers       A subscriber role
 *   rewardCreate      An API to create channel point rewards
 *   sharedChat        Shared chat sessions between channels
 *   emoteFragments    Chat messages split into text and emote fragments
 *   externalPronouns  Pronouns from an outside service (alejo.io)
 *   watchStreaks      Watch streak notifications
 *   giftSubs          Gifted subscriptions
 */
export const CAPABILITIES = Object.freeze([
    'cheers', 'follows', 'vip', 'subscribers', 'rewardCreate',
    'sharedChat', 'emoteFragments', 'externalPronouns', 'watchStreaks', 'giftSubs',
]);

const capabilitySet = (enabled) =>
    Object.freeze(Object.fromEntries(CAPABILITIES.map(name => [name, enabled.includes(name)])));

const CAPABILITY_TABLE = Object.freeze({
    [PLATFORM_TWITCH]: capabilitySet(CAPABILITIES),
    [PLATFORM_ALTSTREAM]: capabilitySet(['subscribers']),
    // Not a channel platform: a YouTube chat is a satellite of a Twitch channel.
    [PLATFORM_YOUTUBE]: capabilitySet([]),
});

const NO_CAPABILITIES = capabilitySet([]);

/**
 * The capability table of a platform. An unknown platform has none.
 * @param {string} platform
 * @returns {Readonly<Record<string, boolean>>}
 */
export function platformCapabilities(platform) {
    return CAPABILITY_TABLE[platform] || NO_CAPABILITIES;
}

/**
 * Whether the platform of a channel offers a capability.
 * @param {string} channelName In-memory channel name or document key.
 * @param {string} capability One of CAPABILITIES.
 * @returns {boolean}
 */
export function channelSupports(channelName, capability) {
    return platformCapabilities(platformOf(channelName))[capability] === true;
}
