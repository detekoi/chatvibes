// src/lib/messageLength.js
// The channel's character limit for a viewer message (`maxMessageLength`).
//
// Two things use the limit, and they count different text:
//   - A TTS reward over the limit is refused and refunded. That check counts
//     what the viewer typed, so that the number matches the reward's input box.
//   - Every other message over the limit is read cut short. The cut is the last
//     step of formatTtsText and counts the text that is spoken.
// Bits cannot be refunded, so a cheer is cut, never dropped.
import { MESSAGE_LENGTH_MIN, MESSAGE_LENGTH_MAX } from '../components/tts/ttsConstants.js';

/** The log reason of a TTS reward refused for its length. Handlers compare against it. */
export const REFUSAL_TOO_LONG = 'Message is over the channel limit';

/** Whether a value can be stored as the limit. */
export function isValidMessageLimit(value) {
    return Number.isInteger(value) && value >= MESSAGE_LENGTH_MIN && value <= MESSAGE_LENGTH_MAX;
}

/**
 * The channel's limit, or null when the channel has none. A stored value that
 * is out of range reads as no limit.
 * @param {object} ttsConfig
 * @returns {number|null}
 */
export function messageLimitOf(ttsConfig) {
    const limit = ttsConfig?.maxMessageLength;
    return isValidMessageLimit(limit) ? limit : null;
}

/** Length in code points, so that an emoji counts as one character. */
export function messageLength(text) {
    let count = 0;
    // eslint-disable-next-line no-unused-vars
    for (const _ of String(text || '')) count++;
    return count;
}

/** Whether what the viewer typed is over the channel's limit. */
export function exceedsMessageLimit(ttsConfig, rawText) {
    const limit = messageLimitOf(ttsConfig);
    return limit !== null && messageLength(String(rawText || '').trim()) > limit;
}

/**
 * Cut text to a limit, at the end of the last whole word that fits. A text
 * whose last space is in the first half (one very long word, or a language
 * without spaces) is cut at the limit. Nothing is added: the text is spoken.
 * @param {string} text
 * @param {number|null} max No limit when null.
 * @returns {string}
 */
export function cutToLimit(text, max) {
    if (!max || typeof text !== 'string') return text;
    const points = Array.from(text);
    if (points.length <= max) return text;
    // A cut that lands exactly at the end of a word keeps that word.
    const wordEndsAtCut = /\s/.test(points[max]);
    const head = points.slice(0, max);
    if (wordEndsAtCut) return head.join('').trimEnd();
    let lastSpace = -1;
    for (let i = head.length - 1; i >= 0; i--) {
        if (/\s/.test(head[i])) { lastSpace = i; break; }
    }
    const kept = lastSpace >= max / 2 ? head.slice(0, lastSpace) : head;
    return kept.join('').trimEnd();
}
