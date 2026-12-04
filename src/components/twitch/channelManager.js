// src/components/twitch/channelManager.js
import { Firestore } from '@google-cloud/firestore';
import logger from '../../lib/logger.js';

import { updateAllowedChannels, addAllowedChannel, setChannelActive, removeAllowedChannel } from '../../lib/allowList.js';
import {
    PLATFORM_TWITCH,
    PLATFORM_ALTSTREAM,
    platformOf,
    withPlatform,
    isChannelDocKey,
} from '../../lib/platform.js';

// --- Firestore Client Initialization ---
let db = null; // Firestore database instance

// Collection name (must match the name used in chatsage-web-ui)
const MANAGED_CHANNELS_COLLECTION = 'managedChannels';

// Login names that were active as of the most recent full Firestore fetch, i.e.
// the set EventSub was subscribed for at startup. Null until the first fetch.
let lastFetchedActiveNames = null;

/**
 * How a managedChannels document names its channel in memory.
 *
 * A document without `platform` is a Twitch channel, exactly as before: its name
 * is the bare login and its key the `twitchUserId` field. An AltStream document
 * (`platform: 'altstream'`, keyed "as:<id>", with `platformUserId`) is named
 * "as:<login>" and keyed "as:<id>", so it never meets a Twitch channel of the same
 * name in the allow-list or anywhere downstream. `channelName` on the document is
 * the bare login on both platforms.
 *
 * Returns null for a document that names no channel, or one on a platform this bot
 * cannot run in: guessing Twitch there would hand its settings to the Twitch
 * channel of the same name.
 *
 * @param {string} docId
 * @param {object} data
 * @returns {{platform: string, name: string, key: string|null}|null}
 *   key: the channel's document key, or null when the document does not carry it
 *   (a legacy Twitch document without twitchUserId).
 */
export function managedChannelIdentity(docId, data) {
    if (!data || typeof data.channelName !== 'string') return null;
    const platform = data.platform === undefined || data.platform === null
        ? platformOf(docId)
        : data.platform;
    const login = data.channelName.toLowerCase();

    if (platform === PLATFORM_TWITCH) {
        if (platformOf(login) !== PLATFORM_TWITCH) return null;
        return { platform, name: login, key: data.twitchUserId || null };
    }
    if (platform === PLATFORM_ALTSTREAM) {
        const name = withPlatform(PLATFORM_ALTSTREAM, login);
        const fromField = data.platformUserId ? withPlatform(PLATFORM_ALTSTREAM, String(data.platformUserId)) : null;
        const fromDocId = platformOf(docId) === PLATFORM_ALTSTREAM && isChannelDocKey(docId) ? docId : null;
        return name ? { platform, name, key: fromField || fromDocId } : null;
    }
    return null;
}

/**
 * Custom error class for channel management operations.
 */
export class ChannelManagerError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = 'ChannelManagerError';
        this.cause = cause;
    }
}

/**
 * Initializes the Google Cloud Firestore client.
 * Relies on Application Default Credentials or GOOGLE_APPLICATION_CREDENTIALS environment variable.
 */
export async function initializeChannelManager() {
    logger.info("[ChannelManager] Initializing Google Cloud Firestore client for channel management...");
    try {
        // Create a new client
        db = new Firestore();

        logger.debug("[ChannelManager] Firestore client created, testing connection...");

        // Test connection by fetching a document
        const testQuery = db.collection(MANAGED_CHANNELS_COLLECTION).limit(1);
        logger.debug("[ChannelManager] Executing test query...");
        const result = await testQuery.get();

        logger.debug(`[ChannelManager] Test query successful. Found ${result.size} documents.`);
        logger.info("[ChannelManager] Google Cloud Firestore client initialized and connected.");
    } catch (error) {
        logger.fatal({
            err: error,
            message: error.message,
            code: error.code,
            stack: error.stack,
            projectId: process.env.GOOGLE_CLOUD_PROJECT || 'unknown'
        }, "[ChannelManager] CRITICAL: Failed to initialize Google Cloud Firestore for channel management.");

        // Log credential path if set
        const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
        if (credPath) {
            logger.fatal(`[ChannelManager] GOOGLE_APPLICATION_CREDENTIALS is set to: ${credPath}`);
        } else {
            logger.fatal("[ChannelManager] GOOGLE_APPLICATION_CREDENTIALS environment variable is not set.");
        }

        // Application cannot proceed without storage
        throw error;
    }
}

/**
 * Gets the Firestore database instance.
 * @returns {Firestore} Firestore DB instance.
 * @throws {Error} If storage is not initialized.
 */
function _getDb() {
    if (!db) {
        throw new Error("[ChannelManager] Storage not initialized. Call initializeChannelManager first.");
    }
    return db;
}

/**
 * Retrieves all active managed channels from Firestore, and refreshes the
 * allow-list cache from the whole collection along the way.
 *
 * The read is deliberately unfiltered: approval to use the service is the
 * document existing, not isActive, so a channel that has switched the bot off
 * still belongs on the allow-list. Only the returned list — the channels the
 * bot actually runs in — is narrowed to the active ones.
 *
 * @param {{platform?: string}} [opts] - platform: return only the channels of
 *   this platform (a PLATFORM_* constant). The allow-list is refreshed with every
 *   platform either way.
 * @returns {Promise<string[]>} Array of active in-memory channel names ("foo",
 *   or "as:foo" for AltStream).
 */
export async function getActiveManagedChannels({ platform } = {}) {
    const db = _getDb();
    logger.info("[ChannelManager] Fetching managed channels from Firestore...");

    try {
        const snapshot = await db.collection(MANAGED_CHANNELS_COLLECTION).get();

        const channels = [];
        snapshot.forEach(doc => {
            const data = doc.data();
            const identity = managedChannelIdentity(doc.id, data);
            if (identity) {
                channels.push({
                    name: identity.name,
                    twitchUserId: identity.key,
                    isActive: !!data.isActive,
                    platform: identity.platform,
                });
            } else if (data && typeof data.channelName === 'string') {
                logger.warn({ docId: doc.id, platform: data.platform }, `[ChannelManager] Document in managedChannels is on a platform this bot does not run on. Skipping.`);
            } else {
                logger.warn({ docId: doc.id }, `[ChannelManager] Document in managedChannels missing valid 'channelName'. Skipping.`);
            }
        });

        // Populate the allow-list cache from Firestore (the single source of truth)
        updateAllowedChannels(channels);

        const activeNames = channels.filter(ch => ch.isActive).map(ch => ch.name);
        const channelNames = platform
            ? channels.filter(ch => ch.isActive && ch.platform === platform).map(ch => ch.name)
            : activeNames;

        // Baseline for the listener's initial snapshot: these are the channels
        // startup subscribes to, so anything that differs by the time the
        // listener attaches was changed in between and still needs syncing.
        lastFetchedActiveNames = new Set(activeNames);

        logger.info(`[ChannelManager] Successfully fetched ${activeNames.length} active managed channels (${channels.length} approved).`);
        logger.debug(`[ChannelManager] Active channels: ${channelNames.join(', ')}`);

        return channelNames;
    } catch (error) {
        logger.error({ err: error }, "[ChannelManager] Error fetching active managed channels.");
        throw new ChannelManagerError("Failed to fetch active managed channels.", error);
    }
}

/**
 * Synchronizes the EventSub subscriptions with the active managed channels.
 * @returns {Promise<void>}
 */
export async function syncManagedChannelsWithEventSub() {
    try {
        // Import subscription manager
        const { subscribeAllManagedChannelsToTtsEvents } = await import('./twitchSubs.js');

        logger.info("[ChannelManager] Syncing managed channels with EventSub...");
        const results = await subscribeAllManagedChannelsToTtsEvents();

        logger.info({
            successful: results.successful.length,
            failed: results.failed.length,
            total: results.total
        }, `[ChannelManager] EventSub sync complete.`);

        if (results.failed.length > 0) {
            logger.warn({ failures: results.failed }, "[ChannelManager] Some EventSub subscriptions failed.");
        }
    } catch (error) {
        logger.error({ err: error }, "[ChannelManager] Error syncing managed channels with EventSub.");
        throw new ChannelManagerError("Failed to sync managed channels with EventSub.", error);
    }
}

/**
 * Picks out the initial-snapshot documents whose active state no longer matches
 * what the startup sync subscribed, so only those are synced with EventSub.
 * Returns nothing when no fetch has run — there is no baseline to compare with,
 * and re-syncing every channel would mean a Helix call per channel on boot.
 */
function changesMissedDuringStartup(changes) {
    if (!lastFetchedActiveNames) return [];
    return changes
        .filter(change => lastFetchedActiveNames.has(change.channelName.toLowerCase()) !== change.isActive)
        // Every initial-snapshot entry arrives as 'added', but these documents are
        // ones that changed after startup read them. Reporting them as such is what
        // lets a channel deactivated during the window be unsubscribed rather than
        // mistaken for a brand-new document that never had subscriptions.
        .map(change => ({ ...change, type: 'modified' }));
}

/**
 * The managedChannels changes in a snapshot, as plain records. channelName is
 * the in-memory name and twitchUserId the document key ("as:" forms for
 * AltStream; see managedChannelIdentity).
 */
function readChanges(snapshot) {
    const changes = [];
    snapshot.docChanges().forEach(change => {
        const channelData = change.doc.data();
        const identity = managedChannelIdentity(change.doc.id, channelData);
        if (identity) {
            changes.push({
                type: change.type,
                channelName: identity.name,
                isActive: !!channelData.isActive,
                twitchUserId: identity.platform === PLATFORM_TWITCH ? channelData.twitchUserId : identity.key,
                docId: change.doc.id,
                platform: identity.platform,
            });
        }
    });
    return changes;
}

/**
 * Applies managedChannels changes to the allow-list cache. Deactivating switches
 * the bot off but leaves the channel approved; only a deleted document revokes
 * approval.
 *
 * On the initial snapshot, only ever ADD. Every document is approved regardless
 * of isActive, but nothing is switched off: removals are unnecessary against a
 * freshly loaded cache and can be destructive when duplicate docs exist for the
 * same channel (a legacy name-keyed doc with isActive=false would clobber the
 * active one).
 */
function applyAllowListChanges(changes, isInitialSnapshot) {
    for (const change of changes) {
        if (isInitialSnapshot) {
            if (change.isActive) {
                setChannelActive(change.channelName, change.twitchUserId, true);
            } else {
                addAllowedChannel(change.channelName, change.twitchUserId);
            }
        } else if (change.type === 'removed') {
            // A doc keyed by ID but missing the field is still that ID's doc.
            // The key must be of the document's own platform: a Twitch document
            // keyed "as:…" (or the reverse) names no channel by its ID.
            const docIdIsKey = isChannelDocKey(change.docId) && platformOf(change.docId) === change.platform;
            const removedId = change.twitchUserId || (docIdIsKey ? change.docId : null);
            removeAllowedChannel(change.channelName, removedId);
        } else {
            setChannelActive(change.channelName, change.twitchUserId, change.isActive);
        }
    }
}

/**
 * Keeps this instance's allow-list cache current. Runs on every instance: the
 * leader's listenForChannelChanges does the same and also manages EventSub
 * subscriptions, but on its own it left every other instance with the list it
 * loaded at startup. There a channel switched on later was "inactive" (its
 * webhooks dropped, its browser source refused) and one switched off kept
 * speaking, until the instance restarted.
 * @returns {Function} Unsubscribe function
 */
export function listenForAllowListChanges() {
    const db = _getDb();
    let isInitialSnapshot = true;
    return db.collection(MANAGED_CHANNELS_COLLECTION).onSnapshot(snapshot => {
        applyAllowListChanges(readChanges(snapshot), isInitialSnapshot);
        isInitialSnapshot = false;
    }, error => {
        logger.error({ err: error }, '[ChannelManager] Allow-list listener error');
    });
}

/**
 * Sets up a listener for changes to the managedChannels collection.
 * @param {object} [options]
 * @param {(changes: Array<object>, opts: {initial: boolean}) => Promise<void>} [options.onAltStreamChanges]
 *   Called with the AltStream channels' changes, the first snapshot's included
 *   (initial: true), for what EventSub is to Twitch: the chat proxy subscriptions.
 * @returns {Function} Unsubscribe function to stop listening for changes
 */
export function listenForChannelChanges({ onAltStreamChanges } = {}) {
    const db = _getDb();
    let isInitialSnapshot = true;

    logger.info("[ChannelManager] Setting up listener for channel management changes...");

    const unsubscribe = db.collection(MANAGED_CHANNELS_COLLECTION)
        .onSnapshot(async snapshot => {
            const changes = readChanges(snapshot);
            const initial = isInitialSnapshot;

            // Update the caches in real-time.
            applyAllowListChanges(changes, isInitialSnapshot);

            const altStreamChanges = changes.filter(change => change.platform === PLATFORM_ALTSTREAM);
            if (onAltStreamChanges && altStreamChanges.length > 0) {
                // Not awaited: the proxy must not hold up the Twitch work below.
                Promise.resolve()
                    .then(() => onAltStreamChanges(altStreamChanges, { initial }))
                    .catch(error => logger.warn({ err: error }, "[ChannelManager] AltStream channel sync failed"));
            }
            let changesToSync = changes;
            if (isInitialSnapshot) {
                isInitialSnapshot = false;
                // syncManagedChannelsWithEventSub() already subscribed these during
                // startup, so nothing is normally synced here. The exception is a
                // channel switched on or off between that sync and this listener
                // attaching: no other event covers that window, and the channel would
                // stay wrongly subscribed — or wrongly silent — until the next restart.
                changesToSync = changesMissedDuringStartup(changes);
                logger.info(
                    `[ChannelManager] Initial snapshot: ${changes.length} channels loaded, ` +
                    `${changesToSync.length} changed since the startup sync`
                );
            }

            // EventSub and Helix know only Twitch channels. Every platform is on
            // the allow-list above; only Twitch channels are (un)subscribed here.
            changesToSync = changesToSync.filter(change => change.platform === PLATFORM_TWITCH);

            if (changesToSync.length > 0) {
                logger.info(`[ChannelManager] Detected ${changesToSync.length} channel management changes.`);

                const { subscribeChannelToTtsEvents } = await import('./twitchSubs.js');
                const { getUsersByLogin } = await import('./helixClient.js');

                for (const change of changesToSync) {
                    // A deleted document is a deactivation as far as Twitch is concerned,
                    // whatever isActive still said on it: leaving the subscriptions in
                    // place means webhooks the bot can only discard.
                    const shouldBeSubscribed = change.type !== 'removed' && change.isActive;

                    if (shouldBeSubscribed) {
                        // Subscribe to events
                        try {
                            let userId = change.twitchUserId;
                            if (!userId) {
                                const users = await getUsersByLogin([change.channelName]);
                                if (users && users.length > 0) {
                                    userId = users[0].id;
                                }
                            }

                            if (userId) {
                                logger.info({ channel: change.channelName }, "[ChannelManager] Subscribing channel to EventSub events");
                                await subscribeChannelToTtsEvents(userId);
                            } else {
                                logger.warn({ channel: change.channelName }, "[ChannelManager] Could not find user ID for channel - skipping subscription");
                            }
                        } catch (error) {
                            logger.error({ err: error, channel: change.channelName }, "[ChannelManager] Failed to subscribe channel to EventSub");
                        }
                    }
                    // Clean up EventSub subscriptions when channel becomes inactive
                    else if (change.type !== 'added') {
                        try {
                            const userId = change.twitchUserId;
                            if (userId) {
                                logger.info({ channel: change.channelName }, "[ChannelManager] Unsubscribing channel from EventSub events");
                                const { deleteChannelEventSubSubscriptions } = await import('./twitchSubs.js');
                                const result = await deleteChannelEventSubSubscriptions(userId);
                                logger.info({ channel: change.channelName, deleted: result.deleted, errors: result.errors }, "[ChannelManager] Completed EventSub cleanup for deactivated channel");
                            }
                        } catch (error) {
                            logger.error({ err: error, channel: change.channelName }, "[ChannelManager] Failed to unsubscribe channel from EventSub");
                        }
                    }
                }
            }
        }, error => {
            logger.error({ err: error }, "[ChannelManager] Error in channel changes listener.");
        });

    logger.info("[ChannelManager] Channel management listener set up successfully.");

    return unsubscribe;
}

/**
 * Gets a list of all channels (both active and inactive) from the managedChannels collection.
 * @param {{platform?: string}} [opts] - platform: only the channels of this platform.
 * @returns {Promise<Array<{channelName: string, platform: string, isActive: boolean, displayName: string}>>}
 *   channelName is the in-memory name ("as:foo" for AltStream).
 */
export async function getAllManagedChannels({ platform } = {}) {
    const db = _getDb();

    try {
        const snapshot = await db.collection(MANAGED_CHANNELS_COLLECTION).get();

        const channels = [];
        snapshot.forEach(doc => {
            const data = doc.data();
            const identity = managedChannelIdentity(doc.id, data);
            if (!identity || (platform && identity.platform !== platform)) return;
            channels.push({
                channelName: identity.name,
                platform: identity.platform,
                isActive: !!data.isActive,
                displayName: data.displayName || data.channelName,
                addedAt: data.addedAt ? data.addedAt.toDate() : null,
                lastStatusChange: data.lastStatusChange ? data.lastStatusChange.toDate() : null
            });
        });

        logger.debug(`[ChannelManager] Retrieved ${channels.length} managed channels.`);
        return channels;
    } catch (error) {
        logger.error({ err: error }, "[ChannelManager] Error fetching all managed channels.");
        throw new ChannelManagerError("Failed to fetch all managed channels.", error);
    }
}

// OBS token change listener removed: web UI writes obsSocketSecretName directly to ttsChannelConfigs.

/**
 * Local development only: put the TWITCH_CHANNELS channels in the allow-list.
 * An empty allow-list permits every channel, and the development mode relies on
 * that. The first AltStream test channel fills the list, so the Twitch test
 * channels must be in it too. A channel with a managedChannels document is
 * registered with its Twitch user ID; one without is registered by name only.
 * @param {string[]} logins - Twitch logins.
 */
export async function activateDevTwitchChannels(logins) {
    const wanted = [...new Set((logins || []).map(l => String(l).trim().toLowerCase()).filter(Boolean))];
    const ids = new Map();
    // Firestore permits 30 values in one "in" filter.
    for (let i = 0; i < wanted.length; i += 30) {
        try {
            const snapshot = await _getDb().collection(MANAGED_CHANNELS_COLLECTION)
                .where('channelName', 'in', wanted.slice(i, i + 30)).get();
            snapshot.forEach(doc => {
                const data = doc.data() || {};
                if (platformOf(doc.id) !== PLATFORM_TWITCH) return;
                const login = String(data.channelName || '').trim().toLowerCase();
                const id = data.twitchUserId || (/^\d+$/.test(doc.id) ? doc.id : null);
                if (login && id) ids.set(login, String(id));
            });
        } catch (err) {
            logger.warn({ err: err.message }, '[Dev] Could not read the Twitch test channels; they are allowed by name only');
        }
    }
    for (const login of wanted) setChannelActive(login, ids.get(login) || null, true);
}

/**
 * Local development only: switch on AltStream channels named in ALTSTREAM_CHANNELS.
 * Their managedChannels documents stay isActive:false, so the deployed bot ignores them.
 * Only the named channels are read into the allow-list.
 * @param {string[]} logins - Bare AltStream logins.
 * @returns {Promise<string[]>} The in-memory names that were switched on.
 */
export async function activateDevAltStreamChannels(logins) {
    const wanted = new Set((logins || []).map(l => String(l).trim().toLowerCase()).filter(Boolean));
    if (wanted.size === 0) return [];
    const snapshot = await _getDb().collection(MANAGED_CHANNELS_COLLECTION)
        .where('platform', '==', PLATFORM_ALTSTREAM).get();
    const switchedOn = [];
    snapshot.forEach(doc => {
        const data = doc.data() || {};
        const login = String(data.channelName || '').trim().toLowerCase();
        if (!wanted.has(login)) return;
        const name = withPlatform(PLATFORM_ALTSTREAM, login);
        setChannelActive(name, doc.id, true);
        switchedOn.push(name);
    });
    for (const login of wanted) {
        if (!switchedOn.includes(withPlatform(PLATFORM_ALTSTREAM, login))) {
            logger.warn({ login }, '[Dev] AltStream channel has no managedChannels document, skipping');
        }
    }
    return switchedOn;
}
