// src/lib/chatSender.js
import logger from './logger.js';
import { sendMessage } from '../components/twitch/chatClient.js';
import { sleep } from './timeUtils.js';
import { getTtsState } from '../components/tts/ttsState.js';
import { PLATFORM_TWITCH, PLATFORM_ALTSTREAM, platformOf } from './platform.js';

// Helix Chat API rate limits are generally higher, but let's keep a safe buffer.
// 100ms delay between messages is usually safe for Helix.
const SEND_INTERVAL_MS = 200;
const MAX_MESSAGE_LENGTH = 500;

/**
 * Send one AltStream message. Loaded on first use, so that a process (or a
 * test) that never talks to AltStream does not load its client.
 */
async function sendAltStreamMessage(channel, text, { replyToId }) {
    const { sendToChannel } = await import('../components/altstream/altstreamClient.js');
    return sendToChannel(channel, text, { replyToId });
}

// One queue for each platform, so that a slow AltStream request never holds up
// a Twitch reply. The interval is per queue: AltStream counts its own rate limit
// in altstreamClient.js.
const SENDERS = {
    [PLATFORM_TWITCH]: { send: sendMessage, intervalMs: SEND_INTERVAL_MS, label: 'Helix' },
    [PLATFORM_ALTSTREAM]: { send: sendAltStreamMessage, intervalMs: SEND_INTERVAL_MS, label: 'AltStream' },
};

const queues = new Map(); // platform -> { items: [], sending: boolean }

function queueFor(platform) {
    let q = queues.get(platform);
    if (!q) {
        q = { items: [], sending: false };
        queues.set(platform, q);
    }
    return q;
}

async function _processMessageQueue(platform) {
    const q = queueFor(platform);
    const sender = SENDERS[platform];
    if (q.sending || q.items.length === 0) {
        return;
    }

    q.sending = true;
    logger.debug(`WildcatTTS: Starting Chat sender queue processing (platform: ${platform}, length: ${q.items.length})`);

    while (q.items.length > 0) {
        const { channel, text, replyToId } = q.items.shift();
        logger.debug(`WildcatTTS: Sending queued message to ${channel}: "${text.substring(0, 30)}..."`);

        try {
            const success = await sender.send(channel, text, { replyToId });
            if (!success) {
                logger.warn({ channel, text: text.substring(0, 30) }, `WildcatTTS: Failed to send message via ${sender.label}.`);
            }
            await sleep(sender.intervalMs);
        } catch (error) {
            logger.error({ err: error, channel, text: `"${text.substring(0, 30)}..."` }, 'WildcatTTS: Error in message queue processing.');
            await sleep(sender.intervalMs);
        }
    }

    logger.debug(`WildcatTTS: Chat sender queue processed (platform: ${platform}).`);
    q.sending = false;
}

export function initializeChatSender() {
    logger.info('WildcatTTS: Initializing Chat Sender...');
}

/**
 * Adds a message to the rate-limited send queue of the channel's platform.
 * Truncates message if it exceeds MAX_MESSAGE_LENGTH.
 * @param {string} channel Channel name ("#login" for Twitch, "#as:login" for AltStream).
 * @param {string} text Message text.
 * @param {object} [options={}] Optional params.
 * @param {string|null} [options.replyToId=null] The ID of the message to reply to.
 */
export async function enqueueMessage(channel, text, options = {}) {
    if (!channel || !text || typeof channel !== 'string' || typeof text !== 'string' || text.trim().length === 0) {
        logger.warn({ channel, text }, 'WildcatTTS: Attempted to queue invalid message.');
        return;
    }

    // A platform with no sender (YouTube is read-only) gets nothing.
    const platform = platformOf(channel);
    if (!SENDERS[platform]) {
        logger.debug({ channel, platform }, 'WildcatTTS: No chat sender for this platform - message not queued');
        return;
    }

    // Check if bot should respond in chat
    const channelName = channel.replace(/^#/, '').toLowerCase();
    try {
        const ttsState = await getTtsState(channelName);
        if (!ttsState.botRespondsInChat) {
            logger.debug({ channel: channelName }, 'WildcatTTS: Bot responses disabled for channel - message not queued');
            return;
        }
    } catch (error) {
        logger.error({ err: error, channel: channelName }, 'WildcatTTS: Error checking botRespondsInChat setting - message not queued');
        return;
    }

    let finalText = text;
    const replyToId = options.replyToId || null;

    if (finalText.length > MAX_MESSAGE_LENGTH) {
        logger.warn(`WildcatTTS: Message too long (${finalText.length} chars), truncating before queueing.`);
        finalText = finalText.substring(0, MAX_MESSAGE_LENGTH - 3) + '...';
    }

    const q = queueFor(platform);
    q.items.push({ channel, text: finalText, replyToId });
    logger.debug(`WildcatTTS: Message queued for ${channel}. Queue size: ${q.items.length}`);

    if (!q.sending) {
        _processMessageQueue(platform).catch(err => logger.error({ err }, "WildcatTTS: Error in _processMessageQueue trigger"));
    }
}

export function clearMessageQueue() {
    const total = [...queues.values()].reduce((n, q) => n + q.items.length, 0);
    logger.info(`WildcatTTS: Clearing Chat message queue (${total} messages).`);
    for (const q of queues.values()) q.items.length = 0;
}
