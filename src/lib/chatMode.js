// src/lib/chatMode.js
//
// What the channel's mode does with one chat message: speak it (and as what kind
// of clip), offer it to the spotlight buffer, or leave it. One function for every
// platform. The Twitch chat handler and the YouTube chat client each turn their
// message into the normalized ChatMessage below and act on the decision; a new
// platform does the same instead of copying the rules.
//
// Not decided here, because each caller has done it already:
//   - engineEnabled, the ignore list, the global opt-out and banned words. They
//     suppress speech before a message gets here (docs/chat-behavior.md).
//   - Running commands. A platform with command processing runs them first and
//     passes the name of the command it ran (commandName). YouTube has none: it
//     recognises "!tts <text>" itself and passes inlineSay.
//   - YouTube's paid events (Super Chat, Super Sticker, membership), which are
//     announcements rather than chat.
//
// The decision function makes no Firestore read and formats nothing, so a
// message the mode leaves silent costs nothing. A caller formats the text only
// for a 'speak' decision, and spotlight formats only a pick.

import logger from './logger.js';
import { mapPermissionLevel, hasPermissionLevel } from './permissions.js';
import { PLATFORM_TWITCH, PLATFORM_YOUTUBE } from './platform.js';

/**
 * @typedef {object} ChatUser
 * @property {string|null} id Immutable account ID ("as:<id>" on AltStream; the
 *   "UC…" channel ID on YouTube).
 * @property {string|null} login Login name, or null where the platform has none.
 * @property {string} displayName Name to say and show.
 * @property {object} roles Role tags in the shape src/lib/permissions.js reads
 *   ({ badges: { broadcaster, moderator, vip, subscriber }, mod, … }).
 */

/**
 * @typedef {object} ChatMessage A chat message in platform-neutral form.
 * @property {'twitch'|'youtube'|'altstream'} platform
 * @property {string} channel The channel name the config was read under (a
 *   document key for YouTube, which is bound to a Twitch channel by its ID).
 * @property {ChatUser} user
 * @property {string} text The message as it would be spoken: a reply's @mention,
 *   cheermotes and the "!tts" prefix of a paid message already removed.
 * @property {string|null} messageId Platform message ID.
 * @property {number} [bits] Cheer amount; 0 or absent for none.
 * @property {boolean} [isHighlight] Twitch "Highlight My Message".
 * @property {string|null} [rewardId] Channel points reward the message belongs to.
 * @property {string|null} [commandName] The command that command processing ran
 *   for this message ('tts' for any "!tts …"), or null.
 * @property {boolean} [inlineSay] "!tts <text>" that the caller recognised itself,
 *   on a platform without command processing (YouTube). The caller has already
 *   left out a subcommand and removed the prefix from `text`.
 */

/**
 * @typedef {{action: 'speak', type: 'chat'|'command'|'command_say'|'cheer_tts'|'highlight'}
 *   | {action: 'spotlight'}
 *   | {action: 'skip', reason: string}} ChatDecision
 */

// How a platform's plain chat is gated, where the platforms differ for historical
// reasons. YouTube's all mode never applied ttsPermissionLevel, and there a mode
// the bot does not know reads chat as all mode does; on Twitch it is silent
// (docs/chat-behavior.md). AltStream and any later platform get the Twitch rules.
const CHAT_POLICY = {
    [PLATFORM_TWITCH]: { permissionInAllMode: true, unknownModeReadsChat: false },
    [PLATFORM_YOUTUBE]: { permissionInAllMode: false, unknownModeReadsChat: true },
};
const DEFAULT_POLICY = CHAT_POLICY[PLATFORM_TWITCH];

const PAID_ONLY_MODES = new Set(['bits_points_only', 'highlighted_only']);
const KNOWN_MODES = new Set(['all', 'command', 'bits_points_only', 'highlighted_only', 'spotlight']);

const speak = (type) => ({ action: 'speak', type });
const SPOTLIGHT = Object.freeze({ action: 'spotlight' });

/**
 * Decide what the channel's mode does with a chat message.
 *
 * @param {ChatMessage} message
 * @param {object} ttsConfig The channel config (getTtsState).
 * @param {object} [opts]
 * @param {(requiredPermission: string) => boolean} [opts.checkPermission] Whether
 *   the author meets a permission level ('everyone', 'subscriber', 'vip',
 *   'moderator'). Defaults to hasPermissionLevel over message.user.roles. It is
 *   asked only where ttsPermissionLevel applies.
 * @returns {ChatDecision}
 */
export function decideChatSpeech(message, ttsConfig, { checkPermission } = {}) {
    const mode = ttsConfig.mode;
    const policy = CHAT_POLICY[message.platform] || DEFAULT_POLICY;
    const text = message.text || '';
    const bits = message.bits || 0;
    const check = checkPermission
        || ((required) => hasPermissionLevel(required, message.user?.roles || {}, message.channel));

    const skip = (reason) => {
        logger.debug({
            platform: message.platform, channel: message.channel, user: message.user?.login || message.user?.displayName,
            mode, reason,
        }, 'Chat not spoken by the channel mode');
        return { action: 'skip', reason };
    };
    // ttsPermissionLevel. Null when the author passes, else the reason to skip.
    const permissionBlock = () => {
        const required = mapPermissionLevel(ttsConfig.ttsPermissionLevel);
        if (required === null) return 'unrecognized ttsPermissionLevel';
        return check(required) ? null : 'insufficient permission';
    };

    // A message that starts with "!" is another bot's command, not speech, when
    // readCommandMessages is off. Cheers are exempt: paid for.
    const isCommandShaped = text.trimStart().startsWith('!');
    const skipCommandMessage = ttsConfig.readCommandMessages === false && isCommandShaped;
    // "Highlight My Message" is paid speech only in highlighted_only mode;
    // elsewhere it is chat.
    const readsHighlight = !!message.isHighlight && mode === 'highlighted_only';

    // A reward redemption is spoken by the redemption path, never as chat.
    if (message.rewardId) return skip('channel points redemption');

    // "!tts <text>" on a platform without command processing. The same gates as
    // the say handler: ttsPermissionLevel, and silence in the paid-only modes.
    if (message.inlineSay) {
        const blocked = permissionBlock();
        if (blocked) return skip(`!tts: ${blocked}`);
        if (PAID_ONLY_MODES.has(mode)) return skip('!tts in a paid-only mode');
        return speak('command_say');
    }

    // A command was run. Other bots' commands are read aloud only in all mode;
    // a !tts command enqueued its own speech, if any. Spotlight mode never sends
    // a command to the router.
    if (message.commandName) {
        if (message.commandName !== 'tts' && mode === 'all') {
            if (skipCommandMessage) return skip('command text, readCommandMessages is off');
            return speak('command');
        }
        return skip('command processed, command text not read');
    }

    // A cheer is paid for, so it is not subject to ttsPermissionLevel in any mode.
    // bits_points_only always reads cheer messages; the other modes read them
    // unless readCheerMessages is off.
    if (bits > 0) {
        const minimumBits = Math.max(1, Number(ttsConfig.bitsMinimumAmount) || 1);
        const readsCheer = mode === 'bits_points_only' || ttsConfig.readCheerMessages !== false;
        if (bits >= minimumBits && readsCheer) return speak('cheer_tts');
        // The highlight was paid for separately, so a cheer the cheer rules
        // would skip is still read, as a highlight.
        if (readsHighlight) return speak('highlight');
        return skip(bits < minimumBits ? 'cheer below bitsMinimumAmount' : 'cheer, readCheerMessages is off');
    }

    // A highlight is paid for with channel points, so like a cheer it is not
    // subject to ttsPermissionLevel. Nothing else in chat is speech in this mode.
    if (mode === 'highlighted_only') {
        return message.isHighlight ? speak('highlight') : skip('not highlighted');
    }

    // The message becomes a candidate, and the router decides later whether it
    // is read. Same gates as all mode, except that a message starting with "!"
    // is never a candidate, whatever readCommandMessages says. A highlighted
    // message is an ordinary candidate in this mode.
    if (mode === 'spotlight') {
        if (isCommandShaped) return skip('spotlight: starts with !');
        const blocked = permissionBlock();
        if (blocked) return skip(`spotlight: ${blocked}`);
        return SPOTLIGHT;
    }

    const readsAsAll = mode === 'all' || (policy.unknownModeReadsChat && !KNOWN_MODES.has(mode));
    if (readsAsAll) {
        if (skipCommandMessage) return skip('starts with !, readCommandMessages is off');
        if (policy.permissionInAllMode) {
            const blocked = permissionBlock();
            if (blocked) return skip(blocked);
        }
        return speak('chat');
    }

    // bits_points_only reads only cheers; command mode only "!tts <text>".
    return skip(mode === 'bits_points_only' ? 'plain chat in bits_points_only mode' : 'plain chat in command mode');
}
