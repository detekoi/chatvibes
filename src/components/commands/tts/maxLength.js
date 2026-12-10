// src/components/commands/tts/maxLength.js
// "!tts maxlength <number|off>": the channel's character limit for a viewer message.
//
// A TTS reward message over the limit is refused and the points are refunded.
// Every other message over the limit (chat, "!tts <text>", a cheer) is read cut
// short, because bits cannot be refunded. The rules are in src/lib/messageLength.js.
import { enqueueMessage } from '../../../lib/chatSender.js';
import logger from '../../../lib/logger.js';
import { getTtsState, setTtsStateFields, clearTtsStateField } from '../../tts/ttsState.js';
import { MESSAGE_LENGTH_MIN, MESSAGE_LENGTH_MAX } from '../../tts/ttsConstants.js';
import { messageLimitOf, isValidMessageLimit } from '../../../lib/messageLength.js';
import { stopRewardSkippingQueue } from '../../twitch/redemptionStatus.js';
import { getChannelIdFromName } from '../../../lib/allowList.js';
import { platformOf, PLATFORM_TWITCH } from '../../../lib/platform.js';

const CLEAR_WORDS = new Set(['off', 'reset', 'none', 'clear']);
const USAGE = '!tts maxlength <number|off>';

/**
 * A Twitch reward made before the bot settled redemptions still skips the
 * request queue, and such a redemption cannot be refunded. Switch it now, and
 * not on the first redemption that is too long.
 */
function makeRewardRefundable(channelName, ttsConfig) {
    if (platformOf(channelName) !== PLATFORM_TWITCH) return;
    const rewardId = ttsConfig.channelPoints?.rewardId || ttsConfig.channelPointRewardId;
    const broadcasterId = getChannelIdFromName(channelName);
    if (!rewardId || !broadcasterId) return;
    void stopRewardSkippingQueue({ broadcasterId, channelLogin: channelName, rewardId });
}

export default {
    name: 'maxLength',
    description: 'Sets the character limit for a TTS message. Use off to remove it.',
    usage: USAGE,
    permission: 'moderator',
    execute: async (context) => {
        const { channel, args, replyToId, t, user } = context;
        const channelName = channel.substring(1).toLowerCase();
        const reply = msg => enqueueMessage(channel, msg, { replyToId });

        if (args.length === 0) {
            const limit = messageLimitOf(await getTtsState(channelName));
            reply(limit
                ? t('cmd.maxLength.current', { max: limit, usage: USAGE })
                : t('cmd.maxLength.none', { usage: USAGE }));
            return;
        }

        const word = args[0].toLowerCase();
        if (args.length === 1 && CLEAR_WORDS.has(word)) {
            const cleared = await clearTtsStateField(channelName, 'maxMessageLength');
            reply(t(cleared ? 'cmd.maxLength.off' : 'cmd.maxLength.failed'));
            return;
        }

        const limit = /^\d+$/.test(word) ? Number(word) : NaN;
        if (args.length !== 1 || !isValidMessageLimit(limit)) {
            reply(t('cmd.maxLength.invalid', { min: MESSAGE_LENGTH_MIN, max: MESSAGE_LENGTH_MAX }));
            return;
        }

        if (await setTtsStateFields(channelName, { maxMessageLength: limit })) {
            logger.info({ channel: channelName, maxMessageLength: limit, user: user?.username }, 'Character limit set');
            makeRewardRefundable(channelName, await getTtsState(channelName));
            reply(t('cmd.maxLength.set', { max: limit }));
        } else {
            reply(t('cmd.maxLength.failed'));
        }
    },
};
