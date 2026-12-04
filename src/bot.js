import config from './config/index.js';
import logger from './lib/logger.js';

// Core Twitch & Cloud
import { initializeSecretManager } from './lib/secretManager.js';
import { initializeHelixClient } from './components/twitch/helixClient.js';

// WildcatTTS TTS Components
import { initializeTtsState } from './components/tts/ttsState.js';
import { initGeminiClient, initEmoteDescriptionStore } from './lib/emotes/index.js';
import * as ttsQueue from './components/tts/ttsQueue.js';
import { initializeWebServer } from './components/web/server.js';
import { Firestore, Timestamp } from '@google-cloud/firestore';
import { claimOnce } from './lib/firestoreClaim.js';
import crypto from 'crypto';


// Command Processing
import { initializeCommandProcessor } from './components/commands/commandProcessor.js';
import { initializeChatSender } from './lib/chatSender.js';
import { createLeaderElection } from './lib/leaderElection.js';
import { startChannelLanguageSync, stopChannelLanguageSync } from './lib/channelLanguageSync.js';

// Channel Management
import { initializeChannelManager, getActiveManagedChannels, syncManagedChannelsWithEventSub, listenForChannelChanges, listenForAllowListChanges, activateDevAltStreamChannels, activateDevTwitchChannels } from './components/twitch/channelManager.js';

// Pub/Sub for cross-instance TTS communication
import { initializePubSub, subscribeTtsEvents, closePubSub } from './lib/pubsub.js';

// Channel ownership: each channel is served by the instance holding its browser source
import { isOwnershipEnabled, notePlayer, startChannelOwnership, stopChannelOwnership } from './lib/channelOwnership.js';
import { wireChannelHandover, handOffRemainingQueues } from './lib/channelHandover.js';
import { wireSpotlightOwnership } from './lib/spotlight/spotlightBuffer.js';
import { getChannelIdFromName } from './lib/allowList.js';
import { PLATFORM_TWITCH } from './lib/platform.js';
import { getChannelsWithClients } from './components/web/server.js';
import { handleForwardedNotification } from './components/twitch/eventsub.js';

// YouTube Chat via yt-chat-proxy
import { initializeYouTubeChat, disconnectAllYouTubeChat } from './components/youtube/ytChatClient.js';

// Shared chat session tracking



let channelChangeListener = null;
let allowListListener = null;
let isShuttingDown = false;
let leaderElection = null;
let eventSubStartedByThisInstance = false;

// Pub/Sub event de-duplication (guards against overlapping revisions delivering same TTS event)
const PUBSUB_DEDUP_TTL_MS = 30 * 1000; // 30 seconds
const recentPubSubKeys = new Map(); // key: channel|user|text -> timestamp

function isDuplicatePubSubEvent(channelName, eventData) {
    try {
        const user = (eventData?.user || '').toLowerCase();
        const text = (eventData?.text || '').trim();
        const messageId = eventData?.messageId || '';

        // Use messageId if available (from EventSub), otherwise fall back to text-based dedup
        const usingMessageId = !!messageId;
        const key = messageId
            ? `${channelName}|${messageId}`
            : `${channelName}|${user}|${text}`;

        const now = Date.now();
        const lastTs = recentPubSubKeys.get(key);

        // Cleanup occasionally to bound memory
        if (recentPubSubKeys.size > 1000) {
            for (const [k, ts] of recentPubSubKeys) {
                if (now - ts > PUBSUB_DEDUP_TTL_MS) recentPubSubKeys.delete(k);
            }
        }

        if (lastTs && now - lastTs < PUBSUB_DEDUP_TTL_MS) {
            const dedupMethod = usingMessageId ? 'messageId' : 'text-based';
            const keyDisplay = key.substring(0, 80);
            logger.info({
                channel: channelName,
                user,
                textPreview: text?.substring(0, 30),
                messageId: messageId || 'N/A',
                dedupMethod,
                keyPreview: keyDisplay,
                ageMs: now - lastTs
            }, `TTS message blocked: Duplicate in local cache (${dedupMethod}) - msgId: ${messageId || 'NONE'} - key: ${keyDisplay}`);
            return true;
        }

        recentPubSubKeys.set(key, now);
        return false;
    } catch (_) {
        return false;
    }
}

// Cross-instance dedup using Firestore (authoritative claim) to avoid multi-revision double-enqueue
const firestore = new Firestore();
const processedEventsCollection = firestore.collection('processedTtsEvents');

async function claimTtsEventGlobal(channelName, eventData, ttlMs = PUBSUB_DEDUP_TTL_MS) {
    const user = (eventData?.user || '').toLowerCase();
    const text = (eventData?.text || '').trim();
    const messageId = eventData?.messageId || '';
    // If messageId is available, we only need channelName for deduplication key.
    // If messageId is missing, we need both channelName and text for the fallback key.
    if (!channelName || (!messageId && !text)) return true; // if missing data, do not block

    // Use messageId if available (from EventSub), otherwise fall back to text-based dedup
    const usingMessageId = !!messageId;
    const keyRaw = messageId
        ? `${channelName}|${messageId}`
        : `${channelName}|${user}|${text}`;
    const keyHash = crypto.createHash('sha256').update(keyRaw).digest('hex');
    const docRef = processedEventsCollection.doc(keyHash);
    const now = Date.now();
    const expireAt = Timestamp.fromMillis(now + ttlMs);

    const payload = {
        channel: channelName,
        user,
        messageId: messageId || null,
        createdAtMs: now,
        expireAt: expireAt, // Firestore Timestamp for TTL policy
    };

    // One round trip on the common path; only a real duplicate pays for the second.
    // See src/lib/firestoreClaim.js for the expiry semantics.
    return claimOnce(docRef, payload, now, {
        channel: channelName,
        user,
        textPreview: text?.substring(0, 30),
        messageId: messageId || 'N/A',
        dedupMethod: usingMessageId ? 'messageId' : 'text-based',
        keyRawPreview: keyRaw.substring(0, 80),
        source: 'pubsub',
    });
}

// Export shutdown state checker for use by other modules
export function getIsShuttingDown() {
    return isShuttingDown;
}



/**
 * Helper function to get shared session info for a channel
 * @param {string} channelNameNoHash - Channel name without #
 * @returns {Promise<object|null>} Shared session info or null
 */


async function gracefulShutdown(signal) {
    if (isShuttingDown) {
        logger.warn(`WildcatTTS: Shutdown already in progress. Signal ${signal} received again. Please wait or force quit if necessary.`);
        return;
    }
    isShuttingDown = true;
    logger.info(`WildcatTTS: Received ${signal}. Starting graceful shutdown...`);
    const shutdownTasks = [];

    // Stop the web server
    if (global.healthServer) {
        logger.info('WildcatTTS: Closing web server...');
        shutdownTasks.push(
            new Promise((resolve, reject) => {
                global.healthServer.close((err) => {
                    if (err) {
                        logger.error({ err }, 'WildcatTTS: Error closing web server.');
                        reject(err);
                    } else {
                        logger.info('WildcatTTS: Web server closed.');
                        resolve();
                    }
                });
                setTimeout(() => {
                    logger.warn('WildcatTTS: Web server close timed out. Forcing resolution.');
                    resolve();
                }, 3000).unref();
            })
        );
    } else {
        logger.warn('WildcatTTS: Web server (global.healthServer) not found during shutdown.');
    }

    if (channelChangeListener && typeof channelChangeListener === 'function') {
        try {
            logger.info('WildcatTTS: Cleaning up Firestore channel change listener...');
            channelChangeListener();
            channelChangeListener = null;
            logger.info('WildcatTTS: Firestore channel change listener cleaned up.');
        } catch (error) {
            logger.error({ err: error }, 'WildcatTTS: Error cleaning up Firestore channel change listener.');
        }
    } else {
        logger.info('WildcatTTS: No active Firestore channel change listener to clean up.');
    }

    if (allowListListener) {
        try { allowListListener(); } catch { /* ignore */ }
        allowListListener = null;
    }

    // Persist TTS queues before shutdown to prevent message loss. With channel
    // ownership on, the leases are handed back first, and each channel's pending
    // clips go to its inbox for the instance its browser source reconnects to.
    logger.info('WildcatTTS: Handing over TTS queues...');
    shutdownTasks.push(
        (async () => {
            if (isOwnershipEnabled()) {
                await stopChannelOwnership();
                await handOffRemainingQueues();
                // Only what a handoff failed to write is still here.
                await ttsQueue.persistAllQueues({ deleteEmpty: false });
            } else {
                await ttsQueue.persistAllQueues();
            }
        })()
            .then(() => { logger.info('WildcatTTS: TTS queues handed over.'); })
            .catch(err => { logger.error({ err }, 'WildcatTTS: Error handing over TTS queues.'); })
    );

    // Close Pub/Sub subscription and client
    logger.info('WildcatTTS: Closing Pub/Sub resources...');
    shutdownTasks.push(
        closePubSub()
            .then(() => { logger.info('WildcatTTS: Pub/Sub resources closed.'); })
            .catch(err => { logger.error({ err }, 'WildcatTTS: Error closing Pub/Sub.'); })
    );

    // Disconnect all YouTube chat WebSocket connections
    logger.info('WildcatTTS: Disconnecting YouTube chat connections...');
    disconnectAllYouTubeChat();

    logger.info(`WildcatTTS: Waiting for ${shutdownTasks.length} shutdown tasks to complete...`);
    await Promise.allSettled(shutdownTasks);

    logger.info('WildcatTTS: Graceful shutdown sequence complete. Exiting process.');
    process.exit(0);
}

async function main() {
    try {
        const packageName = 'wildcat-tts';
        const packageVersion = '1.0.0';
        logger.info(`Starting ${packageName} v${packageVersion}...`);
        logger.info(`Node Env: ${config.app.nodeEnv}, Log Level: ${config.app.logLevel}`);
        logger.info(`Project ID: ${process.env.GOOGLE_CLOUD_PROJECT || 'WildcatTTS (Hardcoded fallback - Set GOOGLE_CLOUD_PROJECT)'}`);

        // Initialize core components
        logger.info('WildcatTTS: Initializing Secret Manager...');
        initializeSecretManager();

        logger.info('WildcatTTS: Initializing TTS State (Firestore)...');
        await initializeTtsState();

        // Initialize Gemini for AI-powered emote descriptions
        logger.info('WildcatTTS: Initializing Gemini client for emote descriptions...');
        initGeminiClient(process.env.GEMINI_API_KEY);
        initEmoteDescriptionStore();

        logger.info('WildcatTTS: Initializing Channel Manager (Firestore)...');
        await initializeChannelManager();

        // --- Load Twitch Channels ---
        // Use env-based channels locally (development) and Firestore when deployed on Cloud Run.
        const isCloudRun = !!(process.env.K_SERVICE || process.env.K_REVISION || process.env.K_CONFIGURATION);
        if (!isCloudRun && config.app.nodeEnv === 'development') {
            logger.info('WildcatTTS: Local development detected. Using TWITCH_CHANNELS from .env');
            const envChannels = (process.env.TWITCH_CHANNELS || '')
                .split(',')
                .map(ch => ch.trim().toLowerCase())
                .filter(Boolean);

            if (envChannels.length === 0) {
                logger.fatal('WildcatTTS: TWITCH_CHANNELS is empty or not set in .env for development. Please set it.');
                process.exit(1);
            }
            config.twitch.channels = [...new Set(envChannels)];
            logger.info(`WildcatTTS: Loaded ${config.twitch.channels.length} channels from .env: [${config.twitch.channels.join(', ')}]`);

            // AltStream test channels (ALTSTREAM_CHANNELS). Their events come from the event proxy.
            const altStreamDevChannels = (process.env.ALTSTREAM_CHANNELS || '')
                .split(',')
                .map(ch => ch.trim().toLowerCase())
                .filter(Boolean);
            if (altStreamDevChannels.length > 0) {
                // The allow-list is no longer empty after this, so it must also
                // hold the Twitch test channels.
                await activateDevTwitchChannels(config.twitch.channels);
                const switchedOn = await activateDevAltStreamChannels(altStreamDevChannels);
                logger.info({ channels: switchedOn }, 'WildcatTTS (DEV MODE): AltStream test channels switched on');
            }
        } else {
            logger.info('WildcatTTS: Cloud environment detected or not development. Loading channels from Firestore.');
            try {
                // Twitch channels only: config.twitch.channels is the Twitch join list.
                const managedChannels = await getActiveManagedChannels({ platform: PLATFORM_TWITCH });
                // Every instance, not just the leader, keeps its allow-list
                // current: webhook routing, the browser-source gate and queue
                // handover all read it.
                allowListListener = listenForAllowListChanges();
                if (managedChannels && managedChannels.length > 0) {
                    config.twitch.channels = [...new Set(managedChannels)];
                    logger.info(`WildcatTTS: Loaded ${config.twitch.channels.length} channels from Firestore.`);
                } else {
                    logger.warn('WildcatTTS: No active channels found in Firestore managedChannels collection. Bot will wait for dynamic joins.');
                    config.twitch.channels = [];
                }
            } catch (error) {
                logger.error({ err: error }, 'WildcatTTS: Error loading channels from Firestore.');
                config.twitch.channels = [];
            }
        }
        if (!config.twitch.channels) config.twitch.channels = [];

        // After the channel load: persisted queues are keyed by broadcaster ID, and
        // mapping them back to a channel name needs the allow-list populated. With
        // channel ownership on, a queue is restored by the instance that takes its
        // channel instead, which is the one holding the browser source.
        if (!isOwnershipEnabled()) {
            logger.info('WildcatTTS: Restoring TTS queues from previous session...');
            await ttsQueue.restoreAllQueues();
        }

        logger.info('WildcatTTS: Initializing Twitch Helix Client...');
        await initializeHelixClient();

        // Load bot's access token into config for EventSub subscriptions
        logger.info('WildcatTTS: Loading bot access token...');
        const { loadBotAccessToken } = await import('./components/twitch/tokenManager.js');
        const tokenLoaded = await loadBotAccessToken();
        if (!tokenLoaded) {
            logger.warn('WildcatTTS: Bot access token not loaded. EventSub chat message subscriptions may fail.');
        }

        // Note: We rely on reactive 401 error handling in chatClient.js for token refresh
        // This allows the bot to shut down when idle to save costs, and tokens are
        // refreshed on-demand when they expire (following Twitch's recommended approach)

        logger.info('WildcatTTS: Initializing Command Processor for commands...');
        initializeCommandProcessor();

        logger.info('WildcatTTS: Initializing Chat Sender queue...');
        initializeChatSender();

        // Registered before the web server starts: the first browser source to
        // connect claims its channel, and the handover listener must already be
        // there to open the channel's inbox.
        wireChannelHandover({ onNotification: handleForwardedNotification });
        // A channel's spotlight buffer is only whole on its owner; drop it when the channel goes.
        wireSpotlightOwnership();
        const notePlayerFor = (channelName, present) =>
            notePlayer(getChannelIdFromName(channelName), channelName, present);

        // Start the Web Server early
        logger.info('WildcatTTS: Initializing Web Server for OBS audio...');
        const { server: webServerInstance, hasActiveClients } = initializeWebServer({
            onClientConnect: channelName => {
                ttsQueue.processQueue(channelName);
                notePlayerFor(channelName, true);
            },
            onChannelEmpty: channelName => notePlayerFor(channelName, false),
        });
        global.healthServer = webServerInstance;

        // Initialize Pub/Sub for cross-instance TTS communication
        logger.info('WildcatTTS: Initializing Pub/Sub for TTS message distribution...');
        await initializePubSub();

        // Subscribe to TTS events from Pub/Sub
        // All instances subscribe, but only process if they have active WebSocket clients
        logger.info('WildcatTTS: Setting up Pub/Sub subscriber for TTS events...');
        await subscribeTtsEvents(async (channelName, eventData, sharedSessionInfo) => {
            // This handler is called on ALL instances when a TTS event is published

            // optimization: Check if this instance has active clients for this channel BEFORE dedup/claiming
            // This prevents "idle" instances from claiming the event and then failing to play it
            if (!hasActiveClients(channelName)) {
                // If this is a shared session, check if ANY of the shared channels have clients on this instance
                let hasSharedClients = false;
                if (sharedSessionInfo && sharedSessionInfo.channels) {
                    hasSharedClients = sharedSessionInfo.channels.some(ch => hasActiveClients(ch));
                }

                if (!hasSharedClients) {
                    // Log at debug level to avoid noise in multi-instance setups
                    // logger.debug({ channel: channelName }, 'Skipping TTS event - no active WebSocket clients on this instance');
                    return;
                }
            }

            // The ttsQueue.enqueue will check if there are active WebSocket clients
            const logData = {
                channel: channelName,
                user: eventData.user,
                textPreview: eventData.text?.substring(0, 30)
            };

            if (sharedSessionInfo) {
                logData.sessionId = sharedSessionInfo.sessionId;
                logData.sharedChannels = sharedSessionInfo.channels;
                logger.debug(logData, `[SharedChat:${sharedSessionInfo.sessionId}] Received TTS event from Pub/Sub for shared session, processing locally`);
            } else {
                logger.debug(logData, 'Received TTS event from Pub/Sub, processing locally');
            }

            // Pub/Sub dedupe: local memory check
            if (isDuplicatePubSubEvent(channelName, eventData)) {
                logger.info({ channel: channelName, user: eventData.user, textPreview: eventData.text?.substring(0, 30) }, 'Skipping duplicate TTS enqueue (blocked by local cache)');
                return;
            }
            // Pub/Sub dedupe: cross-instance Firestore claim (authoritative)
            const claimed = await claimTtsEventGlobal(channelName, eventData);
            if (!claimed) {
                logger.info({ channel: channelName, user: eventData.user, textPreview: eventData.text?.substring(0, 30) }, 'Skipping duplicate TTS enqueue (blocked by global Firestore claim)');
                return;
            }
            await ttsQueue.enqueue(channelName, eventData, sharedSessionInfo);
        });
        logger.info('WildcatTTS: Pub/Sub subscriber ready');

        // Renews the leases of channels whose browser source is attached here,
        // and releases them once the source has been gone PLAYER_GRACE_MS.
        logger.info('WildcatTTS: Starting channel ownership...');
        await startChannelOwnership({
            getPlayerChannels: () => getChannelsWithClients()
                .map(channelName => ({ broadcasterId: getChannelIdFromName(channelName), channelName }))
                .filter(c => c.broadcasterId),
        });

        // Initialize YouTube Chat connections (connects to yt-chat-proxy for enabled channels)
        logger.info('WildcatTTS: Initializing YouTube Chat client...');
        await initializeYouTubeChat();
        logger.info('WildcatTTS: YouTube Chat client ready');

        // Functions to start/stop EventSub subsystem under leader election
        const startEventSubSubsystem = async () => {
            if (eventSubStartedByThisInstance) {
                logger.info('WildcatTTS: EventSub subsystem already started by this instance.');
                return;
            }

            logger.info('WildcatTTS: Starting EventSub subsystem (Subscription Management)...');

            // Sync channels on connect
            if (config.app.nodeEnv !== 'development') {
                await syncManagedChannelsWithEventSub();

                if (!channelChangeListener) {
                    logger.info('WildcatTTS: Setting up Firestore channel change listener.');
                    // AltStream channels are subscribed at the chat proxy the way
                    // Twitch channels are at EventSub: by the leader, from this
                    // listener, its first snapshot included. Loaded on first use.
                    channelChangeListener = listenForChannelChanges({
                        onAltStreamChanges: async (changes, opts) => {
                            const { syncAltStreamSubscriptions } = await import('./components/altstream/subscriptionSync.js');
                            await syncAltStreamSubscriptions(changes, opts);
                        },
                    });
                }
            } else {
                logger.info('WildcatTTS (DEV MODE): Skipping EventSub sync (assuming manual setup or ngrok).');
            }

            startChannelLanguageSync();

            eventSubStartedByThisInstance = true;
        };

        const stopEventSubSubsystem = async () => {
            if (!eventSubStartedByThisInstance) return;
            try {
                logger.info('WildcatTTS: Stopping EventSub subsystem');

                stopChannelLanguageSync();

                // Clean up channel listener first
                if (channelChangeListener) {
                    try { channelChangeListener(); } catch { /* ignore */ }
                    channelChangeListener = null;
                }

                logger.info('WildcatTTS: EventSub subsystem stopped successfully');
            } catch (e) {
                logger.warn({ err: e }, 'WildcatTTS: Error while stopping EventSub subsystem');
            }
            eventSubStartedByThisInstance = false;
        };

        // Start leader election to ensure only one active EventSub manager
        if (config.app.nodeEnv === 'development') {
            logger.info('WildcatTTS (DEV MODE): Skipping leader election, starting EventSub subsystem directly...');
            await startEventSubSubsystem();
        } else {
            leaderElection = createLeaderElection();
            await leaderElection.start({
                onStartedLeading: startEventSubSubsystem,
                onStoppedLeading: stopEventSubSubsystem,
            });
        }

        logger.info('WildcatTTS: Bot username loaded successfully.');

    } catch (error) {
        logger.fatal({ err: error, stack: error.stack }, 'WildcatTTS: Fatal error during initialization.');
        process.exit(1);
    }
}

// Graceful shutdown hooks
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (error) => {
    logger.fatal({ err: error, stack: error.stack }, 'WildcatTTS: Uncaught Exception!');
    gracefulShutdown('UNCAUGHT_EXCEPTION').catch(err => {
        logger.error({ err: err.stack }, 'WildcatTTS: Error during graceful shutdown from uncaught exception.');
        process.exit(1);
    });
    setTimeout(() => process.exit(1), 10000).unref();
});
process.on('unhandledRejection', (reason, promise) => {
    const errorReason = reason instanceof Error ? { message: reason.message, stack: reason.stack } : reason;
    logger.error({ reason: errorReason, promise }, 'WildcatTTS: Unhandled Rejection at Promise');
});

main();