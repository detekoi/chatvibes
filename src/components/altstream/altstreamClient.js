// src/components/altstream/altstreamClient.js
// Every call to the AltStream API goes through this module, as every Twitch
// call goes through helixClient.js.
//
// Rules for this file:
//   - Each request has a 10 second timeout.
//   - A response is parsed defensively. The API is an early preview, so a field
//     may be missing or have another type.
//   - A bot token is never logged and never put in an error. Axios errors carry
//     the request headers, so no axios error leaves this module: it throws its
//     own AltStreamError with a fixed message.
//   - AltStream allows 60 requests a minute for each IP address. Requests from
//     this instance wait for a slot in a shared window (RATE_LIMIT_PER_MINUTE),
//     and a 429 is retried once after its Retry-After when that is short.
//
// Endpoints:
//   POST  /api/v2/chat                                   Bearer bot token; send a chat message
//   GET   /api/v2/users/{username}                       Bearer bot token; a user, seen from the channel
//   GET   /api/v2/rewards/redemptions?channel=&status=   Bearer bot token; pending redemptions
//   PATCH /api/v2/rewards/redemptions                    Bearer bot token; fulfill or refund one
//   GET   /api/v1/channels/{login}/rewards               no auth; the channel's rewards
//   GET   /api/v1/channels/{login}/emotes                no auth; the channel's emotes
//
// The bot token of a channel is at users/{as:<id>}/private/altstream, written by
// the dashboard when the streamer signs in (chatvibes-web-ui
// functions/src/auth/altstreamLogin.ts): { botToken, botName, tokenId, tokenPrefix, verifiedAt }.

import axios from 'axios';
import { Firestore } from '@google-cloud/firestore';
import config from '../../config/index.js';
import logger from '../../lib/logger.js';
import { sleep } from '../../lib/timeUtils.js';
import { PLATFORM_ALTSTREAM, platformOf, stripPlatform, withPlatform } from '../../lib/platform.js';
import { resolveToChannelId } from '../../lib/allowList.js';

const REQUEST_TIMEOUT_MS = 10_000;
/** AltStream refuses a chat message over this length. */
export const ALTSTREAM_MAX_MESSAGE_LENGTH = 500;

// Kept under the 60 a minute that AltStream allows, so that a burst of chat
// replies leaves room for the lookups that a webhook needs.
const RATE_LIMIT_PER_MINUTE = 50;
const RATE_WINDOW_MS = 60_000;
// A 429 whose Retry-After is longer than this is not waited for here.
const MAX_RETRY_WAIT_MS = 5_000;

const CREDENTIAL_TTL_MS = 60_000;
const EMOTE_TTL_MS = 10 * 60_000;
const EMOTE_FAILURE_TTL_MS = 60_000;

/** A failure to get a usable answer from AltStream. The message never holds a token. */
export class AltStreamError extends Error {
    /**
     * @param {'unavailable'|'rate_limited'|'unauthorized'|'bad_response'|'no_token'|'rejected'} code
     * @param {number} [status]
     */
    constructor(code, status) {
        super(`AltStream request failed: ${code}${status ? ` (${status})` : ''}`);
        this.name = 'AltStreamError';
        this.code = code;
        this.status = status;
    }
}

let db = null;
function getDb() {
    if (!db) db = new Firestore();
    return db;
}

const credentialCache = new Map(); // channel key -> { value, expiresAt }
const missingTokenLogged = new Set(); // channel keys already reported without a token
const emoteCache = new Map(); // login -> { value, expiresAt }
const requestTimes = []; // start times of the requests in the current window
let blockedUntil = 0; // set by a 429 whose wait was too long to sit out

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => (typeof value === 'string' ? value : '');

/** An id as a string. AltStream user ids are UUIDs; a reward or message id may be a number. */
export function idText(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

/** The channel document key ("as:<id>") for a key or a raw AltStream id. */
function channelKeyOf(value) {
    if (!value) return null;
    return withPlatform(PLATFORM_ALTSTREAM, String(value));
}

/**
 * The bot credential of a channel, or null when the dashboard stored none. A
 * missing token is logged once for each channel, not on every message.
 * @param {string} channelKey "as:<id>"
 * @returns {Promise<{botToken: string, botName: string}|null>}
 */
export async function getBotCredential(channelKey) {
    const key = channelKeyOf(channelKey);
    if (!key || platformOf(key) !== PLATFORM_ALTSTREAM) return null;

    const cached = credentialCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    let value = null;
    try {
        const snap = await getDb().collection('users').doc(key).collection('private').doc('altstream').get();
        const data = snap.exists ? snap.data() : null;
        const botToken = typeof data?.botToken === 'string' ? data.botToken.trim() : '';
        if (botToken) {
            value = { botToken, botName: text(data.botName).trim().toLowerCase() };
        }
    } catch (err) {
        // Not cached: the next call tries again.
        logger.warn({ err, channelKey: key }, '[AltStream] Could not read the bot credential');
        return null;
    }

    credentialCache.set(key, { value, expiresAt: Date.now() + CREDENTIAL_TTL_MS });
    if (value) {
        missingTokenLogged.delete(key);
    } else if (!missingTokenLogged.has(key)) {
        missingTokenLogged.add(key);
        logger.warn({ channelKey: key }, '[AltStream] No bot token is stored for this channel; the bot cannot act in its chat');
    }
    return value;
}

/** Forget a cached credential, so that the next call reads Firestore again. */
export function clearCredentialCache(channelKey) {
    if (channelKey) credentialCache.delete(channelKeyOf(channelKey));
    else credentialCache.clear();
}

/** Waits until the shared request window has a free slot. */
async function acquireSlot() {
    for (;;) {
        const now = Date.now();
        while (requestTimes.length && now - requestTimes[0] >= RATE_WINDOW_MS) requestTimes.shift();
        if (blockedUntil > now) {
            throw new AltStreamError('rate_limited', 429);
        }
        if (requestTimes.length < RATE_LIMIT_PER_MINUTE) {
            requestTimes.push(now);
            return;
        }
        await sleep(Math.max(50, RATE_WINDOW_MS - (now - requestTimes[0])));
    }
}

/** Milliseconds to wait from a Retry-After header (seconds or an HTTP date), or null. */
export function retryAfterMs(header, now = Date.now()) {
    if (header === undefined || header === null || header === '') return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(String(header));
    return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * One request. Returns `{ status, data }` for a 2xx, 400 or 404, and throws an
 * AltStreamError for anything else.
 */
async function request(method, path, { params, body, bearer } = {}, attempt = 0) {
    await acquireSlot();

    let response;
    try {
        response = await axios.request({
            method,
            url: `${config.altstream.apiBaseUrl}${path}`,
            params,
            data: body,
            headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
            timeout: REQUEST_TIMEOUT_MS,
            // Statuses are handled here, so no axios error (which holds the
            // headers, and so the token) is ever thrown out of this function.
            validateStatus: () => true,
        });
    } catch {
        throw new AltStreamError('unavailable');
    }

    const { status } = response;
    if (status === 429) {
        const wait = retryAfterMs(response.headers?.['retry-after']);
        if (attempt === 0 && wait !== null && wait <= MAX_RETRY_WAIT_MS) {
            await sleep(wait);
            return request(method, path, { params, body, bearer }, attempt + 1);
        }
        blockedUntil = Date.now() + (wait ?? RATE_WINDOW_MS);
        logger.warn({ path: method === 'GET' ? path.split('?')[0] : path, retryAfterMs: wait }, '[AltStream] Rate limited');
        throw new AltStreamError('rate_limited', status);
    }
    if ((status >= 200 && status < 300) || status === 404 || status === 400) {
        return { status, data: response.data };
    }
    if (status === 401 || status === 403) throw new AltStreamError('unauthorized', status);
    throw new AltStreamError('unavailable', status);
}

/**
 * The token of a channel, or throws `no_token`.
 * @param {string} channelKey
 */
async function requireToken(channelKey) {
    const credential = await getBotCredential(channelKey);
    if (!credential) throw new AltStreamError('no_token');
    return credential.botToken;
}

/**
 * Cut a message to the length AltStream accepts.
 * @param {string} message
 */
export function capMessage(message) {
    const value = String(message ?? '');
    if (value.length <= ALTSTREAM_MAX_MESSAGE_LENGTH) return value;
    return value.slice(0, ALTSTREAM_MAX_MESSAGE_LENGTH - 3) + '...';
}

/**
 * Send a chat message as the channel's bot.
 * @param {object} params
 * @param {string} params.channelKey "as:<id>", whose bot token is used
 * @param {string} params.login The channel login, bare
 * @param {string} params.message
 * @param {string|null} [params.replyToId] The message to reply to
 * @returns {Promise<boolean>} True when AltStream accepted it.
 */
export async function sendChatMessage({ channelKey, login, message, replyToId = null }) {
    let token;
    try {
        token = await requireToken(channelKey);
    } catch {
        return false; // getBotCredential already logged it once
    }
    const body = { channel: login, message: capMessage(message) };
    if (replyToId) body.replyToId = String(replyToId);
    try {
        const { status } = await request('POST', '/api/v2/chat', { body, bearer: token });
        if (status >= 200 && status < 300) return true;
        logger.warn({ channel: login, status }, '[AltStream] Chat message was refused');
        return false;
    } catch (err) {
        if (err.code === 'unauthorized') clearCredentialCache(channelKey);
        logger.warn({ channel: login, code: err.code, status: err.status }, '[AltStream] Could not send a chat message');
        return false;
    }
}

/**
 * Send a chat message to an AltStream channel by its in-memory name. The
 * chat sender (src/lib/chatSender.js) calls this for "#as:<login>".
 * @param {string} channel "#as:<login>" or "as:<login>"
 * @param {string} message
 * @param {{replyToId?: string|null}} [options]
 * @returns {Promise<boolean>}
 */
export async function sendToChannel(channel, message, { replyToId = null } = {}) {
    const name = String(channel || '').replace(/^#/, '');
    const channelKey = platformOf(name) === PLATFORM_ALTSTREAM ? resolveToChannelId(name) : null;
    if (!channelKey) {
        logger.warn({ channel: name }, '[AltStream] No channel key for this channel - message not sent');
        return false;
    }
    return sendChatMessage({ channelKey, login: stripPlatform(name), message, replyToId });
}

/**
 * Look up a user by login, seen from the channel the token belongs to.
 * @param {string} channelKey
 * @param {string} username
 * @returns {Promise<{id: string, displayName: string, channelName: string, pronouns: string|null, roles: object}|null>}
 *   null when AltStream knows no such user.
 * @throws {AltStreamError}
 */
export async function getUser(channelKey, username) {
    const token = await requireToken(channelKey);
    const { status, data } = await request('GET', `/api/v2/users/${encodeURIComponent(username)}`, { bearer: token });
    if (status === 404 || status === 400) return null;
    if (!isObject(data)) throw new AltStreamError('bad_response');
    const id = idText(data.id);
    if (!id) throw new AltStreamError('bad_response');
    return {
        id,
        displayName: text(data.displayName),
        channelName: text(data.channelName).toLowerCase(),
        pronouns: text(data.pronouns) || null,
        roles: isObject(data.roles) ? data.roles : {},
    };
}

/**
 * getUser for a channel named by its in-memory name ("as:<login>").
 * @param {string} channelName
 * @param {string} username
 * @throws {AltStreamError} `no_token` also when the channel has no known key.
 */
export async function getUserInChannel(channelName, username) {
    const channelKey = resolveToChannelId(String(channelName || '').replace(/^#/, ''));
    if (!channelKey || platformOf(channelKey) !== PLATFORM_ALTSTREAM) throw new AltStreamError('no_token');
    return getUser(channelKey, username);
}

/** The array in a list response: the body, `data`, or `data.<field>` / `<field>`. */
function listFrom(body, field) {
    if (Array.isArray(body)) return body;
    if (!isObject(body)) return null;
    if (Array.isArray(body[field])) return body[field];
    if (Array.isArray(body.data)) return body.data;
    if (isObject(body.data) && Array.isArray(body.data[field])) return body.data[field];
    return null;
}

/**
 * The unfulfilled redemptions of a channel.
 * @param {string} channelKey
 * @param {string} login
 * @returns {Promise<Array<object>>}
 * @throws {AltStreamError}
 */
export async function listUnfulfilledRedemptions(channelKey, login) {
    const token = await requireToken(channelKey);
    const { status, data } = await request('GET', '/api/v2/rewards/redemptions', {
        params: { channel: login, status: 'unfulfilled' },
        bearer: token,
    });
    if (status === 404 || status === 400) return [];
    return listFrom(data, 'redemptions') || [];
}

/**
 * Fulfill or refund one redemption.
 * @param {object} params
 * @param {string} params.channelKey
 * @param {string} params.login
 * @param {string|number} params.redemptionId
 * @param {'fulfill'|'refund'} params.action
 * @returns {Promise<boolean>} True when AltStream accepted it.
 */
export async function settleRedemption({ channelKey, login, redemptionId, action }) {
    let token;
    try {
        token = await requireToken(channelKey);
    } catch {
        return false;
    }
    // The REST shape has a numeric id. A numeric string is sent back as a number.
    const id = typeof redemptionId === 'string' && /^\d+$/.test(redemptionId) ? Number(redemptionId) : redemptionId;
    try {
        const { status } = await request('PATCH', '/api/v2/rewards/redemptions', {
            body: { channel: login, id, action },
            bearer: token,
        });
        if (status >= 200 && status < 300) return true;
        logger.warn({ channel: login, redemptionId, action, status }, '[AltStream] Redemption update was refused');
        return false;
    } catch (err) {
        logger.warn({ channel: login, redemptionId, action, code: err.code, status: err.status }, '[AltStream] Could not update a redemption');
        return false;
    }
}

/**
 * The rewards of a channel. The field names are not confirmed, so `title` or
 * `name` and a numeric or string `id` are both read.
 * @param {string} login
 * @returns {Promise<Array<{id: string, title: string, cost: number|null}>>}
 * @throws {AltStreamError}
 */
export async function listChannelRewards(login) {
    const { status, data } = await request('GET', `/api/v1/channels/${encodeURIComponent(login)}/rewards`);
    if (status === 404 || status === 400) return [];
    const list = listFrom(data, 'rewards');
    if (!list) throw new AltStreamError('bad_response');
    const rewards = [];
    for (const entry of list) {
        if (!isObject(entry)) continue;
        const id = idText(entry.id);
        if (!id) continue;
        const cost = typeof entry.cost === 'number' && Number.isFinite(entry.cost) ? entry.cost : null;
        rewards.push({ id, title: text(entry.title) || text(entry.name) || id, cost });
    }
    return rewards;
}

/**
 * The emotes of a channel, cached for EMOTE_TTL_MS. A failed fetch gives an
 * empty list for a minute, so that chat is read without emote handling rather
 * than waiting on AltStream for every message.
 * @param {string} login
 * @returns {Promise<Array<{name: string, url: string|null}>>}
 */
export async function getChannelEmotes(login) {
    const cached = emoteCache.get(login);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    let value = [];
    let ttl = EMOTE_TTL_MS;
    try {
        const { status, data } = await request('GET', `/api/v1/channels/${encodeURIComponent(login)}/emotes`);
        const list = status === 200 || status === 201 ? listFrom(data, 'emotes') : [];
        if (!list) {
            logger.debug({ channel: login }, '[AltStream] Emote list had an unexpected shape');
        }
        for (const entry of list || []) {
            if (!isObject(entry)) continue;
            const name = text(entry.name) || text(entry.code) || text(entry.token);
            if (!name || /\s/.test(name)) continue;
            const url = text(entry.url) || text(entry.imageUrl) || text(entry.image) || text(entry.src) || null;
            value.push({ name, url });
        }
    } catch (err) {
        logger.debug({ channel: login, code: err.code }, '[AltStream] Could not fetch the channel emotes');
        value = [];
        ttl = EMOTE_FAILURE_TTL_MS;
    }
    emoteCache.set(login, { value, expiresAt: Date.now() + ttl });
    return value;
}

/** For tests: forget every cache and the rate-limit window. */
export function _resetAltStreamClient() {
    credentialCache.clear();
    missingTokenLogged.clear();
    emoteCache.clear();
    requestTimes.length = 0;
    blockedUntil = 0;
}
