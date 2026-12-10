// src/components/altstream/chatHandler.js
// AltStream chat: a `message` or `reply` webhook, and a `highlight`.
//
// The same steps as the Twitch chat handler (twitch/handlers/chatHandler.js):
// the ignore list, the global opt-out and banned words suppress speech; commands
// run through commandProcessor, whose replies reach AltStream chat through the
// chat sender; the channel's mode decides the rest (src/lib/chatMode.js); speech
// goes to the queue with platform 'altstream', so the viewer's record is
// "as:<id>".
//
// Live shape of a message (a reply has the same, with type "reply" and a
// `reply` object):
//   { id, type, source: "local"|"bot"|"system", sentAt, sourceChannel,
//     author: { id, displayName, channelName, pronouns?, color,
//               roles: { broadcaster, moderator, channelSubscriber,
//                        altstreamSubscriber, follower, isBot }, badges },
//     message: { id, text, sticker?: { url, name } } }
// `author.id` is a UUID, or the lowercased bot name for a bot.

import logger from '../../lib/logger.js';
import { processMessage as processCommand, hasPermission } from '../commands/commandProcessor.js';
import { parseTtsCommandText, stripCommandPrefixFromFragments } from '../../lib/ttsCommandText.js';
import { getTtsState, getUserEmoteModePreference, isViewerGloballyOptedOut } from '../tts/ttsState.js';
import { dispatchTtsEvent } from '../../lib/ttsDispatch.js';
import { formatTtsText } from '../../lib/formatTtsText.js';
import { messageLimitOf } from '../../lib/messageLength.js';
import { getPronunciationRules, withSpokenNames } from '../../lib/textRewrite/pronunciation.js';
import { resolveChannelLocale, getTranslator } from '../../i18n/index.js';
import { isIgnored } from '../../lib/ignoreList.js';
import { containsBannedWord } from '../../lib/bannedWords.js';
import { isTtsSubCommand } from '../commands/tts/subcommandNames.js';
import { offerSpotlightCandidate } from '../../lib/spotlight/spotlightBuffer.js';
import { currentTiming } from '../../lib/ttsTiming.js';
import { decideChatSpeech } from '../../lib/chatMode.js';
import { PLATFORM_ALTSTREAM, viewerKey } from '../../lib/platform.js';
import { getBotCredential, getChannelEmotes, idText } from './altstreamClient.js';
import { buildAltStreamFragments, processAltStreamEmotes, cardPartsFromAltStream } from './emotes.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => (typeof value === 'string' ? value : '');

/**
 * The author of an AltStream chat event, read tolerantly.
 * @param {object} event
 * @returns {{id: string, login: string, displayName: string, roles: object, color: string|null, pronouns: string|null, isBot: boolean}}
 */
export function readAuthor(event) {
    const author = isObject(event?.author) ? event.author : (isObject(event?.user) ? event.user : {});
    const roles = isObject(author.roles) ? author.roles : {};
    const login = (text(author.channelName) || text(author.username) || text(author.login)).trim().toLowerCase();
    const displayName = text(author.displayName).trim() || login;
    return {
        id: idText(author.id),
        login,
        displayName,
        roles,
        color: text(author.color) || null,
        pronouns: text(author.pronouns) || null,
        isBot: roles.isBot === true,
    };
}

/**
 * Role tags in the shape that permissions.js and commandProcessor read (the
 * shape twitch/eventSubToTags.js builds). AltStream has no VIP. A channel
 * subscriber is a subscriber; an AltStream-wide subscriber is not.
 * `user-id` is the viewer's record key ("as:<id>"), so that a command reading
 * viewer preferences reads the AltStream viewer's own document.
 * @param {ReturnType<typeof readAuthor>} author
 * @param {string|null} messageId
 */
export function altStreamRoleTags(author, messageId) {
    const { roles } = author;
    const badges = {};
    if (roles.broadcaster === true) badges.broadcaster = '1';
    if (roles.moderator === true) badges.moderator = '1';
    if (roles.channelSubscriber === true) badges.subscriber = '1';
    return {
        username: author.login,
        'display-name': author.displayName,
        'user-id': author.id ? viewerKey(PLATFORM_ALTSTREAM, author.id) : null,
        id: messageId,
        'message-id': messageId,
        color: author.color,
        badges,
        'badge-info': {},
        mod: roles.moderator === true || roles.broadcaster === true,
        subscriber: roles.channelSubscriber === true,
        vip: false,
        bits: null,
        'message-type': 'chat',
        platform: PLATFORM_ALTSTREAM,
    };
}

/** The text and sticker of a chat event. */
function readMessage(event) {
    const message = event?.message;
    if (typeof message === 'string') return { body: message, sticker: null, id: idText(event?.id) };
    const m = isObject(message) ? message : {};
    const sticker = isObject(m.sticker) ? m.sticker : null;
    return {
        body: text(m.text) || text(event?.text),
        sticker,
        id: idText(m.id) || idText(event?.id),
    };
}

/** True when the author is this channel's own bot. */
async function isOwnBot(author, channelKey) {
    if (!author.isBot) return false;
    const credential = await getBotCredential(channelKey);
    const botName = credential?.botName;
    if (!botName) return false;
    return author.id.toLowerCase() === botName || author.login === botName;
}

/**
 * Handle one AltStream chat event.
 * @param {object} event The raw event (`event` of the webhook body).
 * @param {{channelName: string, channelKey: string, login: string}} channel
 *   channelName "as:<login>", channelKey "as:<id>", login bare.
 * @param {object} [options]
 * @param {boolean} [options.isHighlight=false] A `highlight` event: it is spoken
 *   only as a highlight (highlighted_only mode), and runs no command. The plain
 *   message covers every other mode.
 */
export async function handleAltStreamChat(event, { channelName, channelKey, login }, { isHighlight = false } = {}) {
    const chatAtMs = currentTiming()?.receivedMs ?? Date.now();
    const author = readAuthor(event);
    const { body, sticker, id: messageId } = readMessage(event);

    if (event?.source === 'system') {
        logger.debug({ channelName }, '[AltStream] Skipping a system message');
        return;
    }
    if (!author.id) {
        // Without an id there is no record to check the ignore list or the
        // opt-out against, so nothing of it is read.
        logger.debug({ channelName }, '[AltStream] Chat message without an author id - skipping');
        return;
    }

    const ttsConfig = await getTtsState(channelName);

    // The bot's own messages never, other bots only when the channel asks.
    if (author.isBot) {
        if (await isOwnBot(author, channelKey)) {
            logger.debug({ channelName, user: author.login }, '[AltStream] Skipping the bot\'s own message');
            return;
        }
        if (ttsConfig.readBotMessages !== true) {
            logger.debug({ channelName, user: author.login }, '[AltStream] Skipping a bot message (readBotMessages is off)');
            return;
        }
    }

    let cleanMessage = body.trim();
    // A reply's text can start with the @mention of the message it answers, as
    // on Twitch. It is not read, and it must not hide a "!tts" command.
    if (isObject(event?.reply)) {
        cleanMessage = cleanMessage.replace(/^@\S+\s+/, '');
    }
    if (!cleanMessage && !sticker) return;

    const locale = resolveChannelLocale(ttsConfig);
    const recordId = viewerKey(PLATFORM_ALTSTREAM, author.id);
    const tags = altStreamRoleTags(author, messageId || null);

    const isTtsIgnored = isIgnored(ttsConfig, PLATFORM_ALTSTREAM, author.id) || await isViewerGloballyOptedOut(recordId);
    const hasBannedWord = containsBannedWord(cleanMessage, ttsConfig.bannedWords);
    const speechSuppressed = !ttsConfig.engineEnabled || isTtsIgnored || hasBannedWord;

    const ttsCommand = isHighlight ? null : parseTtsCommandText(cleanMessage);
    const isSayCommand = !!ttsCommand && ttsCommand.args.length > 0 && !isTtsSubCommand(ttsCommand.args[0]);
    if (isSayCommand && (isTtsIgnored || hasBannedWord)) {
        logger.debug({ channelName, user: author.login, ignored: isTtsIgnored, bannedWord: hasBannedWord }, '[AltStream] Skipping !tts say');
        return;
    }

    const userEmoteMode = await getUserEmoteModePreference(recordId);
    const channelEmoteMode = ttsConfig.emoteMode || 'describe';
    const emoteMode = userEmoteMode || channelEmoteMode;

    // Emote names are matched only for a message that may be read or run as
    // "!tts": a suppressed message is never formatted.
    const emotes = speechSuppressed && !ttsCommand ? [] : await getChannelEmotes(login);
    const fragments = buildAltStreamFragments(cleanMessage, emotes, sticker);
    const commandFragments = ttsCommand && fragments ? stripCommandPrefixFromFragments(fragments, '!tts') : fragments;

    // --- COMMAND PROCESSING ---
    let processedCommandName = null;
    if (!isHighlight && cleanMessage) {
        processedCommandName = await processCommand(channelName, tags, cleanMessage, {
            fragments: commandFragments,
            emoteMode,
            channelEmoteMode,
            readFullUrls: ttsConfig.readFullUrls,
            chatAtMs,
            emoteProcessor: processAltStreamEmotes,
            platform: PLATFORM_ALTSTREAM,
        });
    }

    if (speechSuppressed) {
        logger.debug({ channelName, user: author.login, engineEnabled: ttsConfig.engineEnabled, ignored: isTtsIgnored, bannedWord: hasBannedWord }, '[AltStream] Speech suppressed; command processed only');
        return;
    }

    const displayName = author.displayName || author.login;

    const speak = async (type) => {
        const processedMessage = await formatTtsText(cleanMessage, fragments, {
            emoteMode,
            channelEmoteMode,
            readFullUrls: ttsConfig.readFullUrls,
            pronunciationRules: getPronunciationRules(ttsConfig),
            maxLength: messageLimitOf(ttsConfig),
            locale,
            emoteProcessor: processAltStreamEmotes,
        });
        if (!processedMessage) return false;
        const isSpotlight = type === 'spotlight';
        const eventData = {
            text: isSpotlight
                ? withSpokenNames(getTranslator(locale), ttsConfig)('announce.spotlight', { user: displayName, message: processedMessage })
                : processedMessage,
            user: author.login,
            userId: author.id,
            type,
            messageId: messageId || null,
            chatAtMs,
            platform: PLATFORM_ALTSTREAM,
        };
        if (isSpotlight) {
            const parts = cardPartsFromAltStream(fragments);
            eventData.display = { kind: 'spotlight', user: displayName, text: cleanMessage, ...(parts ? { parts } : {}) };
        }
        // No shared chat on AltStream.
        await dispatchTtsEvent(channelName, eventData, null);
        logger.debug({ channel: channelName, user: author.login, type, textPreview: processedMessage.substring(0, 30) }, '[AltStream] Published chat message for TTS');
        return true;
    };

    const decision = decideChatSpeech({
        platform: PLATFORM_ALTSTREAM,
        channel: channelName,
        user: { id: recordId, login: author.login, displayName, roles: tags },
        text: cleanMessage,
        messageId: messageId || null,
        bits: 0,
        isHighlight,
        rewardId: null,
        commandName: processedCommandName,
        inlineSay: false,
    }, ttsConfig, {
        checkPermission: requiredPermission => hasPermission(requiredPermission, tags, channelName),
    });

    if (isHighlight) {
        // In any other mode the plain message event reads it.
        if (decision.action === 'speak' && decision.type === 'highlight') await speak('highlight');
        return;
    }

    if (decision.action === 'speak') {
        await speak(decision.type);
    } else if (decision.action === 'spotlight') {
        offerSpotlightCandidate({
            broadcasterId: channelKey,
            channelName,
            id: messageId || null,
            user: displayName,
            // "as:<id>": the form the pick log keeps (spotlightLog.js).
            userId: recordId,
            text: cleanMessage,
            platform: PLATFORM_ALTSTREAM,
            speak: () => speak('spotlight'),
        });
    }
}
