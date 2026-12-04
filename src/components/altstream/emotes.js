// src/components/altstream/emotes.js
// AltStream emotes and stickers for the TTS text and the spotlight card.
//
// An AltStream chat message carries no emote positions: an emote is its name in
// the text. The channel's emote names come from altstreamClient.getChannelEmotes
// (cached), and every word of the text that is one of them becomes an emote
// fragment. A sticker comes on the message as { url, name } and is one more
// emote fragment at the end. Both are image URLs, as YouTube's custom emotes are,
// so the YouTube emote step (ytEmoteProcessor.js) reads, skips or describes them
// under the emote mode.

import { processYouTubeEmotes } from '../youtube/ytEmoteProcessor.js';
import { cardPartsFromYouTube } from '../tts/cardParts.js';
import { DEFAULT_LOCALE } from '../../i18n/index.js';
import { PLATFORM_ALTSTREAM } from '../../lib/platform.js';

/** The fragment type that ytEmoteProcessor and cardPartsFromYouTube read as an image emote. */
const EMOTE_FRAGMENT = 'yt_emote';

/**
 * The message as fragments, or null when it has no emote and no sticker (the
 * text is then read as it is).
 * @param {string} text
 * @param {Array<{name: string, url: string|null}>} emotes The channel's emotes.
 * @param {{url?: string, name?: string}|null} [sticker]
 * @returns {Array<{type: string, text: string, imageUrl?: string, label?: string}>|null}
 */
export function buildAltStreamFragments(text, emotes, sticker = null) {
    const byName = new Map();
    for (const emote of emotes || []) {
        if (emote?.name && !byName.has(emote.name)) byName.set(emote.name, emote);
    }

    const fragments = [];
    let pending = '';
    let hasEmote = false;
    for (const token of String(text || '').split(/(\s+)/)) {
        const emote = token && byName.get(token);
        if (emote) {
            if (pending) fragments.push({ type: 'text', text: pending });
            pending = '';
            fragments.push({ type: EMOTE_FRAGMENT, text: emote.name, label: emote.name, ...(emote.url ? { imageUrl: emote.url } : {}) });
            hasEmote = true;
        } else {
            pending += token;
        }
    }
    if (pending) fragments.push({ type: 'text', text: pending });

    const stickerName = typeof sticker?.name === 'string' ? sticker.name.trim() : '';
    const stickerUrl = typeof sticker?.url === 'string' ? sticker.url : '';
    if (stickerName || stickerUrl) {
        if (fragments.length) fragments.push({ type: 'text', text: ' ' });
        fragments.push({ type: EMOTE_FRAGMENT, text: stickerName, label: stickerName, ...(stickerUrl ? { imageUrl: stickerUrl } : {}) });
        hasEmote = true;
    }

    return hasEmote ? fragments : null;
}

/**
 * The emote step of formatTtsText for AltStream: the same signature as the
 * Twitch and YouTube processors.
 */
export function processAltStreamEmotes(text, fragments, emoteMode, channelEmoteMode, locale = DEFAULT_LOCALE) {
    return processYouTubeEmotes(text, fragments, emoteMode, channelEmoteMode, locale, {
        platform: PLATFORM_ALTSTREAM,
        cacheKeyPrefix: 'as-',
    });
}

/**
 * The spotlight card parts of an AltStream message. An emote whose image is
 * not on an allowed host (cardParts.EMOTE_HOSTS) is shown as its name.
 * @param {Array<object>|null} fragments From buildAltStreamFragments.
 */
export function cardPartsFromAltStream(fragments) {
    return cardPartsFromYouTube(fragments);
}
