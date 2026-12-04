// src/components/altstream/subscriptionSync.js
// Keeps the Wildcat chat proxy subscribed to the chat of every active AltStream
// channel, and to no other.
//
//   PUT    {proxyUrl}/altstream/subscriptions/tts/{login}   body { "botToken": "<token>" }
//   DELETE {proxyUrl}/altstream/subscriptions/tts/{login}
//
// Both send the header X-Wildcat-Admin-Secret. Both are idempotent, so a
// reconcile repeats them freely. The dashboard makes the same calls when the
// streamer signs in or switches the bot on or off (chatvibes-web-ui
// functions/src/services/altstreamProxy.ts); this covers a change made anywhere
// else, and a proxy that lost its state.
//
// Run by the leader only (bot.js starts it with the EventSub subsystem): from
// the managedChannels listener, its first snapshot included. Best effort: a
// failure is logged and the next change or restart tries again. Without
// proxyUrl or proxyAdminSecret nothing is called, with one warning.

import axios from 'axios';
import config from '../../config/index.js';
import logger from '../../lib/logger.js';
import { PLATFORM_ALTSTREAM, stripPlatform } from '../../lib/platform.js';
import { getBotCredential } from './altstreamClient.js';

const REQUEST_TIMEOUT_MS = 10_000;
let unconfiguredWarned = false;

function proxyConfig() {
    const { proxyUrl, proxyAdminSecret } = config.altstream || {};
    if (!proxyUrl || !proxyAdminSecret) {
        if (!unconfiguredWarned) {
            unconfiguredWarned = true;
            logger.warn('[AltStream] ALTSTREAM_PROXY_URL or ALTSTREAM_PROXY_ADMIN_SECRET is not set - chat proxy subscriptions are not reconciled');
        }
        return null;
    }
    return { proxyUrl, proxyAdminSecret };
}

async function callProxy(method, login, body) {
    const proxy = proxyConfig();
    if (!proxy) return false;
    try {
        const response = await axios.request({
            method,
            url: `${proxy.proxyUrl}/altstream/subscriptions/tts/${encodeURIComponent(login)}`,
            headers: { 'X-Wildcat-Admin-Secret': proxy.proxyAdminSecret },
            data: body,
            timeout: REQUEST_TIMEOUT_MS,
            // Never thrown: an axios error holds the headers and the body (the token).
            validateStatus: () => true,
        });
        const ok = (response.status >= 200 && response.status < 300) || (method === 'DELETE' && response.status === 404);
        if (!ok) logger.warn({ login, method, status: response.status }, '[AltStream] Chat proxy refused a subscription change');
        return ok;
    } catch {
        logger.warn({ login, method }, '[AltStream] Chat proxy did not answer');
        return false;
    }
}

/**
 * Subscribe the proxy to one channel's chat with the channel's bot token.
 * @param {string} login Bare login
 * @param {string} channelKey "as:<id>"
 * @returns {Promise<boolean>}
 */
export async function subscribeAltStreamChannel(login, channelKey) {
    if (!proxyConfig()) return false;
    const credential = await getBotCredential(channelKey);
    if (!credential) return false; // logged once by getBotCredential
    return callProxy('PUT', login, { botToken: credential.botToken });
}

/**
 * Remove the proxy's subscription to one channel's chat.
 * @param {string} login Bare login
 * @returns {Promise<boolean>}
 */
export function unsubscribeAltStreamChannel(login) {
    return callProxy('DELETE', login);
}

/**
 * Apply managedChannels changes (channelManager.readChanges) to the proxy. On
 * the first snapshot every active channel is subscribed and nothing is removed:
 * an inactive channel there may never have been subscribed. After that, a
 * channel switched on is subscribed and one switched off or deleted is removed.
 * @param {Array<{type: string, channelName: string, isActive: boolean, twitchUserId: string|null, platform: string}>} changes
 * @param {{initial?: boolean}} [options]
 */
export async function syncAltStreamSubscriptions(changes, { initial = false } = {}) {
    const relevant = (changes || []).filter(c => c.platform === PLATFORM_ALTSTREAM);
    if (!relevant.length || !proxyConfig()) return;

    for (const change of relevant) {
        const login = stripPlatform(change.channelName);
        if (!login) continue;
        const active = change.type !== 'removed' && change.isActive;
        if (active) {
            if (!change.twitchUserId) {
                logger.warn({ channel: change.channelName }, '[AltStream] Active channel without an id - proxy subscription skipped');
                continue;
            }
            const ok = await subscribeAltStreamChannel(login, change.twitchUserId);
            logger[ok ? 'info' : 'debug']({ channel: change.channelName, ok }, '[AltStream] Chat proxy subscription reconciled');
        } else if (!initial && change.type !== 'added') {
            const ok = await unsubscribeAltStreamChannel(login);
            logger[ok ? 'info' : 'debug']({ channel: change.channelName, ok }, '[AltStream] Chat proxy subscription removed');
        }
    }
}

/** For tests. */
export function _resetSubscriptionSync() {
    unconfiguredWarned = false;
}
