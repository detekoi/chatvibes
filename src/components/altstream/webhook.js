// src/components/altstream/webhook.js
// POST /altstream/event: AltStream events, delivered by the Wildcat chat proxy.
//
// Request:
//   X-Wildcat-Event-Id    the event id
//   X-Wildcat-Timestamp   RFC 3339, new for each delivery attempt
//   X-Wildcat-Signature   "sha256=" + hex HMAC-SHA256(secret, id + timestamp + raw body)
//   body                  { id: "as:<channel>:<type>:<eventId>", platform: "altstream",
//                           type, channel: { login }, event: <raw AltStream event>, sentAt }
//
// The proxy retries a delivery on a network error, a timeout (10 s), 429 or 5xx,
// up to 5 times, and never after another 4xx. So the route answers at once and
// does the work after, as the EventSub route does, and the same id can arrive
// twice: each id is claimed once (local memory, then Firestore).
//
// After the claim, the event goes to the instance that owns the channel
// (channelOwnership.js), through the channel inbox when that is another one.
// The inbox document carries `platform: "altstream"`, and
// eventsub.handleForwardedNotification sends it back here.

import crypto from 'crypto';
import { Firestore, Timestamp } from '@google-cloud/firestore';
import config from '../../config/index.js';
import logger from '../../lib/logger.js';
import { INSTANCE_ID } from '../../lib/instanceId.js';
import { isChannelActive, resolveToChannelId } from '../../lib/allowList.js';
import { claimOnce } from '../../lib/firestoreClaim.js';
import { runWithTiming, markTiming, snapshotTiming } from '../../lib/ttsTiming.js';
import { isOwnershipEnabled, ownsBroadcaster, getLeaseOwner } from '../../lib/channelOwnership.js';
import { forwardToInbox } from '../../lib/channelInbox.js';
import { PLATFORM_ALTSTREAM, isValidAltStreamLogin, withPlatform } from '../../lib/platform.js';
import { handleAltStreamChat } from './chatHandler.js';
import {
    ANNOUNCEMENT_TYPES,
    REMOVAL_TYPES,
    handleAltStreamAnnouncement,
    handleAltStreamRedemption,
    handleAltStreamRemoval,
} from './events.js';

export const MAX_AGE_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 256 * 1024;
// The same collection as EventSub: it has the TTL policy on expireAt already,
// and an AltStream id ("as:…") cannot be equal to an EventSub message id (a UUID).
const CLAIM_COLLECTION = 'processedEventSubMessages';

const CHAT_TYPES = new Set(['message', 'reply']);
const HANDLED_TYPES = new Set([...CHAT_TYPES, 'highlight', 'redemption', ...REMOVAL_TYPES, ...ANNOUNCEMENT_TYPES]);

let db = null;
const processedIds = new Map(); // event id -> time claimed here
const ignoredTypesLogged = new Set();

/** True when the signature header matches the HMAC of id + timestamp + body. */
export function verifyAltStreamSignature(secret, eventId, timestamp, rawBody, signature) {
    if (!secret || !eventId || !timestamp || typeof signature !== 'string') return false;
    const expected = 'sha256=' + crypto.createHmac('sha256', secret)
        .update(String(eventId))
        .update(String(timestamp))
        .update(rawBody)
        .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature.trim().toLowerCase());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** True when an RFC 3339 timestamp is within MAX_AGE_MS of now, in either direction. */
export function isFreshTimestamp(timestamp, now = Date.now()) {
    const at = Date.parse(String(timestamp || ''));
    return Number.isFinite(at) && Math.abs(now - at) <= MAX_AGE_MS;
}

function header(req, name) {
    const value = req.headers?.[name];
    return Array.isArray(value) ? value[0] : value;
}

/** Firestore document id of an event id. */
function claimDocId(eventId) {
    return String(eventId).replace(/\//g, '_').slice(0, 1400);
}

/**
 * Claim an event id once, on this instance and then across instances.
 * @returns {Promise<boolean>} True when this instance must process it.
 */
async function claimEvent(eventId) {
    const now = Date.now();
    for (const [id, at] of processedIds) {
        if (now - at > MAX_AGE_MS) processedIds.delete(id);
    }
    if (processedIds.has(eventId)) {
        logger.debug({ eventId }, '[AltStream] Dropping a duplicate event (already processed here)');
        return false;
    }
    if (!db) db = new Firestore();
    const docRef = db.collection(CLAIM_COLLECTION).doc(claimDocId(eventId));
    const claimed = await claimOnce(docRef, {
        eventSubMessageId: eventId,
        source: 'altstream',
        instance: INSTANCE_ID,
        createdAtMs: now,
        expireAt: Timestamp.fromMillis(now + MAX_AGE_MS),
    }, now, { eventId, source: 'altstream' });
    if (claimed) processedIds.set(eventId, now);
    return claimed;
}

/**
 * The channel a body is for, when the bot is switched on for it.
 * @returns {{channelName: string, channelKey: string, login: string}|null}
 */
export function resolveAltStreamChannel(body) {
    const login = String(body?.channel?.login || '').trim().toLowerCase();
    if (!isValidAltStreamLogin(login)) return null;
    const channelName = withPlatform(PLATFORM_ALTSTREAM, login);
    const channelKey = resolveToChannelId(channelName);
    if (!channelKey || !isChannelActive(channelKey)) return null;
    return { channelName, channelKey, login };
}

/**
 * Hand the event to the owner of its channel when that is another instance.
 * Fails open: when Firestore cannot be read, the event is handled here.
 * @returns {Promise<boolean>} True when forwarded.
 */
async function forwardIfNotOwner(channelKey, eventId, rawBody, isChat) {
    if (!isOwnershipEnabled() || ownsBroadcaster(channelKey)) return false;
    try {
        const lease = await getLeaseOwner(channelKey);
        if (!lease || lease.ownerId === INSTANCE_ID) return false;
        await forwardToInbox(channelKey, {
            messageId: claimDocId(eventId),
            payload: rawBody.toString('utf8'),
            isChat,
            timing: snapshotTiming(),
            targetOwner: lease.ownerId,
            platform: PLATFORM_ALTSTREAM,
        });
        logger.debug({ channelKey, eventId, ownerId: lease.ownerId }, '[AltStream] Forwarded to channel owner');
        return true;
    } catch (err) {
        logger.warn({ err, channelKey, eventId }, '[AltStream] Channel routing failed, handling locally');
        return false;
    }
}

/** Log once for each type that the bot does not handle. */
function ignoreType(type, channel) {
    if (!ignoredTypesLogged.has(type)) {
        ignoredTypesLogged.add(type);
        logger.debug({ type, channel }, '[AltStream] Ignoring an event type the bot does not handle');
    }
}

/**
 * Act on a verified, claimed event, here or on the owner after forwarding.
 * @param {object} body The webhook body.
 */
export async function processAltStreamEvent(body) {
    const type = body?.type;
    if (!HANDLED_TYPES.has(type)) {
        ignoreType(type, body?.channel?.login);
        return;
    }
    const channel = resolveAltStreamChannel(body);
    if (!channel) {
        logger.debug({ login: body?.channel?.login, type }, '[AltStream] Event for an inactive or unknown channel - ignoring');
        return;
    }
    const event = body.event && typeof body.event === 'object' ? body.event : {};

    try {
        if (CHAT_TYPES.has(type)) {
            await handleAltStreamChat(event, channel);
        } else if (type === 'highlight') {
            await handleAltStreamChat(event, channel, { isHighlight: true });
        } else if (REMOVAL_TYPES.includes(type)) {
            handleAltStreamRemoval(type, event, channel);
        } else if (type === 'redemption') {
            await handleAltStreamRedemption(event, channel);
        } else {
            await handleAltStreamAnnouncement(type, event, channel);
        }
    } catch (err) {
        logger.error({ err, type, channelName: channel.channelName }, '[AltStream] Error handling event');
    }
}

/**
 * Inbox handler for an event another instance forwarded here, already claimed there.
 * @param {object} body
 * @param {object|null} timing
 */
export async function handleForwardedAltStreamEvent(body, timing) {
    await runWithTiming(
        { ...(timing || {}), route: 'inbox', inboxReceivedMs: Date.now() },
        () => processAltStreamEvent(body)
    );
}

/** Claim, route, and process one verified event. */
async function routeAltStreamEvent(body, eventId, rawBody) {
    const type = body?.type;
    if (!HANDLED_TYPES.has(type)) {
        // Synthetic stream.online/update/offline and types the bot does not use.
        ignoreType(type, body?.channel?.login);
        return;
    }
    // In-memory check before the claim: an unknown channel costs no Firestore write.
    const channel = resolveAltStreamChannel(body);
    if (!channel) {
        logger.debug({ login: body?.channel?.login, type }, '[AltStream] Event for an inactive or unknown channel - dropped');
        return;
    }
    if (!(await claimEvent(eventId))) return;
    markTiming('claimedMs');

    if (await forwardIfNotOwner(channel.channelKey, eventId, rawBody, CHAT_TYPES.has(type))) return;
    await processAltStreamEvent(body);
}

/**
 * The Express handler. `rawBody` is the request body as received: the signature
 * is over those bytes.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Buffer} rawBody
 */
export async function altStreamWebhookHandler(req, res, rawBody) {
    const secret = config.altstream?.webhookSecret;
    if (!secret) {
        res.status(503).end();
        return;
    }
    if (rawBody.length > MAX_BODY_BYTES) {
        res.status(413).end();
        return;
    }

    const eventId = header(req, 'x-wildcat-event-id');
    const timestamp = header(req, 'x-wildcat-timestamp');
    const signature = header(req, 'x-wildcat-signature');
    if (!verifyAltStreamSignature(secret, eventId, timestamp, rawBody, signature)) {
        logger.warn({ eventId: eventId || null }, '[AltStream] Webhook signature verification failed');
        res.status(401).end();
        return;
    }
    if (!isFreshTimestamp(timestamp)) {
        logger.warn({ eventId, timestamp }, '[AltStream] Dropping a webhook older than 10 minutes (replay guard)');
        res.status(401).end();
        return;
    }

    let body;
    try {
        body = JSON.parse(rawBody.toString('utf8'));
    } catch {
        res.status(400).end();
        return;
    }
    if (!body || typeof body !== 'object' || (body.platform && body.platform !== PLATFORM_ALTSTREAM)) {
        res.status(400).end();
        return;
    }

    // Answered before any work, so that a slow handler never makes the proxy retry.
    res.status(204).end();

    const sentAt = Date.parse(body.sentAt);
    const originMs = Number.isFinite(sentAt) ? sentAt : Date.parse(timestamp);
    try {
        await runWithTiming({
            source: 'altstream',
            originMs: Number.isFinite(originMs) ? originMs : null,
            receivedMs: Date.now(),
        }, () => routeAltStreamEvent(body, String(body.id || eventId), rawBody));
    } catch (err) {
        logger.error({ err, eventId }, '[AltStream] Error routing webhook');
    }
}

/** For tests. */
export function _resetAltStreamWebhook() {
    processedIds.clear();
    ignoredTypesLogged.clear();
    db = null;
}
