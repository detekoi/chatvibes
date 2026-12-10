// src/components/twitch/handlers/notificationHandler.js
// Handles Twitch event notifications (subscriptions, raids, follows, cheers, watch streaks)

import logger from '../../../lib/logger.js';
import { dispatchTtsEvent } from '../../../lib/ttsDispatch.js';
import { getSharedSessionInfo } from '../eventUtils.js';
import { formatTtsText } from '../../../lib/formatTtsText.js';
import { messageLimitOf } from '../../../lib/messageLength.js';
import { emoteOffsetsToFragments } from '../../../lib/emoteOffsetsToFragments.js';
import { getPronunciationRules, withSpokenNames } from '../../../lib/textRewrite/pronunciation.js';
import { pronounService } from '../../../lib/pronounService.js';
import { isTwitchUserIgnored } from '../../../lib/ignoreList.js';
import { isViewerGloballyOptedOut } from '../../tts/ttsState.js';
import { containsBannedWord } from '../../../lib/bannedWords.js';
import { getTranslator, resolveChannelLocale } from '../../../i18n/index.js';

/** Synthetic subscription type used to route watch streak events from channel.chat.notification */
export const WATCH_STREAK_TYPE = 'channel.chat.notification.watch_streak';

/**
 * Synthetic subscription types for gift subs, routed from channel.chat.notification.
 *
 * Gift subs are announced from channel.chat.notification rather than the dedicated
 * channel.subscription.gift subscription because that payload names only the gifter —
 * it has no recipient fields at all, so a single gift could only ever be announced as
 * "X gifted 1 sub!". The sub_gift notice carries recipient_user_name, and it needs only
 * the bot's own chat scopes, so it also works on channels that never granted
 * channel:read:subscriptions.
 */
export const SUB_GIFT_TYPE = 'channel.chat.notification.sub_gift';
export const COMMUNITY_SUB_GIFT_TYPE = 'channel.chat.notification.community_sub_gift';

/**
 * How long to wait on the pronoun API before falling back to "They".
 *
 * A backstop, not a latency budget. pronounService caps its own fetch at 3s and never
 * rejects, so this only matters if that guarantee ever breaks; it must therefore sit
 * above that 3s cap or it stops being a backstop. It was 500ms and that
 * lost the race on every cold cache — a miss on api.pronouns.alejo.io costs ~700-760ms, so
 * viewers with pronouns registered were still announced as "They". Nothing is gained by
 * cutting it fine: the announcement then spends seconds in TTS generation regardless.
 */
const PRONOUN_LOOKUP_TIMEOUT_MS = 3200;

/**
 * Subject pronoun for the "<Subject> said:" prefix on a viewer message attached to an
 * event. Falls back to the catalog's own subject pronoun when there is no login, the
 * API has no entry, or the lookup exceeds PRONOUN_LOOKUP_TIMEOUT_MS. Callers pass null
 * rather than a display-name or localized "someone" fallback so no placeholder is ever
 * sent to the API.
 *
 * Returns both the literal pronoun and a coarse gender key. English uses the literal, so
 * neopronouns survive; languages whose verb agrees with the subject use the key in a
 * `{g, select, ...}` instead, because substituting a pronoun into a fixed sentence only
 * works when the rest of the sentence does not inflect.
 *
 * Callers should start this before awaiting formatTtsText so the fetch overlaps with
 * formatting work rather than adding to it, then await it only once the formatted
 * message is known to be non-empty. Never rejects, so the promise is safe to drop on
 * the path where the message formats away.
 */
async function resolvePronounSubject(t, login) {
    const fallback = { subject: t('announce.pronoun.subject'), g: 'other' };
    if (!login) return fallback;

    const pronouns = await new Promise(resolve => {
        let done = false;
        const timer = setTimeout(() => {
            done = true;
            resolve(null);
        }, PRONOUN_LOOKUP_TIMEOUT_MS);
        pronounService.getUserPronouns(login).then(res => {
            if (!done) { done = true; clearTimeout(timer); resolve(res); }
        }).catch(() => {
            if (!done) { done = true; clearTimeout(timer); resolve(null); }
        });
    });

    const subject = pronouns?.Subject;
    if (!subject) return fallback;
    const lowered = subject.toLowerCase();
    return { subject, g: lowered === 'he' ? 'he' : lowered === 'she' ? 'she' : 'other' };
}

/**
 * 1, 2 or 3 from a sub_tier of "1000"/"2000"/"3000", or null for anything else —
 * including the "Prime" some payloads carry, which divided to NaN and was
 * announced out loud as "Tier NaN".
 */
function subTierNumber(subTier) {
    const tier = Number(subTier) / 1000;
    return Number.isInteger(tier) && tier >= 1 && tier <= 3 ? tier : null;
}

/**
 * The " Tier 1" fragment, or "" when there is no usable tier.
 *
 * It carries its own leading space and is interpolated whole, so a catalog
 * message treats it as opaque the way it treats a username or a reward title.
 */
function formatSubTier(t, subTier) {
    const tier = subTierNumber(subTier);
    return tier === null ? '' : t('announce.tier', { n: tier });
}

/**
 * The parenthesised " (Tier 1)" form used on subscribe and resub.
 *
 * Guarded the same way as formatSubTier, which it was not before: a tier the
 * subscription payload reports as anything other than 1000/2000/3000 divided to
 * NaN and was announced out loud as "just subscribed (Tier NaN)".
 */
function formatSubTierParen(t, subTier) {
    const tier = subTierNumber(subTier);
    return tier === null ? '' : t('announce.tierParen', { n: tier });
}

/**
 * Whether the gifter on a gift notice is on the channel's ignore list. An anonymous gifter
 * has no account ID to match, so it is never ignored — the same rule the cheer handler applies.
 */
function isIgnoredGifter(event, ttsConfig, isAnonymous) {
    if (isAnonymous) return false;
    return isTwitchUserIgnored(ttsConfig, event.chatter_user_id);
}

/**
 * Handle event notifications (subs, raids, follows, cheers)
 * Generates appropriate TTS text and publishes to Pub/Sub
 */
export async function handleNotification(subscriptionType, event, channelName, ttsConfig = {}) {
    // Channel-level, not per-viewer: an announcement is heard by everyone watching.
    const locale = resolveChannelLocale(ttsConfig);
    const t = withSpokenNames(getTranslator(locale), ttsConfig);
    let ttsText = null;
    let username = 'event_tts'; // Default for events without specific user
    let userId = undefined; // Twitch User ID for voice preference resolution
    // `ttsText` never carries the viewer's own words. Where the viewer attached a
    // message, the full utterance goes here, and ttsQueue speaks it only for a
    // viewer who did not opt out of TTS in every channel. A handler that forgets
    // this field loses the message for everyone, which a test sees at once; the
    // other way round, forgetting would read an opted-out viewer aloud.
    let textWithViewerMessage = undefined;

    switch (subscriptionType) {
        case 'channel.subscribe': {
            // New subscription
            // Skip if this is a gift subscription - the sub_gift chat notification will handle it
            if (event.is_gift) {
                logger.debug({ channelName, user: event.user_name }, 'Skipping gift subscription - will be announced by its sub_gift chat notification');
                return;
            }

            const subUser = event.user_name || event.user_login || t('announce.fallback.someone');
            if (isTwitchUserIgnored(ttsConfig, event.user_id)) {
                logger.debug({ channelName, user: subUser, userId: event.user_id }, 'Subscription from ignored user — skipping TTS');
                return;
            }

            const tier = formatSubTierParen(t, event.tier);
            ttsText = t('announce.sub.new', { user: subUser, tier });
            username = subUser;
            userId = event.user_id;
            logger.info({ channelName, user: subUser, tier: event.tier }, 'New subscription event');
            break;
        }

        case 'channel.subscription.message': {
            // Resubscription with message
            const resubUser = event.user_name || event.user_login || t('announce.fallback.someone');
            const resubLogin = event.user_login ? event.user_login.toLowerCase() : null; // pronoun lookup keys on the login
            if (isTwitchUserIgnored(ttsConfig, event.user_id)) {
                logger.debug({ channelName, user: resubUser, userId: event.user_id }, 'Resub from ignored user — skipping TTS');
                return;
            }

            const months = event.cumulative_months || event.duration_months || 0;
            const tier = formatSubTierParen(t, event.tier);

            // Sub streak (consecutive months). Twitch sends null when the viewer opts
            // not to share it, and a 1-month "streak" isn't worth announcing.
            const streakMonths = Number(event.streak_months);
            const streak = Number.isFinite(streakMonths) && streakMonths >= 2
                ? t('announce.sub.streak', { months: streakMonths })
                : '';

            ttsText = t('announce.sub.resub', { user: resubUser, months, streak, tier });

            // Append the viewer's resub message if present, after moderation + formatting
            const rawResubMessage = event.message?.text?.trim();
            // An opted-out viewer's message is not formatted at all: formatting can
            // send it to the emote describer and their login to the pronoun lookup.
            if (rawResubMessage && !(await isViewerGloballyOptedOut(event.user_id))) {
                const hasBannedWord = containsBannedWord(rawResubMessage, ttsConfig.bannedWords);
                if (hasBannedWord) {
                    logger.debug({ channelName, user: resubLogin }, 'Resub message contains banned word — announcing resub only');
                } else {
                    const emoteMode = ttsConfig.emoteMode || 'describe';
                    // This payload has no `fragments`; its emotes come as { begin, end, id }
                    // offsets. Without the conversion the emote step saw null and every mode
                    // read the emote token as a word.
                    const fragments = event.message?.fragments
                        || emoteOffsetsToFragments(event.message?.text, event.message?.emotes);
                    // Started together so the pronoun fetch overlaps formatting, but awaited
                    // separately: a message that formats to empty is never spoken, so it must
                    // not wait on a lookup whose result it would discard.
                    const pronounSubject = resolvePronounSubject(t, resubLogin);
                    const formattedMessage = await formatTtsText(rawResubMessage, fragments, {
                        emoteMode,
                        channelEmoteMode: emoteMode,
                        readFullUrls: ttsConfig.readFullUrls || false,
                        pronunciationRules: getPronunciationRules(ttsConfig),
                        maxLength: messageLimitOf(ttsConfig),
                        locale,
                    });
                    if (formattedMessage) {
                        const { subject, g } = await pronounSubject;
                        textWithViewerMessage = ttsText + t('announce.saidMessage', { subject, g, message: formattedMessage });
                    } else {
                        logger.info({ channelName, user: resubLogin, emoteMode, viewerMessage: rawResubMessage },
                            'Resub message formatted to empty (likely all emotes under emoteMode=skip) — announcing resub only');
                    }
                }
            }

            username = resubUser;
            userId = event.user_id;
            logger.info({ channelName, user: resubUser, months, streakMonths: event.streak_months ?? null, tier: event.tier, viewerMessage: rawResubMessage || null }, 'Resubscription event');
            break;
        }

        case 'channel.subscription.gift': {
            // Superseded by the sub_gift / community_sub_gift notices, which name the recipient.
            // No new subscriptions of this type are created, but ones made before that changed
            // are never deleted per-type, so their events keep arriving and must be dropped here
            // to avoid announcing every gift twice.
            logger.debug({ channelName, gifter: event.user_name, total: event.total },
                'Ignoring channel.subscription.gift - announced from channel.chat.notification instead');
            return;
        }

        case SUB_GIFT_TYPE: {
            // A single gift sub, which is the only case where a recipient can be named.
            // Gifts that are part of a mass gift carry community_gift_id and are dropped
            // by the caller — the community_sub_gift notice announces those as a batch.
            const recipient = event.sub_gift?.recipient_user_name || event.sub_gift?.recipient_user_login;
            if (!recipient) {
                logger.warn({ channelName, gifter: event.chatter_user_name }, 'sub_gift notice without a recipient - skipping TTS');
                return;
            }

            const isAnonymous = event.chatter_is_anonymous === true || !event.chatter_user_name;
            if (isIgnoredGifter(event, ttsConfig, isAnonymous)) {
                logger.debug({ channelName, user: event.chatter_user_login }, 'Gift sub from ignored user — skipping TTS');
                return;
            }

            const gifterUser = isAnonymous ? t('announce.fallback.anonGifter') : event.chatter_user_name;
            const tier = formatSubTier(t, event.sub_gift?.sub_tier);

            ttsText = t('announce.sub.gift.single', { user: gifterUser, tier, recipient });
            if (isAnonymous) {
                username = 'anonymous_gifter';
            } else {
                username = gifterUser;
                userId = event.chatter_user_id;
            }
            logger.info({ channelName, gifter: gifterUser, recipient, tier: event.sub_gift?.sub_tier, isAnonymous }, 'Gift subscription event');
            break;
        }

        case COMMUNITY_SUB_GIFT_TYPE: {
            // A mass gift. Recipients arrive as separate sub_gift notices, so they are not
            // named here — reading out a 50-name list is worse than reading the count.
            const total = event.community_sub_gift?.total || 1;
            const tier = formatSubTier(t, event.community_sub_gift?.sub_tier);
            const isAnonymous = event.chatter_is_anonymous === true || !event.chatter_user_name;
            if (isIgnoredGifter(event, ttsConfig, isAnonymous)) {
                logger.debug({ channelName, user: event.chatter_user_login }, 'Mass gift from ignored user — skipping TTS');
                return;
            }

            const gifterUser = isAnonymous ? t('announce.fallback.anonGifter') : event.chatter_user_name;

            if (isAnonymous) {
                ttsText = t('announce.sub.gift.communityAnon', { count: total, tier });
                username = 'anonymous_gifter';
            } else {
                ttsText = t('announce.sub.gift.community', { user: gifterUser, count: total, tier });
                username = gifterUser;
                userId = event.chatter_user_id;
            }
            logger.info({ channelName, gifter: gifterUser, total, tier: event.community_sub_gift?.sub_tier, isAnonymous }, 'Community gift subscription event');
            break;
        }

        case 'channel.cheer': {
            // Bits cheer announcement only — event.message (plain string) is NOT appended here
            // because the cheer message text is already read via channel.chat.message in chatHandler.js
            const cheerUser = event.user_name || event.user_login || t('announce.fallback.someone');
            const bits = event.bits || 0;
            const isAnonymous = event.is_anonymous;

            if (!isAnonymous && isTwitchUserIgnored(ttsConfig, event.user_id)) {
                logger.debug({ channelName, user: cheerUser, userId: event.user_id }, 'Cheer from ignored user — skipping TTS');
                return;
            }

            if (isAnonymous) {
                ttsText = t('announce.cheer.anon', { count: bits });
                username = 'anonymous_cheerer';
            } else {
                ttsText = t('announce.cheer', { user: cheerUser, count: bits });
                username = cheerUser;
                userId = event.user_id;
            }
            logger.info({ channelName, user: cheerUser, bits, isAnonymous }, 'Cheer event');
            break;
        }

        case 'channel.raid': {
            // Incoming raid
            const raiderUser = event.from_broadcaster_user_name || event.from_broadcaster_user_login || t('announce.fallback.streamer');
            const viewers = event.viewers || 0;
            ttsText = t('announce.raid', { user: raiderUser, count: viewers });
            username = raiderUser;
            userId = event.from_broadcaster_user_id;
            logger.info({ channelName, raider: raiderUser, viewers }, 'Raid event');
            break;
        }

        case 'channel.follow': {
            // New follower (v2)
            const anonymize = ttsConfig.anonymizeFollowers !== false;
            const followerUser = event.user_name || event.user_login || t('announce.fallback.someone');
            if (anonymize) {
                ttsText = t('announce.follow.anon');
                username = 'anonymous_follower';
            } else {
                ttsText = t('announce.follow', { user: followerUser });
                username = followerUser;
                userId = event.user_id;
            }
            logger.info({ channelName, user: followerUser, anonymized: anonymize }, 'Follow event');
            break;
        }

        case WATCH_STREAK_TYPE: {
            // Watch streak milestone (from channel.chat.notification with notice_type: watch_streak)
            const streakUser = event.chatter_user_name || event.chatter_user_login || t('announce.fallback.someone');
            const streakLogin = event.chatter_user_login ? event.chatter_user_login.toLowerCase() : null; // pronoun lookup keys on the login
            const streakCount = event.watch_streak?.streak_count;
            if (!streakCount || streakCount <= 0) {
                logger.warn({ channelName, user: streakUser, streakCount }, 'Watch streak event with invalid streak_count — skipping TTS');
                return;
            }

            // Check if the user is on the ignore list
            if (isTwitchUserIgnored(ttsConfig, event.chatter_user_id)) {
                logger.debug({ channelName, user: streakUser, userId: event.chatter_user_id }, 'Watch streak from ignored user — skipping TTS');
                return;
            }

            ttsText = t('announce.watchStreak', { user: streakUser, count: streakCount });

            // Append the viewer's attached chat message if present, after moderation + formatting
            const rawStreakMessage = event.message?.text?.trim();
            // Not formatted for an opted-out viewer; see the resub case.
            if (rawStreakMessage && !(await isViewerGloballyOptedOut(event.chatter_user_id))) {
                // Check banned words against the attached message
                const hasBannedWord = containsBannedWord(rawStreakMessage, ttsConfig.bannedWords);
                if (hasBannedWord) {
                    logger.debug({ channelName, user: streakLogin }, 'Watch streak message contains banned word — announcing streak only');
                } else {
                    // Run through the same formatting pipeline as chat messages
                    // (URL shortening, emote mode, emoji processing)
                    const emoteMode = ttsConfig.emoteMode || 'describe';
                    const fragments = event.message?.fragments || null;
                    // Started together so the pronoun fetch overlaps formatting, but awaited
                    // separately: a message that formats to empty is never spoken, so it must
                    // not wait on a lookup whose result it would discard.
                    const pronounSubject = resolvePronounSubject(t, streakLogin);
                    const formattedMessage = await formatTtsText(rawStreakMessage, fragments, {
                        emoteMode,
                        channelEmoteMode: emoteMode,
                        readFullUrls: ttsConfig.readFullUrls || false,
                        pronunciationRules: getPronunciationRules(ttsConfig),
                        maxLength: messageLimitOf(ttsConfig),
                        locale,
                    });
                    if (formattedMessage) {
                        const { subject, g } = await pronounSubject;
                        textWithViewerMessage = ttsText + t('announce.saidMessage', { subject, g, message: formattedMessage });
                    } else {
                        logger.info({ channelName, user: streakLogin, emoteMode, viewerMessage: rawStreakMessage },
                            'Watch streak message formatted to empty (likely all emotes under emoteMode=skip) — announcing streak only');
                    }
                }
            }

            username = streakUser;
            userId = event.chatter_user_id;
            logger.info({ channelName, user: streakUser, streakCount, viewerMessage: rawStreakMessage || null }, 'Watch streak event');
            break;
        }

        default:
            logger.warn({ type: subscriptionType, channelName }, 'Unhandled EventSub notification type');
            return;
    }

    // Publish to Pub/Sub for distribution to all instances
    // This ensures shared chat sessions and multi-instance deployments work correctly
    if (ttsText) {
        logger.debug({ channelName, text: ttsText, user: username }, 'Publishing EventSub event to Pub/Sub for TTS');

        // Get shared session info for distribution to all participating channels
        const sharedSessionInfo = await getSharedSessionInfo(channelName);

        await dispatchTtsEvent(channelName, {
            text: ttsText,
            user: username,
            userId,
            type: 'event',
            ...(textWithViewerMessage !== undefined && { textWithViewerMessage }),
        }, sharedSessionInfo);
    }
}
