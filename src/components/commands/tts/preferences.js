// src/components/commands/tts/preferences.js
import { enqueueMessage } from '../../../lib/chatSender.js';
import { getTtsState } from '../../tts/ttsState.js';
import { PLATFORM_ALTSTREAM, platformOf } from '../../../lib/platform.js';

const WEB_UI_BASE_URL = process.env.WEB_UI_BASE_URL || 'https://tts.wildcat.chat';

export default {
    name: 'preferences',
    description: 'Get a link to customize your personal TTS settings for this channel',
    usage: '!tts preferences',
    aliases: ['prefs'],
    permission: 'everyone',
    execute: async (context) => {
        const { channel, replyToId } = context;
        const channelNameNoHash = channel.substring(1).toLowerCase();

        try {
            const ttsState = await getTtsState(channelNameNoHash);
            if (ttsState && ttsState.allowViewerPreferences === false) {
                enqueueMessage(channel, context.t('cmd.preferences.disabled'), { replyToId });
                return;
            }
        } catch (e) {
            // If fetching state fails, proceed without blocking, but log to console
            console.error('Failed to fetch TTS state for allowViewerPreferences check:', e);
        }

        // The settings page only works with a Twitch sign-in, so an AltStream viewer
        // gets the chat commands instead.
        if (platformOf(channelNameNoHash) === PLATFORM_ALTSTREAM) {
            enqueueMessage(channel, context.t('cmd.preferences.altstream'), { replyToId });
            return;
        }

        const settingsUrl = `${WEB_UI_BASE_URL}/viewer-settings.html?channel=${encodeURIComponent(channelNameNoHash)}`;
        enqueueMessage(channel, context.t('cmd.preferences.link', { url: settingsUrl }), { replyToId });
    },
};