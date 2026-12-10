// src/components/twitch/broadcasterToken.js
// The broadcaster's own OAuth token, for Helix calls an app token cannot make.
//
// Managing channel point rewards and their redemptions needs a *user* token
// carrying channel:manage:redemptions, granted when the streamer signed in to
// the dashboard. The dashboard stores it in Firestore; this reads it back.
//
// A Twitch user token lives about four hours. The bot refreshes it here, the
// same way the dashboard does (getValidTwitchTokenForUser in chatvibes-web-ui,
// functions/src/services/twitch.ts), and writes the same fields, so the two
// stay in step. Without the refresh, the bot could settle a redemption only
// in the hours after the streamer last opened the dashboard.
import axios from 'axios';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import logger from '../../lib/logger.js';
import { getClientId, getClientSecret } from './tokenManager.js';

const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
// A token this close to its end is refreshed before use.
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

let _firestoreDb = null;
function getDb() {
    if (!_firestoreDb) _firestoreDb = new Firestore();
    return _firestoreDb;
}

// One refresh per broadcaster at a time in this process.
const refreshesInFlight = new Map();

function toDate(value) {
    if (!value) return null;
    if (typeof value.toDate === 'function') return value.toDate();
    return value instanceof Date ? value : null;
}

function oauthRef(db, broadcasterId) {
    return db.collection('users').doc(broadcasterId).collection('private').doc('oauth');
}

/**
 * Trade the refresh token for a new access token and store both.
 * @returns {Promise<string|null>} The new access token, or null when the refresh failed.
 */
async function refreshBroadcasterToken(db, broadcasterId, channelLogin, refreshToken) {
    const params = new URLSearchParams();
    params.append('client_id', await getClientId());
    params.append('client_secret', await getClientSecret());
    params.append('grant_type', 'refresh_token');
    params.append('refresh_token', refreshToken);

    let data;
    try {
        const response = await axios.post(TWITCH_TOKEN_URL, params, {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000,
        });
        data = response.data;
    } catch (error) {
        const httpStatus = error.response?.status;
        // Only a refusal of the refresh token itself means that the streamer
        // must sign in again. A timeout or a Twitch outage does not.
        if (httpStatus !== 400 && httpStatus !== 401) {
            logger.warn({ channelLogin, httpStatus, error: error.message }, 'Could not refresh the broadcaster token - will try again on the next call');
            return null;
        }
        // Another process (the dashboard, or another instance) can refresh at
        // the same moment. If the stored refresh token changed, use its result.
        const current = (await oauthRef(db, broadcasterId).get()).data() || {};
        if (current.twitchRefreshToken && current.twitchRefreshToken !== refreshToken && current.twitchAccessToken) {
            logger.info({ channelLogin }, 'Broadcaster token was refreshed by another process - using it');
            return current.twitchAccessToken.trim();
        }
        const reason = error.response?.data?.message || error.message;
        logger.warn({ channelLogin, httpStatus, reason }, 'Twitch refused the broadcaster refresh token - the streamer must sign in to the dashboard again');
        await db.collection('managedChannels').doc(broadcasterId).update({
            needsTwitchReAuth: true,
            lastTokenError: `Token refresh refused: ${reason}`,
            lastTokenErrorAt: new Date(),
        });
        return null;
    }

    const newAccessToken = data?.access_token;
    if (!newAccessToken) {
        logger.warn({ channelLogin }, 'Twitch did not return an access token on refresh');
        return null;
    }

    await oauthRef(db, broadcasterId).set({
        twitchAccessToken: newAccessToken,
        // Twitch can return a new refresh token. Keep the old one if it does not.
        twitchRefreshToken: data.refresh_token || refreshToken,
        updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    await db.collection('managedChannels').doc(broadcasterId).update({
        twitchAccessTokenExpiresAt: new Date(Date.now() + (Number(data.expires_in) || 0) * 1000),
        lastTokenError: null,
        lastTokenErrorAt: null,
    });
    logger.info({ channelLogin }, 'Refreshed the broadcaster access token');
    return newAccessToken.trim();
}

/**
 * @param {string} broadcasterId Twitch user ID of the channel owner.
 * @param {string} channelLogin For logging only.
 * @param {object} [options]
 * @param {boolean} [options.forceRefresh=false] Refresh even if the stored token
 *     does not look expired. For a caller that got a 401 from Helix.
 * @returns {Promise<string|null>} The access token, or null when none is usable.
 */
export async function getBroadcasterAccessToken(broadcasterId, channelLogin, { forceRefresh = false } = {}) {
    try {
        const db = getDb();

        // Get user document from managedChannels collection (keyed by broadcaster ID)
        const userDoc = await db.collection('managedChannels').doc(broadcasterId).get();

        if (!userDoc.exists) {
            logger.warn({ broadcasterId }, 'Broadcaster not found in managedChannels - cannot get user token');
            return null;
        }

        const { needsTwitchReAuth, twitchAccessTokenExpiresAt } = userDoc.data();
        if (needsTwitchReAuth) {
            logger.warn({ broadcasterId }, 'Broadcaster needs to re-authenticate - cannot use user token');
            return null;
        }

        // The tokens live in Firestore (migrated from Secret Manager)
        const oauthDoc = await oauthRef(db, broadcasterId).get();

        if (!oauthDoc.exists) {
            logger.warn({ channelLogin, twitchUserId: broadcasterId }, 'Broadcaster OAuth tokens not found in Firestore');
            return null;
        }

        const { twitchAccessToken: accessToken, twitchRefreshToken: refreshToken } = oauthDoc.data() || {};
        const expiresAt = toDate(twitchAccessTokenExpiresAt);
        const stillValid = Boolean(accessToken) && expiresAt && expiresAt.getTime() - Date.now() > EXPIRY_BUFFER_MS;

        if (stillValid && !forceRefresh) {
            logger.debug({ channelLogin }, 'Retrieved broadcaster access token from Firestore');
            return accessToken.trim();
        }

        if (!refreshToken) {
            // Nothing to refresh with. The stored token may still work when its
            // expiry was never recorded, so hand it out unless Helix refused it.
            if (accessToken && !forceRefresh) return accessToken.trim();
            logger.warn({ channelLogin, twitchUserId: broadcasterId }, 'Broadcaster OAuth doc has no usable token');
            return null;
        }

        let refresh = refreshesInFlight.get(broadcasterId);
        if (!refresh) {
            refresh = refreshBroadcasterToken(db, broadcasterId, channelLogin, refreshToken)
                .finally(() => refreshesInFlight.delete(broadcasterId));
            refreshesInFlight.set(broadcasterId, refresh);
        }
        return await refresh;
    } catch (error) {
        logger.error({ err: error, channelLogin }, 'Error getting broadcaster access token');
        return null;
    }
}
