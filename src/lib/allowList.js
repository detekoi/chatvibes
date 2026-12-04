// src/lib/allowList.js
// In-memory cache populated from Firestore managedChannels collection.
// Firestore is the single source of truth for which channels are allowed.
//
// Two separate questions are answered here, and they are deliberately not the
// same one:
//
//   isChannelAllowed() — is this channel approved to use the service at all?
//     True for every managedChannels document, active or not. Approval is
//     granted by the document existing (the web UI's /api/bot/add refuses to
//     activate a channel whose document an admin has not created first).
//
//   isChannelActive()  — is the bot currently switched on for this channel?
//     True only while isActive is set on the document.
//
// Deactivating the bot from the dashboard clears isActive but keeps the
// document, so a channel that stops using the bot stays approved: its overlay
// and its dashboard keep working, and turning the bot back on needs no
// re-approval. Gate anything that speaks or reacts in a channel on
// isChannelActive; gate anything that merely belongs to the channel owner
// (overlay socket, settings API) on isChannelAllowed.
//
// Channels of every platform share these sets. They stay apart through their
// spelling (src/lib/platform.js): a Twitch channel is held under its bare login
// and numeric ID, an AltStream channel under "as:<login>" and "as:<id>". The
// caller (channelManager) builds those forms; nothing here adds or removes a
// prefix, so the Twitch channel "foo" and the AltStream channel "as:foo" can never
// match each other.

import { PLATFORM_ALTSTREAM, platformOf, isTwitchId } from './platform.js';

// Approved channels, indexed by broadcaster ID where one is known and by login
// name always — legacy documents predate twitchUserId and carry only a name.
const allowedBroadcasterIds = new Set();
const allowedChannelNames = new Set();

// The subset of the above whose bot is currently switched on.
const activeBroadcasterIds = new Set();
const activeChannelNames = new Set();

// Channel login name (lowercase) → Twitch User ID mapping for transparent lookups
const channelNameToIdMap = new Map();

// Twitch User ID → Channel login name (lowercase) reverse mapping
const channelIdToNameMap = new Map();

/**
 * True while no channel data has been loaded yet. Callers treat this as a
 * startup grace period and allow everything, rather than rejecting real traffic
 * in the window before the first Firestore read completes.
 *
 * Keyed on the approved sets, not the active ones: no channels being active is
 * a legitimate loaded state, whereas no channels being approved is not.
 */
function nothingLoaded() {
    return allowedBroadcasterIds.size === 0 && allowedChannelNames.size === 0;
}

/**
 * Both forms of an identifier are indexed directly, so a lookup needs no
 * name → ID resolution step: register() adds a channel's login name to the name
 * set whenever it adds its ID to the ID set, and every removal path takes both
 * out together.
 */
function matches(identifier, ids, names) {
    const normalized = String(identifier).trim();

    // Direct match against broadcaster IDs
    if (ids.has(normalized)) return true;

    return names.has(normalized.toLowerCase());
}

/**
 * Returns true if the broadcaster is approved to use the bot, whether or not
 * the bot is currently switched on for them.
 * Accepts a document key (a Twitch User ID, or "as:<id>") or a channel name
 * ("foo", or "as:foo" for AltStream).
 * If no channels have been loaded yet, allows all (startup grace period).
 */
export function isChannelAllowed(identifier) {
  if (!identifier) return false;
  if (nothingLoaded()) return true;
  return matches(identifier, allowedBroadcasterIds, allowedChannelNames);
}

/**
 * Returns true if the bot is currently switched on for this broadcaster
 * (managedChannels.isActive). Accepts a document key or a channel name.
 * If no channels have been loaded yet, allows all (startup grace period).
 */
export function isChannelActive(identifier) {
  if (!identifier) return false;
  if (nothingLoaded()) return true;
  return matches(identifier, activeBroadcasterIds, activeChannelNames);
}

/**
 * Gets the Twitch User ID for a given channel login name from the cache.
 * Returns undefined if the channel is not known.
 * @param {string} channelName
 * @returns {string|undefined}
 */
export function getChannelIdFromName(channelName) {
  if (!channelName) return undefined;
  return channelNameToIdMap.get(String(channelName).trim().toLowerCase());
}

/**
 * Gets the channel login name for a given Twitch User ID from the cache.
 * Returns undefined if the ID is not known.
 * @param {string} twitchUserId
 * @returns {string|undefined}
 */
export function getChannelNameFromId(twitchUserId) {
  if (!twitchUserId) return undefined;
  return channelIdToNameMap.get(String(twitchUserId));
}

/**
 * Resolves a channel identifier — login name or document key (a numeric Twitch
 * User ID, or "as:<id>" for AltStream) — to the lowercase in-memory channel name
 * ("foo", or "as:foo" for AltStream).
 *
 * The two forms both circulate: Twitch handlers carry the login, while the YouTube
 * chat client carries the broadcaster ID. Anything keying a map on a raw identifier
 * must funnel it through here first, or the same channel ends up under two keys.
 * Falls back to the lowercased input when the ID is not in the allow-list cache.
 *
 * A Twitch ID is recognised by its shape (digits). An AltStream ID and an AltStream
 * name can have the same shape, so an "as:" value is looked up as an ID first and
 * taken as a name when no channel has that ID.
 *
 * @param {string} identifier
 * @returns {string}
 */
export function resolveToChannelName(identifier) {
  const lower = String(identifier).toLowerCase();
  if (platformOf(identifier) === PLATFORM_ALTSTREAM) {
    return getChannelNameFromId(identifier) || lower;
  }
  if (isTwitchId(lower)) {
    return getChannelNameFromId(identifier) || lower;
  }
  return lower;
}

/**
 * Resolves a channel identifier — login name or document key — to the channel's
 * document key (`ttsChannelConfigs/<key>` and every other channel-scoped
 * collection). A Twitch ID resolves to itself whether or not it is known, as it
 * always has. A login, or an AltStream value the allow-list does not know, resolves
 * to null — never to itself, which would read or create a document under a key
 * nothing else uses.
 * @param {string} identifier
 * @returns {string|null}
 */
export function resolveToChannelId(identifier) {
  if (!identifier) return null;
  if (platformOf(identifier) === PLATFORM_ALTSTREAM) {
    const value = String(identifier).trim();
    if (channelIdToNameMap.has(value)) return value;
    return getChannelIdFromName(value) || null;
  }
  if (isTwitchId(identifier)) return String(identifier);
  return getChannelIdFromName(identifier) || null;
}

/**
 * Every channel whose bot is switched on and whose broadcaster ID is known, as
 * `{ broadcasterId, channelName }`, optionally only those of one platform.
 *
 * Legacy documents predate `twitchUserId` and carry only a name, so they are
 * skipped rather than reported with a null ID: the only caller is the Helix
 * language sync, which has nothing to query without an ID.
 *
 * @param {{platform?: string}} [opts] - platform: a PLATFORM_* constant from
 *   src/lib/platform.js; omit for every platform.
 */
export function getActiveChannels({ platform } = {}) {
  const out = [];
  for (const id of activeBroadcasterIds) {
    if (platform && platformOf(id) !== platform) continue;
    const channelName = channelIdToNameMap.get(id);
    if (channelName) out.push({ broadcasterId: id, channelName });
  }
  return out;
}

/**
 * Drop a login name this broadcaster ID no longer goes by. A rename arrives as
 * a modified document carrying the same ID and a new channelName; without this
 * the old name would stay allowed and active for the life of the process, and
 * whoever claims the freed handle next would inherit that access.
 */
function forgetPreviousName(id, currentName) {
  const previousName = channelIdToNameMap.get(id);
  if (!previousName || previousName === currentName) return;

  allowedChannelNames.delete(previousName);
  activeChannelNames.delete(previousName);
  channelNameToIdMap.delete(previousName);
}

function register({ name, twitchUserId, isActive }) {
  // Callers that predate the approved/active split only ever passed active
  // channels, so an absent flag means active.
  const active = isActive !== false;
  const id = twitchUserId ? String(twitchUserId) : null;
  const lower = name ? String(name).trim().toLowerCase() : null;

  if (!id && !lower) return;

  if (id) {
    allowedBroadcasterIds.add(id);
    if (active) activeBroadcasterIds.add(id);
  }
  if (lower) {
    allowedChannelNames.add(lower);
    if (active) activeChannelNames.add(lower);
  }
  if (id && lower) {
    forgetPreviousName(id, lower);
    channelNameToIdMap.set(lower, id);
    channelIdToNameMap.set(id, lower);
  }
}

/**
 * Bulk-update the caches from Firestore managedChannels data. Pass every
 * document, inactive ones included — they stay approved.
 * Called by channelManager after loading managed channels.
 * @param {Array<{name: string, twitchUserId: string|null, isActive?: boolean}>} channels
 */
export function updateAllowedChannels(channels) {
  allowedBroadcasterIds.clear();
  allowedChannelNames.clear();
  activeBroadcasterIds.clear();
  activeChannelNames.clear();
  channelNameToIdMap.clear();
  channelIdToNameMap.clear();
  for (const ch of channels) {
    register(ch);
  }
}

/**
 * Register a single channel as approved, without changing whether its bot is
 * switched on. Used by channelManager's real-time listener.
 */
export function addAllowedChannel(channelName, twitchUserId) {
  register({ name: channelName, twitchUserId, isActive: false });
}

/**
 * Switch a channel's bot on or off in the cache. Approval is untouched either
 * way — a deactivated channel remains on the allow-list.
 */
export function setChannelActive(channelName, twitchUserId, active) {
  register({ name: channelName, twitchUserId, isActive: !!active });
  if (active) return;

  const id = twitchUserId ? String(twitchUserId) : null;
  const lower = channelName ? String(channelName).trim().toLowerCase() : null;

  if (id) activeBroadcasterIds.delete(id);
  if (lower) activeChannelNames.delete(lower);
}

/**
 * Remove a channel from every cache. This revokes approval, so it is only for
 * a managedChannels document that has actually been deleted — deactivating the
 * bot calls setChannelActive instead.
 *
 * Given an ID, the mapped login name goes too, so a rename cannot leave the old
 * name approved. Given only a name, the document being deleted had no
 * twitchUserId — a legacy login-keyed doc — and such a doc never registers a
 * name → ID mapping. A mapping found for that name therefore belongs to another,
 * still-live document for the same channel, so the channel is left alone.
 */
export function removeAllowedChannel(channelName, twitchUserId) {
  const names = new Set();
  const ids = new Set();

  if (twitchUserId) {
    ids.add(String(twitchUserId));
  } else if (channelName) {
    const lower = String(channelName).trim().toLowerCase();
    if (channelNameToIdMap.has(lower)) return;
    names.add(lower);
  }
  for (const id of ids) {
    const mappedName = channelIdToNameMap.get(id);
    if (mappedName) names.add(mappedName);
  }
  if (twitchUserId && channelName) {
    names.add(String(channelName).trim().toLowerCase());
  }

  for (const id of ids) {
    allowedBroadcasterIds.delete(id);
    activeBroadcasterIds.delete(id);
    channelIdToNameMap.delete(id);
  }
  for (const name of names) {
    allowedChannelNames.delete(name);
    activeChannelNames.delete(name);
    channelNameToIdMap.delete(name);
  }
}
