// src/components/commands/tts/say.js
import { getTtsState, isViewerGloballyOptedOut } from '../../tts/ttsState.js';
import { enqueueMessage } from '../../../lib/chatSender.js';
import { dispatchTtsEvent } from '../../../lib/ttsDispatch.js';
import { formatTtsText } from '../../../lib/formatTtsText.js';
import { messageLimitOf } from '../../../lib/messageLength.js';
import { getPronunciationRules } from '../../../lib/textRewrite/pronunciation.js';
import { resolveChannelLocale } from '../../../i18n/index.js';
import { hasPermissionLevel, mapPermissionLevel } from '../../../lib/permissions.js';
import { isIgnored } from '../../../lib/ignoreList.js';
import { PLATFORM_TWITCH, platformOf } from '../../../lib/platform.js';
import { containsBannedWord } from '../../../lib/bannedWords.js';
import logger from '../../../lib/logger.js';

export default {
    name: 'say',
    description: 'Makes the bot say a message using TTS (for testing or specific announcements).',
    usage: '!tts <message>',
    permission: 'everyone', 
    execute: async (context) => {
        const { channel, user, args, replyToId } = context;
        const channelNameNoHash = channel.substring(1);
        // "#as:<login>" is an AltStream channel; the viewer is on that platform.
        const platform = platformOf(channelNameNoHash);

        if (args.length === 0) {
            enqueueMessage(channel, context.t('cmd.say.needMessage'), { replyToId });
            return;
        }

        const messageToSay = args.join(' ');

        const ttsConfig = await getTtsState(channelNameNoHash);
        const locale = resolveChannelLocale(ttsConfig);

        // The chat handler drops "!tts <text>" from an ignored or opted-out viewer,
        // or with a banned word, before any command runs. "!tts voice <not a
        // voice>" reaches this handler as a voice command and falls back to speech
        // here, past that guard, so the checks repeat here, before the text is
        // formatted. Silent, like the handler's own.
        if (isIgnored(ttsConfig, platform, user['user-id']) || await isViewerGloballyOptedOut(user['user-id'])) {
            logger.debug({ channel: channelNameNoHash, user: user.username }, 'Skipping !tts say - viewer is ignored or opted out of TTS');
            return;
        }
        if (containsBannedWord(messageToSay, ttsConfig.bannedWords)) {
            logger.debug({ channel: channelNameNoHash, user: user.username }, 'Skipping !tts say - message contains a banned word');
            return;
        }

        if (!ttsConfig.engineEnabled) {
            enqueueMessage(channel, context.t('cmd.say.disabled'), { replyToId });
            return;
        }

        // bits_points_only and highlighted_only exist so that speech is something
        // a viewer pays for. Cheers, highlights and reward redemptions reach the
        // queue by their own routes (a paid "!tts <text>" never gets here: the
        // chat handler reads it as a cheer or highlight), so the one job this
        // handler has in those modes is to stay silent.
        if (ttsConfig.mode === 'bits_points_only' || ttsConfig.mode === 'highlighted_only') {
            logger.debug({ channel: channelNameNoHash, user: user.username, mode: ttsConfig.mode }, 'Skipping !tts say - paid-only mode');
            return;
        }

        // Enforce ttsPermissionLevel so !tts respects subscriber/vip/mods gating
        const requiredPermission = mapPermissionLevel(ttsConfig.ttsPermissionLevel);
        if (requiredPermission === null) {
            // Unrecognized permission level — deny access, don't fail open
            logger.debug({ channel: channelNameNoHash, user: user.username, ttsPermissionLevel: ttsConfig.ttsPermissionLevel }, 'Skipping !tts say - unrecognized ttsPermissionLevel');
            return;
        }
        if (requiredPermission !== 'everyone' && !hasPermissionLevel(requiredPermission, user, channelNameNoHash)) {
            logger.debug({ channel: channelNameNoHash, user: user.username, requiredPermission }, 'Skipping !tts say - insufficient ttsPermissionLevel');
            return;
        }

        // Apply emote/emoji/URL processing using the shared utility.
        // context.eventData carries fragment data and resolved emote mode from chatHandler.
        // Falls back to 'read' mode (raw text passthrough) when eventData is absent.
        const eventData = context.eventData || {};
        const processedMessage = await formatTtsText(messageToSay, eventData.fragments, {
            emoteMode: eventData.emoteMode || 'read',
            channelEmoteMode: eventData.channelEmoteMode || 'read',
            readFullUrls: ttsConfig.readFullUrls,
            pronunciationRules: getPronunciationRules(ttsConfig),
            maxLength: messageLimitOf(ttsConfig),
            locale,
            // AltStream passes its own emote step; undefined keeps the Twitch one.
            emoteProcessor: eventData.emoteProcessor,
        });

        // Use the processed result if available (null/undefined means processing wasn't possible),
        // but skip publishing entirely if the result is an empty string (e.g. all-emote message in skip mode).
        const finalText = processedMessage != null ? processedMessage : messageToSay;
        if (!finalText) {
            logger.info(`WildcatTTS [${channelNameNoHash}]: Skipping empty TTS after emote processing for user ${user.username}`);
            return;
        }

        // Publish to Pub/Sub for deduplication across instances
        await dispatchTtsEvent(channelNameNoHash, {
            text: finalText,
            user: user.username,
            userId: user['user-id'],
            type: 'command_say',
            // The chat message, so that a moderator who deletes it removes the clip.
            ...(user.id ? { messageId: user.id, chatAtMs: eventData.chatAtMs } : {}),
            ...(platform !== PLATFORM_TWITCH ? { platform } : {}),
        });
        // No confirmation message to chat for !tts, the speech itself is the confirmation.
    },
};