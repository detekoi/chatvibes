// src/components/altstream/events.js
// AltStream webhooks other than chat: moderation, announcements and rewards.
//
//   delete          one message was deleted (`targetId` is its message id)
//   clear           the chat was cleared (one viewer's messages, when the event
//                   names a viewer)
//   tip             a supporter tipped; announced like a cheer
//   subscription    a viewer subscribed to the channel
//   shop            a viewer bought something from the channel's shop
//   raid_received   another channel raided this one
//   redemption      a reward was redeemed: the TTS reward is read and settled,
//                   any other is announced
//
// Only the message and reply shapes were seen live. The others are documented
// but not seen, so every field is read tolerantly, a missing field never throws,
// and a shape the reader does not recognize is logged once (debug) for each type.

import logger from '../../lib/logger.js';
import { currentTiming } from '../../lib/ttsTiming.js';
import { removeChatClips } from '../tts/ttsQueue.js';
import { getTtsState, getUserEmoteModePreference, isViewerGloballyOptedOut } from '../tts/ttsState.js';
import { dispatchTtsEvent } from '../../lib/ttsDispatch.js';
import { formatTtsText } from '../../lib/formatTtsText.js';
import { messageLimitOf, messageLength, exceedsMessageLimit, REFUSAL_TOO_LONG } from '../../lib/messageLength.js';
import { enqueueMessage } from '../../lib/chatSender.js';
import { getPronunciationRules, withSpokenNames } from '../../lib/textRewrite/pronunciation.js';
import { getTranslator, resolveChannelLocale } from '../../i18n/index.js';
import { isIgnored, getIgnoreEntry, canSelfUnignore } from '../../lib/ignoreList.js';
import { containsBannedWord } from '../../lib/bannedWords.js';
import { isRewardMuted } from '../../lib/rewardMuteList.js';
import { PLATFORM_ALTSTREAM, viewerKey } from '../../lib/platform.js';
import { getChannelEmotes, idText, settleRedemption, ALTSTREAM_MAX_MESSAGE_LENGTH } from './altstreamClient.js';
import { buildAltStreamFragments, processAltStreamEmotes } from './emotes.js';
import { altStreamTtsRewardId } from './ttsReward.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => (typeof value === 'string' ? value.trim() : '');

export const ANNOUNCEMENT_TYPES = Object.freeze(['tip', 'subscription', 'shop', 'raid_received']);
export const REMOVAL_TYPES = Object.freeze(['delete', 'clear']);

// --- Shape reporting ---

const reportedShapes = new Set();

/** Log once for each type and problem that an event did not have the expected shape. */
function reportShape(type, problem, keys) {
    const id = `${type}:${problem}`;
    if (reportedShapes.has(id)) return;
    reportedShapes.add(id);
    logger.debug({ type, problem, keys }, '[AltStream] Event shape not recognized');
}

const keysOf = value => (isObject(value) ? Object.keys(value).slice(0, 20) : typeof value);

/**
 * A person named in an event: an object with some of id, displayName,
 * channelName, username, name, pronouns; or a bare name.
 */
function readPerson(value) {
    if (typeof value === 'string') {
        const name = value.trim();
        return { id: '', name, login: name.toLowerCase(), pronouns: null };
    }
    if (!isObject(value)) return null;
    const login = (text(value.channelName) || text(value.username) || text(value.login)).toLowerCase();
    const name = text(value.displayName) || text(value.name) || login;
    return { id: idText(value.id), name, login, pronouns: text(value.pronouns) || null };
}

/** The first person found under any of the given fields. */
function personFrom(event, fields) {
    for (const field of fields) {
        const person = readPerson(event?.[field]);
        if (person && (person.name || person.id)) return person;
    }
    return null;
}

/** A finite number from a number or a numeric string, or null. */
function numberFrom(...values) {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    }
    return null;
}

/** The text of a message field that is a string or `{ text }`. */
function messageText(value) {
    if (typeof value === 'string') return value.trim();
    if (isObject(value)) return text(value.text);
    return '';
}

// --- Moderation ---

/**
 * The removal a `delete` or `clear` event describes, or null.
 * @param {'delete'|'clear'} type
 * @param {object} event
 * @returns {import('../tts/ttsQueue.js').ChatRemoval|null}
 */
export function altStreamRemovalFor(type, event) {
    const atMs = currentTiming()?.receivedMs ?? Date.now();
    if (type === 'delete') {
        const messageId = idText(event?.targetId) || idText(event?.messageId) || idText(event?.message?.id);
        if (!messageId) {
            reportShape(type, 'no target id', keysOf(event));
            return null;
        }
        return { messageId, platform: PLATFORM_ALTSTREAM, atMs };
    }
    if (type === 'clear') {
        // A clear that names a viewer removes that viewer's messages; one that
        // names nobody removes the whole chat.
        const userId = idText(event?.targetUserId) || idText(event?.userId) || idText(event?.user?.id);
        return userId
            ? { userId: viewerKey(PLATFORM_ALTSTREAM, userId), platform: PLATFORM_ALTSTREAM, atMs }
            : { all: true, platform: PLATFORM_ALTSTREAM, atMs };
    }
    return null;
}

/**
 * Remove the clips made from deleted or cleared AltStream chat. Acts whatever
 * the mode is and whether or not the engine is on, as on Twitch.
 */
export function handleAltStreamRemoval(type, event, { channelName }) {
    const removal = altStreamRemovalFor(type, event);
    if (!removal) return;
    const clips = removeChatClips(channelName, removal);
    const removedSomething = clips.queued > 0 || clips.generating || clips.sent > 0;
    logger[removedSomething ? 'info' : 'debug']({
        logKey: 'CHAT_REMOVAL',
        channelName,
        type: `altstream.${type}`,
        queued: clips.queued,
        generating: clips.generating,
        sent: clips.sent,
    }, 'A moderator removed chat; removed the speech made from it');
}

// --- Shared formatting ---

/** Format a viewer's message with the channel's emotes, as chat is formatted. */
async function formatViewerText(message, ttsConfig, login, emoteMode) {
    const emotes = await getChannelEmotes(login);
    const fragments = buildAltStreamFragments(message, emotes, null);
    const channelEmoteMode = ttsConfig.emoteMode || 'describe';
    return formatTtsText(message, fragments, {
        emoteMode: emoteMode || channelEmoteMode,
        channelEmoteMode,
        readFullUrls: ttsConfig.readFullUrls || false,
        pronunciationRules: getPronunciationRules(ttsConfig),
        maxLength: messageLimitOf(ttsConfig),
        locale: resolveChannelLocale(ttsConfig),
        emoteProcessor: processAltStreamEmotes,
    });
}

/** The subject pronoun for " {subject} said: …", from AltStream's own pronouns ("she/her"). */
function pronounSubject(t, pronouns) {
    const subject = typeof pronouns === 'string' ? pronouns.split('/')[0].trim() : '';
    if (!subject) return { subject: t('announce.pronoun.subject'), g: 'other' };
    const lowered = subject.toLowerCase();
    const display = subject.charAt(0).toUpperCase() + subject.slice(1);
    return { subject: display, g: lowered === 'he' ? 'he' : lowered === 'she' ? 'she' : 'other' };
}

/**
 * The announcement with the viewer's message after it, or undefined when the
 * message is not to be read: none, a banned word, a viewer opted out of TTS in
 * every channel, or nothing left after formatting.
 */
async function withViewerMessage(ttsText, message, person, ttsConfig, { login, t }) {
    if (!message) return undefined;
    if (containsBannedWord(message, ttsConfig.bannedWords)) return undefined;
    if (person?.id && await isViewerGloballyOptedOut(viewerKey(PLATFORM_ALTSTREAM, person.id))) return undefined;
    const formatted = await formatViewerText(message, ttsConfig, login, null);
    if (!formatted) return undefined;
    const { subject, g } = pronounSubject(t, person?.pronouns);
    return ttsText + t('announce.saidMessage', { subject, g, message: formatted });
}

// --- Announcements ---

/** Whether the channel's event settings let this announcement type speak. */
export function announcementEnabled(type, ttsConfig) {
    if (!ttsConfig?.engineEnabled) return false;
    if (type === 'tip') {
        // A tip is paid, like a cheer, and has the cheer switch.
        return ttsConfig.speakCheerEvents !== undefined
            ? ttsConfig.speakCheerEvents === true
            : ttsConfig.speakEvents !== false;
    }
    return !!ttsConfig.speakEvents;
}

/** "$5.00" in the channel's language, or "5 XYZ" for a currency Intl does not know. */
function formatAmount(amount, currency, locale) {
    if (amount === null) return '';
    const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
    if (/^[A-Z]{3}$/.test(code)) {
        try {
            return new Intl.NumberFormat(locale, { style: 'currency', currency: code }).format(amount);
        } catch { /* an unknown code falls through */ }
    }
    return code ? `${amount} ${code}` : String(amount);
}

/** 1, 2 or 3 from a tier of 1-3 or 1000-3000, or null. */
function tierNumber(tier) {
    const n = numberFrom(tier, typeof tier === 'string' ? tier.replace(/^tier\s*/i, '') : null);
    if (n === null) return null;
    const value = n >= 1000 ? n / 1000 : n;
    return Number.isInteger(value) && value >= 1 && value <= 3 ? value : null;
}

/**
 * What one announcement says, or null when it says nothing.
 * @returns {Promise<{text: string, user: string, userId?: string, textWithViewerMessage?: string}|null>}
 */
async function buildAnnouncement(type, event, ttsConfig, { login, t, locale }) {
    switch (type) {
        case 'tip': {
            const person = personFrom(event, ['supporter', 'user', 'from', 'tipper', 'author']);
            const anonymous = event?.anonymous === true || event?.isAnonymous === true;
            const name = (!anonymous && (person?.name || text(event?.supporterName) || text(event?.name))) || t('announce.fallback.someone');
            if (!anonymous && person?.id && isIgnored(ttsConfig, PLATFORM_ALTSTREAM, person.id)) return null;
            const amount = numberFrom(event?.amount, event?.value, event?.amount?.value);
            const currency = text(event?.currency) || text(event?.amount?.currency);
            if (amount === null) reportShape(type, 'no amount', keysOf(event));
            const ttsText = amount === null
                ? t('announce.as.tip.noAmount', { user: name })
                : t('announce.as.tip', { user: name, amount: formatAmount(amount, currency, locale) });
            const message = messageText(event?.message);
            return {
                text: ttsText,
                user: name,
                ...(!anonymous && person?.id ? { userId: person.id } : {}),
                textWithViewerMessage: await withViewerMessage(ttsText, message, anonymous ? null : person, ttsConfig, { login, t }),
            };
        }
        case 'subscription': {
            const person = personFrom(event, ['subscriber', 'user', 'author', 'supporter']);
            if (!person) reportShape(type, 'no subscriber', keysOf(event));
            const name = person?.name || t('announce.fallback.someone');
            if (person?.id && isIgnored(ttsConfig, PLATFORM_ALTSTREAM, person.id)) return null;
            const tier = tierNumber(event?.tier);
            const ttsText = t('announce.sub.new', { user: name, tier: tier === null ? '' : t('announce.tierParen', { n: tier }) });
            const message = messageText(event?.message);
            return {
                text: ttsText,
                user: name,
                ...(person?.id ? { userId: person.id } : {}),
                textWithViewerMessage: await withViewerMessage(ttsText, message, person, ttsConfig, { login, t }),
            };
        }
        case 'shop': {
            const person = personFrom(event, ['buyer', 'customer', 'user', 'supporter', 'author']);
            const name = person?.name || t('announce.fallback.someone');
            if (person?.id && isIgnored(ttsConfig, PLATFORM_ALTSTREAM, person.id)) return null;
            const item = text(event?.itemName) || text(event?.productName)
                || text(event?.item?.name) || text(event?.item?.title)
                || text(event?.product?.name) || text(event?.product?.title)
                || (typeof event?.item === 'string' ? text(event.item) : '');
            if (!item) reportShape(type, 'no item name', keysOf(event));
            return {
                text: item ? t('announce.as.shop', { user: name, item }) : t('announce.as.shop.noItem', { user: name }),
                user: name,
                ...(person?.id ? { userId: person.id } : {}),
            };
        }
        case 'raid_received': {
            const raider = personFrom(event, ['raider', 'from', 'fromChannel', 'channel', 'user']);
            if (!raider) reportShape(type, 'no raider', keysOf(event));
            const name = raider?.name || t('announce.fallback.streamer');
            const viewers = numberFrom(event?.viewers, event?.viewerCount, event?.viewer_count, event?.raider?.viewers) ?? 0;
            return {
                text: t('announce.raid', { user: name, count: viewers }),
                user: name,
                ...(raider?.id ? { userId: raider.id } : {}),
            };
        }
        default:
            return null;
    }
}

/**
 * Announce a tip, subscription, shop purchase or raid.
 * @param {string} type One of ANNOUNCEMENT_TYPES.
 * @param {object} event
 * @param {{channelName: string, login: string}} channel
 */
export async function handleAltStreamAnnouncement(type, event, { channelName, login }) {
    const ttsConfig = await getTtsState(channelName);
    if (!announcementEnabled(type, ttsConfig)) {
        logger.debug({ channelName, type }, '[AltStream] Event announcements are off for this type');
        return;
    }
    const locale = resolveChannelLocale(ttsConfig);
    const t = withSpokenNames(getTranslator(locale), ttsConfig);
    const announcement = await buildAnnouncement(type, isObject(event) ? event : {}, ttsConfig, { login, t, locale });
    if (!announcement) {
        logger.debug({ channelName, type }, '[AltStream] Nothing to announce');
        return;
    }
    const { textWithViewerMessage, ...rest } = announcement;
    logger.info({ channelName, type, user: rest.user }, '[AltStream] Announcing event');
    await dispatchTtsEvent(channelName, {
        ...rest,
        type: 'event',
        platform: PLATFORM_ALTSTREAM,
        ...(textWithViewerMessage !== undefined && { textWithViewerMessage }),
    }, null);
}

// --- Redemptions ---

// Redemptions this instance settled (fulfilled or refunded) itself, so the
// update AltStream may send back is not read as the streamer's approval, and
// redemptions already announced. Each kept for 15 minutes.
const SETTLED_TTL_MS = 15 * 60 * 1000;
const settledRedemptions = new Map(); // "<channel>:<id>" -> at
const announcedRedemptions = new Map(); // "<channel>:<id>" -> at
// TTS reward redemptions waiting for the streamer's approval (skipQueue off).
const pendingRedemptions = new Map(); // "<channel>:<id>" -> { at, userInput, userId, userName }

function remember(map, key, value = Date.now()) {
    const now = Date.now();
    for (const [k, v] of map) {
        const at = typeof v === 'number' ? v : v.at;
        if (now - at > SETTLED_TTL_MS) map.delete(k);
    }
    map.set(key, value);
}

function has(map, key) {
    const v = map.get(key);
    if (v === undefined) return false;
    const at = typeof v === 'number' ? v : v.at;
    if (Date.now() - at > SETTLED_TTL_MS) {
        map.delete(key);
        return false;
    }
    return true;
}

/** A redemption event read tolerantly (the REST shape, or wrapped in `redemption`). */
export function readRedemption(event) {
    const r = isObject(event?.redemption) ? event.redemption : (isObject(event) ? event : {});
    const reward = isObject(r.reward) ? r.reward : {};
    // The live chat event names the viewer in `redemption.from` (confirmed 2026-12-03); the
    // REST list uses `user`. The event also carries the viewer as its top-level `author`.
    const user = readPerson(r.from) || readPerson(r.user) || readPerson(r.redeemer) || readPerson(event?.author) || null;
    return {
        id: idText(r.id),
        rewardId: idText(r.rewardId) || idText(reward.id),
        rewardName: text(r.rewardName) || text(reward.title) || text(reward.name),
        userInput: typeof r.userInput === 'string' ? r.userInput : (typeof r.input === 'string' ? r.input : ''),
        status: (text(r.status) || 'unfulfilled').toLowerCase(),
        user,
    };
}

/**
 * Why a TTS reward redemption must not be read, or null when it may be. The
 * Twitch rules (redemptionHandler.ttsRedemptionRefusal), with a length check:
 * AltStream's input limit is not known. The length is the last check and counts
 * code points, as the channel's own limit does (messageLength.js).
 */
const REFUSAL_OVER_PLATFORM_CAP = 'Message is too long';

export function altStreamRedemptionRefusal(ttsConfig, userId, userInput) {
    if (!ttsConfig.engineEnabled) return 'TTS is turned off';
    const entry = getIgnoreEntry(ttsConfig, PLATFORM_ALTSTREAM, userId);
    if (entry && !canSelfUnignore(entry)) return 'Viewer is muted in this channel';
    const message = (userInput || '').trim();
    if (!message) return 'Message is empty';
    const policy = ttsConfig.channelPoints?.contentPolicy || {};
    if (policy.blockLinks !== false && /\bhttps?:\/\//i.test(message)) return 'Message contains blocked link';
    if (containsBannedWord(message, policy.bannedWords)) return 'Message contains banned word';
    if (messageLength(message) > ALTSTREAM_MAX_MESSAGE_LENGTH) return REFUSAL_OVER_PLATFORM_CAP;
    return null;
}

async function speakTtsReward(channelName, login, ttsConfig, { userInput, userId, userName }) {
    const recordId = userId ? viewerKey(PLATFORM_ALTSTREAM, userId) : null;
    const emoteMode = recordId ? await getUserEmoteModePreference(recordId) : null;
    const text = await formatViewerText(userInput.trim(), ttsConfig, login, emoteMode);
    if (!text) {
        logger.debug({ channelName, user: userName }, '[AltStream] TTS reward message is empty after formatting - not read');
        return;
    }
    await dispatchTtsEvent(channelName, {
        text,
        user: userName,
        userId: userId || undefined,
        type: 'reward',
        platform: PLATFORM_ALTSTREAM,
    }, null);
}

async function handleTtsReward(r, ttsConfig, { channelName, channelKey, login }) {
    const enabled = ttsConfig.channelPoints ? ttsConfig.channelPoints.enabled === true : true;
    if (!enabled) {
        logger.debug({ channelName }, '[AltStream] TTS reward is switched off - ignoring');
        return;
    }
    const key = `${channelKey}:${r.id}`;
    const userId = r.user?.id || null;
    const userName = r.user?.name || r.user?.login || 'someone';
    const settle = action => {
        remember(settledRedemptions, key);
        return settleRedemption({ channelKey, login, redemptionId: r.id, action });
    };

    if (r.status === 'unfulfilled') {
        if (has(settledRedemptions, key)) return;
        // The channel's character limit refuses only here, where a refund is
        // possible. After the streamer fulfilled it, the message is cut instead.
        // A message over the fixed 500 is also over every channel limit, and
        // the viewer gets the reply for the channel limit.
        let refusal = altStreamRedemptionRefusal(ttsConfig, userId, r.userInput);
        if ((!refusal || refusal === REFUSAL_OVER_PLATFORM_CAP) && exceedsMessageLimit(ttsConfig, r.userInput)) {
            refusal = REFUSAL_TOO_LONG;
        }
        if (refusal) {
            logger.info({ channelName, user: userName, redemptionId: r.id, reason: refusal }, '[AltStream] Refusing TTS reward redemption - refunding');
            const refunded = await settle('refund');
            if (refunded && refusal === REFUSAL_TOO_LONG) {
                const t = getTranslator(resolveChannelLocale(ttsConfig));
                void enqueueMessage(`#${channelName}`, t('reward.tooLong', {
                    user: userName,
                    count: messageLength((r.userInput || '').trim()),
                    max: messageLimitOf(ttsConfig),
                }));
            }
            return;
        }
        if (ttsConfig.channelPoints?.skipQueue !== false) {
            // Fulfilled before it plays, as on Twitch, so it cannot be refunded
            // after it was heard. A failed fulfill does not stop the message.
            logger.info({ channelName, user: userName, redemptionId: r.id }, '[AltStream] TTS reward redemption approved automatically - playing');
            await settle('fulfill');
            await speakTtsReward(channelName, login, ttsConfig, { userInput: r.userInput, userId, userName });
            return;
        }
        logger.info({ channelName, user: userName, redemptionId: r.id }, '[AltStream] TTS reward redemption waits for the streamer');
        remember(pendingRedemptions, key, { at: Date.now(), userInput: r.userInput, userId, userName });
        return;
    }

    if (r.status === 'fulfilled') {
        // The bot's own fulfill coming back.
        if (has(settledRedemptions, key)) return;
        const pending = has(pendingRedemptions, key) ? pendingRedemptions.get(key) : null;
        pendingRedemptions.delete(key);
        const input = pending?.userInput ?? r.userInput;
        const approvedUserId = pending?.userId || userId;
        // Fulfilled now, so a refusal cannot be refunded; it only keeps it silent.
        const refusal = altStreamRedemptionRefusal(ttsConfig, approvedUserId, input);
        if (refusal) {
            logger.warn({ channelName, redemptionId: r.id, reason: refusal }, '[AltStream] Approved TTS reward redemption refused - not played');
            return;
        }
        remember(settledRedemptions, key);
        logger.info({ channelName, user: userName, redemptionId: r.id }, '[AltStream] TTS reward redemption approved by the streamer - playing');
        await speakTtsReward(channelName, login, ttsConfig, { userInput: input, userId: approvedUserId, userName: pending?.userName || userName });
        return;
    }

    // Refunded, canceled or rejected by the streamer.
    pendingRedemptions.delete(key);
}

async function announceRedemption(r, ttsConfig, { channelName, channelKey, login }) {
    const speakRedemptions = ttsConfig.speakRedemptionEvents !== undefined
        ? ttsConfig.speakRedemptionEvents
        : ttsConfig.speakEvents !== false;
    if (!ttsConfig.engineEnabled || !speakRedemptions) return;
    if (isRewardMuted(ttsConfig, r.rewardId)) {
        logger.debug({ channelName, rewardId: r.rewardId }, '[AltStream] Reward is muted - skipping redemption announcement');
        return;
    }
    const announceOnAdd = ttsConfig.announceUnfulfilledRedemptions !== false;
    if (r.status === 'unfulfilled' && !announceOnAdd) return;
    if (r.status !== 'unfulfilled' && r.status !== 'fulfilled') return;
    const key = `${channelKey}:${r.id}`;
    if (r.id && has(announcedRedemptions, key)) return;
    if (!r.rewardName) {
        reportShape('redemption', 'no reward name', null);
        return;
    }
    const userId = r.user?.id || null;
    if (userId && isIgnored(ttsConfig, PLATFORM_ALTSTREAM, userId)) return;

    const t = withSpokenNames(getTranslator(resolveChannelLocale(ttsConfig)), ttsConfig);
    const userName = r.user?.name || t('announce.fallback.someone');
    const ttsText = t('announce.redemption', { user: userName, reward: r.rewardName });
    let textWithViewerMessage;
    const input = r.userInput.trim();
    if (input && !containsBannedWord(input, ttsConfig.bannedWords)
        && !(userId && await isViewerGloballyOptedOut(viewerKey(PLATFORM_ALTSTREAM, userId)))) {
        const formatted = await formatViewerText(input, ttsConfig, login, null);
        if (formatted) textWithViewerMessage = t('announce.redemption.input', { text: ttsText, input: formatted });
    }
    if (r.id) remember(announcedRedemptions, key);
    logger.info({ channelName, user: userName, rewardId: r.rewardId }, '[AltStream] Announcing reward redemption');
    await dispatchTtsEvent(channelName, {
        text: ttsText,
        user: userName,
        userId: userId || undefined,
        type: 'event',
        platform: PLATFORM_ALTSTREAM,
        ...(textWithViewerMessage !== undefined && { textWithViewerMessage }),
    }, null);
}

/**
 * A reward redemption. The channel's TTS reward (altstreamTtsRewardId) is read
 * and settled; any other reward is announced under the redemption settings.
 * @param {object} event
 * @param {{channelName: string, channelKey: string, login: string}} channel
 */
export async function handleAltStreamRedemption(event, channel) {
    const r = readRedemption(event);
    if (!r.id || !r.rewardId) {
        reportShape('redemption', 'no id or reward id', keysOf(event));
        return;
    }
    const ttsConfig = await getTtsState(channel.channelName);
    const ttsRewardId = altStreamTtsRewardId(ttsConfig);
    if (ttsRewardId && r.rewardId === ttsRewardId) {
        await handleTtsReward(r, ttsConfig, channel);
        return;
    }
    await announceRedemption(r, ttsConfig, channel);
}

/** For tests. */
export function _resetAltStreamEvents() {
    reportedShapes.clear();
    settledRedemptions.clear();
    announcedRedemptions.clear();
    pendingRedemptions.clear();
}
