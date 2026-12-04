// src/components/web/webSocket.js
// WebSocket server: channel client tracking, token authentication, and heartbeat.

import { WebSocketServer, WebSocket } from 'ws';
import { getTranslator, resolveChannelLocale } from '../../i18n/index.js';
import logger from '../../lib/logger.js';
import { INSTANCE_ID } from '../../lib/instanceId.js';
import { isChannelAllowed, resolveToChannelName } from '../../lib/allowList.js';
import { getTtsState, setTtsState } from '../tts/ttsState.js';
import { getSecretValue } from '../../lib/secretManager.js';
import { getClientIp } from '../../lib/clientIp.js';
import { enqueueMessage } from '../../lib/chatSender.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// channelName (lowercase; "as:<login>" for an AltStream channel) -> Set of WebSocket clients
const channelClients = new Map();

// Sentinel accepted by sendAudioToChannel in place of an audio payload.
export const STOP_CURRENT_AUDIO = 'STOP_CURRENT_AUDIO';

// How long before nagging a channel again about an outdated browser source. The
// notice stops for good once the source is refreshed, since a current player
// announces binaryAudio on connect and is never counted as stale again.
const STALE_PLAYER_NOTICE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// A current player sends its hello as soon as the socket opens. Until it does, it
// cannot be sent a buffer, but it is not an outdated player either: one that
// reconnected a few ms before a clip landed was nagged as outdated and missed the
// clip (2026-10-03). Only a client still silent after this long counts as outdated.
const HELLO_GRACE_MS = 2000;

// A clip that no player takes is held this long for one to (re)connect, then
// replayed to it. This covers an OBS browser source that reloads mid-clip
// (2026-10-05: gone 1s before the clip landed, back 0.4s after). It matches the
// 30s an instance waits before releasing a channel with no player, so a reconnect
// in that window comes back here; later than that, a replay is more confusing
// than a missed message.
const HELD_CLIP_TTL_MS = 30_000;
const MAX_HELD_CLIPS = 3;

// channelName -> [{ payload, expiresAt }], oldest first
const heldClips = new Map();

// ---------------------------------------------------------------------------
// Auth rate limiting
// ---------------------------------------------------------------------------

const authFailures = new Map(); // clientIP -> { count, lastAttempt }
const MAX_AUTH_FAILURES = 50; // Relaxed for debugging
const AUTH_FAILURE_WINDOW_MS = 60000; // 1 minute
const AUTH_LOCKOUT_MS = 5000; // 5 seconds (relaxed for debugging)

function checkRateLimit(clientIP) {
    const now = Date.now();
    const record = authFailures.get(clientIP);

    if (!record) return { allowed: true };

    if (record.count >= MAX_AUTH_FAILURES) {
        const timeSinceLast = now - record.lastAttempt;
        if (timeSinceLast < AUTH_LOCKOUT_MS) {
            return {
                allowed: false,
                retryAfter: Math.ceil((AUTH_LOCKOUT_MS - timeSinceLast) / 1000),
            };
        }
        // Lockout expired, reset
        authFailures.delete(clientIP);
        return { allowed: true };
    }

    if (now - record.lastAttempt > AUTH_FAILURE_WINDOW_MS) {
        authFailures.delete(clientIP);
        return { allowed: true };
    }

    return { allowed: true };
}

function recordAuthFailure(clientIP) {
    const now = Date.now();
    const record = authFailures.get(clientIP);

    if (!record || now - record.lastAttempt > AUTH_FAILURE_WINDOW_MS) {
        authFailures.set(clientIP, { count: 1, lastAttempt: now });
    } else {
        record.count++;
        record.lastAttempt = now;
    }
}

// ---------------------------------------------------------------------------
// Upgrade gate
// ---------------------------------------------------------------------------

/**
 * Screens a connection before the WebSocket handshake completes, so a rejected
 * client gets an HTTP error instead of an upgrade it immediately loses.
 *
 * Rejecting after the upgrade is what turned a stale OBS browser source into a
 * reconnect storm: the handshake succeeding fires the player's onopen, which
 * resets its attempt counter, so the backoff and the ten-attempt cap never
 * applied and the source retried every second indefinitely. A pre-upgrade
 * refusal fails the connection outright and lets the player give up.
 *
 * Token validation stays in the connection handler — it needs Firestore, and
 * this gate must stay synchronous and cheap.
 */
function verifyUpgrade({ req }, done) {
    const clientIP = getClientIp(req);

    let channelName = null;
    let token = null;
    try {
        const urlObj = new URL(req.url, `http://${req.headers.host}`);
        channelName = urlObj.searchParams.get('channel')?.toLowerCase();
        token = urlObj.searchParams.get('token');
    } catch (e) {
        logger.error({ err: e, url: req.url }, 'Error parsing channel/token from WebSocket URL');
        return done(false, 400, 'Invalid URL format');
    }

    if (!channelName || !token) {
        logger.warn('TTS WebSocket connection rejected: Channel or Token missing from URL.');
        return done(false, 400, 'Channel and token required');
    }

    const rateLimitCheck = checkRateLimit(clientIP);
    if (!rateLimitCheck.allowed) {
        logger.warn(
            { channel: channelName, clientIP, retryAfter: rateLimitCheck.retryAfter },
            'Rate limit exceeded for WebSocket authentication attempts'
        );
        return done(false, 429, 'Too many failed authentication attempts');
    }

    if (!isChannelAllowed(channelName)) {
        logger.warn({ channel: channelName, clientIP }, 'Rejecting WS connection: Channel not in allow-list');
        recordAuthFailure(clientIP);
        return done(false, 403, 'Channel not allowed');
    }

    // Hand the parsed values to the connection handler rather than re-parsing there.
    req.wsAuth = { channelName, token, clientIP };
    return done(true);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Returns true if the given channel currently has at least one connected
 * WebSocket client (i.e. an active OBS browser source).
 */
export function hasActiveClients(channelName) {
    const resolved = resolveToChannelName(channelName);
    const clients = channelClients.get(resolved);
    return clients != null && clients.size > 0;
}

/**
 * Channels with at least one browser source connected to this instance.
 * @returns {string[]}
 */
export function getChannelsWithClients() {
    return [...channelClients.entries()]
        .filter(([, clients]) => clients.size > 0)
        .map(([channelName]) => channelName);
}

/**
 * Tell a channel, in chat, that its browser source is running an outdated player.
 *
 * Guarded by a timestamp on the channel config rather than an in-memory flag, so a
 * reconnect, an instance swap or a redeploy does not re-nag. enqueueMessage already
 * returns silently when botRespondsInChat is false, so silent-mode channels are left
 * alone.
 */
async function notifyStalePlayer(channelName) {
    const state = await getTtsState(channelName);
    const last = state.stalePlayerNoticeAt || 0;
    if (Date.now() - last < STALE_PLAYER_NOTICE_INTERVAL_MS) return;

    // Record before sending: a failed send is far better than a nag loop.
    await setTtsState(channelName, 'stalePlayerNoticeAt', Date.now());

    await enqueueMessage(channelName, getTranslator(resolveChannelLocale(state))('player.stale'));
    logger.info({ channel: channelName }, 'Sent stale-player refresh notice to chat');
}

/**
 * Start delivering one clip chunk by chunk to the clients that can play it that way.
 *
 * Returns null when no client for the channel announced `pcmAudio`, in which
 * case the caller sends the finished clip (a WAV file) through sendAudioToChannel.
 * The slices are raw 16-bit mono PCM, and `audioStart` names the sample rate.
 * Otherwise the recipients are fixed at this moment: a client that connects
 * mid-clip is not sent a tail of frames it never saw the start of, and one that
 * disconnects is skipped. Frames go out in order on the same socket, which is the
 * only ordering the player relies on — an `audioStart` control message, the binary
 * slices, then `audioEnd`. `end({ discard: true })` tells the player to drop the
 * clip, streamed slices and all, because synthesis failed or was stopped.
 *
 * @param {string} channelName
 * @param {string} clipId
 * @returns {null | { recipients: Set<WebSocket>, chunk(buf: Buffer): void, end(opts?: { discard?: boolean }): void }}
 */
export function openClipStream(channelName, clipId, { sampleRate = 24000 } = {}) {
    const resolved = resolveToChannelName(channelName);
    const clients = channelClients.get(resolved);
    if (!clients || clients.size === 0) return null;

    const recipients = new Set();
    for (const ws of clients) {
        if (ws.readyState === WebSocket.OPEN && ws.supportsChunkedAudio) recipients.add(ws);
    }
    if (recipients.size === 0) return null;

    const sendTo = (ws, frame) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(frame);
        } catch (err) {
            logger.warn({ err, channel: resolved, clipId }, 'Failed to send chunked audio frame');
        }
    };

    const start = JSON.stringify({ type: 'audioStart', clipId, format: 'pcm_s16le', sampleRate });
    for (const ws of recipients) sendTo(ws, start);
    logger.debug({ channel: resolved, clipId, recipients: recipients.size }, 'Chunked clip delivery started');

    return {
        recipients,
        chunk(buf) {
            for (const ws of recipients) sendTo(ws, buf);
        },
        end({ discard = false } = {}) {
            const frame = JSON.stringify({ type: 'audioEnd', clipId, discard });
            for (const ws of recipients) sendTo(ws, frame);
        },
    };
}

/**
 * Tell the players of a channel what the next clip is, so the browser source can
 * show a card while it plays (the spotlight card). Sent as
 * `{ type: 'clipMeta', clipId, kind, user, text, label, lang, parts? }`, only to open
 * sockets that announced the `clipMeta` feature, and only to the sockets that are
 * about to get this clip's first frame:
 *
 * - `streamOnly: true` selects the sockets openClipStream will select (they take
 *   PCM slices). Call it in the same synchronous block, directly before
 *   openClipStream, so the two selections cannot differ.
 * - Otherwise it selects the sockets sendAudioToChannel will send the whole clip to:
 *   binary-capable and not in `exclude`. Call it directly before that send, with
 *   the same `exclude` plus the sockets that already got this meta.
 *
 * The meta is not held or replayed: a held clip replays without a card. Each call
 * returns the sockets it reached, so the caller can keep a socket from getting the
 * same meta twice.
 *
 * @param {string} channelName
 * @param {string} clipId
 * @param {{kind: string, user: string, text: string, label?: string, lang?: string, parts?: Array<object>}} display
 * @param {{exclude?: Set<WebSocket>, streamOnly?: boolean}} [options]
 * @returns {Set<WebSocket>} The sockets that were sent the meta.
 */
export function sendClipMeta(channelName, clipId, display, { exclude, streamOnly = false } = {}) {
    const sent = new Set();
    if (!display || !clipId) return sent;
    const resolved = resolveToChannelName(channelName);
    const clients = channelClients.get(resolved);
    if (!clients || clients.size === 0) return sent;

    const frame = JSON.stringify({
        type: 'clipMeta',
        clipId,
        kind: display.kind,
        user: display.user,
        text: display.text,
        label: display.label || '',
        lang: display.lang || '',
        // Only a message with emotes has parts. An older player ignores them.
        ...(Array.isArray(display.parts) ? { parts: display.parts } : {}),
    });
    for (const ws of clients) {
        if (ws.readyState !== WebSocket.OPEN || !ws.supportsClipMeta) continue;
        if (streamOnly ? !ws.supportsChunkedAudio : !ws.supportsBinaryAudio) continue;
        if (exclude && exclude.has(ws)) continue;
        try {
            ws.send(frame);
            sent.add(ws);
        } catch (err) {
            logger.warn({ err, channel: resolved, clipId }, 'Failed to send clip meta');
        }
    }
    return sent;
}

/**
 * Describe an audio payload for logging without dumping a whole buffer.
 */
function describePayload(payload) {
    if (payload === STOP_CURRENT_AUDIO) return 'STOP_CURRENT_AUDIO';
    if (payload?.kind === 'buffer') return `${payload.data.length} bytes (${payload.mime})`;
    return String(payload).substring(0, 80);
}

/** True if this client has not said hello yet but may still be about to. */
function awaitingHello(ws) {
    return !ws.helloReceived && Date.now() - ws.connectedAt < HELLO_GRACE_MS;
}

/**
 * Hold a clip that no player took, for the next player to say hello. The queue
 * stops taking new items while a channel has no player, so only the clip in flight
 * at the disconnect ends up here; the cap is a backstop.
 */
function holdClip(channelName, payload) {
    const now = Date.now();
    const held = (heldClips.get(channelName) || []).filter(c => c.expiresAt > now);
    held.push({ payload, expiresAt: now + HELD_CLIP_TTL_MS });
    if (held.length > MAX_HELD_CLIPS) held.splice(0, held.length - MAX_HELD_CLIPS);
    heldClips.set(channelName, held);

    setTimeout(() => {
        const current = heldClips.get(channelName);
        if (!current) return;
        const live = current.filter(c => c.expiresAt > Date.now());
        const expired = current.length - live.length;
        if (live.length > 0) heldClips.set(channelName, live);
        else heldClips.delete(channelName);
        if (expired > 0) {
            logger.info(
                { logKey: 'HELD_AUDIO_EXPIRED', channel: channelName, expired },
                `Held audio for ${channelName} expired without a player to replay it to`
            );
        }
    }, HELD_CLIP_TTL_MS + 100).unref();
}

/**
 * Send a channel's held clips to a player that has just said hello. A clip this
 * player cannot take (a buffer, to one without binary support) stays held for the
 * next one.
 */
function replayHeldClips(channelName, ws) {
    const held = heldClips.get(channelName);
    if (!held) return;

    const now = Date.now();
    let replayed = 0;
    let expired = 0;
    const remaining = [];
    for (const clip of held) {
        const { payload, expiresAt } = clip;
        if (expiresAt <= now) {
            expired++;
        } else if (ws.readyState !== WebSocket.OPEN) {
            remaining.push(clip);
        } else if (ws.supportsBinaryAudio) {
            ws.send(payload.data);
            replayed++;
        } else {
            remaining.push(clip);
        }
    }

    if (remaining.length > 0) heldClips.set(channelName, remaining);
    else heldClips.delete(channelName);

    if (expired > 0) {
        logger.info(
            { logKey: 'HELD_AUDIO_EXPIRED', channel: channelName, expired },
            `Held audio for ${channelName} expired without a player to replay it to`
        );
    }
    if (replayed > 0) {
        logger.info(
            { logKey: 'HELD_AUDIO_REPLAYED', channel: channelName, replayed },
            `Replayed ${replayed} held clip(s) to a reconnected player for ${channelName}`
        );
    }
}

/**
 * Send audio or a control command to all connected clients for a channel.
 *
 * `payload` is either the 'STOP_CURRENT_AUDIO' sentinel or the audio object from
 * generateSpeech: `{kind:'buffer', data, mime}`.
 * `options.exclude` is a Set of sockets to skip — the clients that already received
 * this clip slice by slice through openClipStream; the stop sentinel ignores it.
 *
 * @param {string} channelName
 * @param {'STOP_CURRENT_AUDIO' | {kind: 'buffer', data: Buffer, mime: string}} payload
 * @param {object} [options]
 * @param {Set<WebSocket>} [options.exclude]
 *
 * Buffers go out as raw binary frames, which is the whole point of the exercise —
 * it keeps the audio on the socket that is already open to the right Cloud Run
 * instance, with no CDN fetch and no instance-affinity problem. Clients that have
 * not announced binary support (an OBS source running a cached older player) get
 * nothing, because the provider has no URL output, and get nudged to refresh.
 *
 * A clip that reaches no player (none connected, or only one that has not said
 * hello yet) is held and replayed when one says hello; see holdClip. A stop drops
 * whatever is held, since it was meant to silence that clip too.
 */
export function sendAudioToChannel(channelName, payload, { exclude } = {}) {
    const resolved = resolveToChannelName(channelName);
    const clients = channelClients.get(resolved);
    const isStop = payload === STOP_CURRENT_AUDIO;

    if (isStop) heldClips.delete(resolved);

    if (!clients || clients.size === 0) {
        if (isStop) return;
        holdClip(resolved, payload);
        logger.info(
            { logKey: 'AUDIO_HELD', channel: resolved },
            `No active TTS WebSocket clients for channel: ${resolved}. Holding audio for a reconnect: ${describePayload(payload)}`
        );
        return;
    }

    const jsonMessage = isStop ? JSON.stringify({ type: 'stopAudio' }) : null;

    logger.debug(
        `Sending to ${clients.size} client(s) for channel ${resolved}: ${describePayload(payload)}`
    );

    let staleClients = 0;
    let delivered = 0;

    clients.forEach(ws => {
        // A client that already received this clip chunk by chunk must not get the
        // whole buffer again on top; the stop sentinel still goes to everyone.
        if (exclude && exclude.has(ws) && !isStop) {
            if (ws.readyState === WebSocket.OPEN) delivered++;
            return;
        }

        if (ws.readyState !== WebSocket.OPEN) {
            logger.warn(
                `TTS WebSocket client for ${resolved} not open (state: ${ws.readyState}). Message not sent.`
            );
            return;
        }

        if (jsonMessage !== null) {
            ws.send(jsonMessage);
            delivered++;
            return;
        }

        if (ws.supportsBinaryAudio) {
            ws.send(payload.data);
            delivered++;
        } else if (!awaitingHello(ws)) {
            // A client past the hello grace period with no binary support is an
            // outdated player. The provider has no URL output to fall back to, so
            // it hears nothing until the browser source is refreshed.
            staleClients++;
        }
    });

    if (!isStop && delivered === 0) {
        holdClip(resolved, payload);
        logger.info(
            { logKey: 'AUDIO_HELD', channel: resolved },
            `No TTS client for ${resolved} could take the audio yet. Holding it for a player's hello: ${describePayload(payload)}`
        );
    }

    if (staleClients > 0) {
        logger.warn(
            { channel: resolved, staleClients },
            'TTS client(s) on an outdated player could not receive binary audio'
        );
        notifyStalePlayer(resolved).catch(err =>
            logger.error({ err, channel: resolved }, 'Failed to send stale-player chat notice')
        );
    }
}

/**
 * Tell a channel's players to drop clips, because a moderator removed the chat
 * messages they were made from. Sent as `{ type: 'dropClip', clipIds }` to every
 * open socket. A player drops a clip that waits in its queue and stops one that
 * plays now. A player that does not know the message ignores it.
 *
 * @param {string} channelName
 * @param {string[]} clipIds
 * @returns {number} The number of sockets that were sent the message.
 */
export function dropClips(channelName, clipIds) {
    const ids = [...new Set((clipIds || []).filter(id => typeof id === 'string' && id))];
    if (ids.length === 0) return 0;
    const resolved = resolveToChannelName(channelName);
    const clients = channelClients.get(resolved);
    if (!clients || clients.size === 0) return 0;
    const frame = JSON.stringify({ type: 'dropClip', clipIds: ids });
    let sent = 0;
    for (const ws of clients) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        try {
            ws.send(frame);
            sent++;
        } catch (err) {
            logger.warn({ err, channel: resolved }, 'Failed to send dropClip');
        }
    }
    return sent;
}

// ---------------------------------------------------------------------------
// Initialisation
// ---------------------------------------------------------------------------

/**
 * Attach a WebSocketServer to an existing HTTP server and start handling TTS
 * overlay connections.  Returns the WebSocketServer instance.
 * @param {import('http').Server} httpServer
 * @param {object} [opts]
 * @param {(channelName: string) => void} [opts.onClientConnect] - A browser source authenticated.
 * @param {(channelName: string) => void} [opts.onChannelEmpty] - The channel's last browser source left.
 */
export function initializeWebSocketServer(httpServer, { onClientConnect, onChannelEmpty } = {}) {
    const wss = new WebSocketServer({ server: httpServer, verifyClient: verifyUpgrade });
    logger.info('WildcatTTS TTS WebSocket Server initialized and attached to HTTP server.');

    // Periodically clean up stale auth-failure records
    setInterval(() => {
        const now = Date.now();
        for (const [ip, record] of authFailures.entries()) {
            if (now - record.lastAttempt > AUTH_LOCKOUT_MS) {
                authFailures.delete(ip);
            }
        }
    }, 600000).unref();

    // Heartbeat: detect and evict broken connections, and keep them alive across proxies
    function heartbeat() {
        this.isAlive = true;
    }

    const heartbeatInterval = setInterval(() => {
        wss.clients.forEach(ws => {
            if (ws.isAlive === false) {
                logger.warn('Terminating stale WebSocket connection.');
                return ws.terminate();
            }
            ws.isAlive = false;
            try {
                ws.ping();
            } catch (err) {
                logger.warn({ err }, 'Error sending WebSocket ping; terminating socket');
                ws.terminate();
            }
        });
    }, 30000);

    wss.on('close', () => clearInterval(heartbeatInterval));

    wss.on('connection', async (ws, req) => {
        ws.isAlive = true;
        ws.on('pong', heartbeat);

        // URL parsing, the rate-limit check and the allow-list check all ran in
        // verifyUpgrade before the handshake; it left the parsed values here.
        const { channelName, token: tokenFromUrl, clientIP } = req.wsAuth;

        // Token validation
        try {
            const channelConfig = await getTtsState(channelName);

            // Prefer token stored directly in Firestore; fall back to Secret Manager
            let storedToken = channelConfig?.obsSocketToken;
            let tokenSource = 'firestore';

            if (!storedToken) {
                const secretName = channelConfig?.obsSocketSecretName;
                if (secretName) {
                    logger.debug({ channel: channelName, secretName }, 'Retrieving OBS token from Secret Manager');
                    storedToken = await getSecretValue(secretName);
                    tokenSource = 'secret-manager';

                    if (!storedToken) {
                        logger.error(
                            { channel: channelName, secretName },
                            'Rejecting WS connection: Failed to retrieve token from Secret Manager.'
                        );
                        ws.close(1011, 'Configuration error: Token not found');
                        recordAuthFailure(clientIP);
                        return;
                    }
                }
            }

            if (!storedToken) {
                logger.error(
                    { channel: channelName, configKeys: Object.keys(channelConfig || {}) },
                    'Rejecting WS connection: No OBS token configured (checked Firestore and Secret Manager).'
                );
                ws.close(1008, 'Configuration error: No token configured');
                recordAuthFailure(clientIP);
                return;
            }

            if (storedToken === tokenFromUrl) {
                logger.info(`WebSocket client authenticated for channel: ${channelName} (via ${tokenSource})`);
                authFailures.delete(clientIP); // clear failures on successful auth
            } else {
                logger.warn(
                    {
                        channel: channelName,
                        clientIP,
                        tokenSource,
                        urlTokenLength: tokenFromUrl?.length,
                        storedTokenLength: storedToken?.length,
                        urlTokenPreview: tokenFromUrl?.substring(0, 5),
                        storedTokenPreview: storedToken?.substring(0, 5),
                    },
                    'Rejecting WS connection: Token mismatch.'
                );
                recordAuthFailure(clientIP);
                ws.close(1008, 'Invalid token');
                return;
            }
        } catch (error) {
            logger.error(
                { err: error, channel: channelName, errorMessage: error.message },
                'Error during WebSocket token validation.'
            );
            recordAuthFailure(clientIP);
            ws.close(1011, 'Internal server error during authentication');
            return;
        }

        // Assume no binary support until the client says otherwise. Players older
        // than the binary-audio change never send a hello, so absence is the signal.
        ws.supportsBinaryAudio = false;
        ws.supportsChunkedAudio = false;
        ws.supportsClipMeta = false;
        ws.helloReceived = false;
        ws.connectedAt = Date.now();

        // Register client
        if (!channelClients.has(channelName)) {
            channelClients.set(channelName, new Set());
        }
        channelClients.get(channelName).add(ws);

        // Records which instance a browser source landed on. A channel is owned by
        // one instance holding its source (channelOwnership.js), so a channel
        // appearing here under two instances at once means the sources on the
        // non-owner are silent; PLAYER_ON_NON_OWNER marks the same thing directly.
        logger.info({
            logKey: 'WS_CLIENT_REGISTERED',
            channel: channelName,
            instance: INSTANCE_ID,
            clientsForChannelHere: channelClients.get(channelName).size,
        }, `WebSocket client registered for channel ${channelName}`);

        if (onClientConnect) onClientConnect(channelName);

        ws.send(JSON.stringify({
            type: 'registered',
            channel: channelName,
            message: 'Successfully registered with WildcatTTS TTS WebSocket.',
        }));

        ws.on('message', message => {
            try {
                const parsedMessage = JSON.parse(message.toString());
                logger.debug({ channel: channelName, received: parsedMessage }, 'Received WebSocket message');
                if (parsedMessage?.type === 'ping') {
                    try {
                        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
                    } catch (sendErr) {
                        logger.warn({ err: sendErr, channel: channelName }, 'Failed to send pong response');
                    }
                } else if (parsedMessage?.type === 'hello') {
                    const features = Array.isArray(parsedMessage.features) ? parsedMessage.features : [];
                    ws.supportsBinaryAudio = features.includes('binaryAudio');
                    // Slices are raw PCM, played with Web Audio. A player from before the
                    // Gemini migration announces 'chunkedAudio' (MP3 slices) and not
                    // 'pcmAudio': it gets each clip whole, as one WAV frame.
                    ws.supportsChunkedAudio = ws.supportsBinaryAudio && features.includes('pcmAudio');
                    // The player can show a card for a clip (see sendClipMeta).
                    ws.supportsClipMeta = features.includes('clipMeta');
                    ws.helloReceived = true;
                    logger.debug(
                        { channel: channelName, features },
                        `Client announced features; binary audio ${ws.supportsBinaryAudio ? 'supported' : 'unsupported'}, chunked ${ws.supportsChunkedAudio ? 'supported' : 'unsupported'}`
                    );
                    replayHeldClips(channelName, ws);
                }
            } catch {
                logger.warn(
                    { channel: channelName, rawMessage: message.toString() },
                    'Received unparseable WebSocket message from client.'
                );
            }
        });

        ws.on('close', (code, reason) => {
            const reasonStr = reason ? reason.toString() : 'No reason given';
            logger.info(
                `WebSocket client disconnected for channel: ${channelName}. Code: ${code}, Reason: "${reasonStr}"`
            );
            const clients = channelClients.get(channelName);
            if (clients) {
                clients.delete(ws);
                if (clients.size === 0) {
                    channelClients.delete(channelName);
                    logger.info(`No more TTS clients for channel: ${channelName}, removing from map.`);
                    if (onChannelEmpty) onChannelEmpty(channelName);
                }
            }
        });

        ws.on('error', error =>
            logger.error({ err: error, channel: channelName }, 'WebSocket client error.')
        );
    });

    return wss;
}
