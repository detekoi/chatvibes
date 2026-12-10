// tests/unit/broadcasterToken.test.js
// The broadcaster's user token. A Twitch user token lives about four hours, so
// the bot must refresh it, or it can settle a redemption only shortly after
// the streamer opened the dashboard.

import { jest } from '@jest/globals';
import { createFakeFirestore } from '../helpers/fakeFirestore.js';

describe('getBroadcasterAccessToken', () => {
    let db;
    let post;
    let getBroadcasterAccessToken;

    const HOUR = 60 * 60 * 1000;
    const inFuture = ms => new Date(Date.now() + ms);
    const unauthorized = status => Object.assign(new Error('refused'), { response: { status, data: { message: 'Invalid refresh token' } } });

    function seed({ channel = {}, oauth = { twitchAccessToken: 'stored-access', twitchRefreshToken: 'stored-refresh' } } = {}) {
        db._seed('managedChannels/111', { channelName: 'chan', twitchAccessTokenExpiresAt: inFuture(2 * HOUR), ...channel });
        if (oauth) db._seed('users/111/private/oauth', oauth);
    }

    beforeEach(async () => {
        jest.resetModules();
        db = createFakeFirestore();
        post = jest.fn().mockResolvedValue({ data: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 14400 } });

        jest.unstable_mockModule('axios', () => ({ default: { post } }));
        jest.unstable_mockModule('@google-cloud/firestore', () => ({
            Firestore: jest.fn(() => db),
            FieldValue: { serverTimestamp: () => 'server-time' },
        }));
        jest.unstable_mockModule('../../src/components/twitch/tokenManager.js', () => ({
            getClientId: jest.fn().mockResolvedValue('client-id'),
            getClientSecret: jest.fn().mockResolvedValue('client-secret'),
        }));
        jest.unstable_mockModule('../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));

        ({ getBroadcasterAccessToken } = await import('../../src/components/twitch/broadcasterToken.js'));
    });

    it('returns the stored token while it is valid, without a call to Twitch', async () => {
        seed();
        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBe('stored-access');
        expect(post).not.toHaveBeenCalled();
    });

    it('refreshes an expired token and stores the same fields the dashboard stores', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(-HOUR), lastTokenError: 'old' } });

        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBe('new-access');

        const [url, params] = post.mock.calls[0];
        expect(url).toBe('https://id.twitch.tv/oauth2/token');
        expect(Object.fromEntries(params)).toEqual({
            client_id: 'client-id', client_secret: 'client-secret', grant_type: 'refresh_token', refresh_token: 'stored-refresh',
        });
        expect(db._read('users/111/private/oauth')).toMatchObject({ twitchAccessToken: 'new-access', twitchRefreshToken: 'new-refresh' });
        const channel = db._read('managedChannels/111');
        expect(channel.twitchAccessTokenExpiresAt.getTime()).toBeGreaterThan(Date.now() + 3 * HOUR);
        expect(channel.lastTokenError).toBeNull();
    });

    it('refreshes a token that is inside the five minute buffer', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(60 * 1000) } });
        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBe('new-access');
    });

    it('refreshes a token that looks valid when the caller got a 401', async () => {
        seed();
        await expect(getBroadcasterAccessToken('111', 'chan', { forceRefresh: true })).resolves.toBe('new-access');
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('keeps the old refresh token when Twitch returns none', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(-HOUR) } });
        post.mockResolvedValue({ data: { access_token: 'new-access', expires_in: 14400 } });

        await getBroadcasterAccessToken('111', 'chan');
        expect(db._read('users/111/private/oauth').twitchRefreshToken).toBe('stored-refresh');
    });

    it('makes one refresh for calls that arrive together', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(-HOUR) } });

        const tokens = await Promise.all([getBroadcasterAccessToken('111', 'chan'), getBroadcasterAccessToken('111', 'chan')]);
        expect(tokens).toEqual(['new-access', 'new-access']);
        expect(post).toHaveBeenCalledTimes(1);
    });

    it.each([400, 401])('marks the channel for a new sign-in when Twitch refuses the refresh token (%i)', async (status) => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(-HOUR) } });
        post.mockRejectedValue(unauthorized(status));

        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBeNull();
        expect(db._read('managedChannels/111')).toMatchObject({ needsTwitchReAuth: true });
    });

    it('does not mark the channel on a timeout or a Twitch outage', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(-HOUR) } });
        post.mockRejectedValue(Object.assign(new Error('timeout'), { response: { status: 503 } }));

        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBeNull();
        expect(db._read('managedChannels/111').needsTwitchReAuth).toBeUndefined();
    });

    it('uses the token of another process that refreshed at the same moment', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: inFuture(-HOUR) } });
        post.mockImplementation(async () => {
            db._seed('users/111/private/oauth', { twitchAccessToken: 'their-access', twitchRefreshToken: 'their-refresh' });
            throw unauthorized(400);
        });

        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBe('their-access');
        expect(db._read('managedChannels/111').needsTwitchReAuth).toBeUndefined();
    });

    it('returns null for a channel that must sign in again, without a call to Twitch', async () => {
        seed({ channel: { needsTwitchReAuth: true } });
        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBeNull();
        expect(post).not.toHaveBeenCalled();
    });

    it('hands out a stored token with no recorded expiry when there is no refresh token', async () => {
        seed({ channel: { twitchAccessTokenExpiresAt: null }, oauth: { twitchAccessToken: 'stored-access' } });
        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBe('stored-access');
        await expect(getBroadcasterAccessToken('111', 'chan', { forceRefresh: true })).resolves.toBeNull();
    });

    it('returns null for an unknown channel or a channel without tokens', async () => {
        await expect(getBroadcasterAccessToken('999', 'nobody')).resolves.toBeNull();
        seed({ oauth: null });
        await expect(getBroadcasterAccessToken('111', 'chan')).resolves.toBeNull();
    });
});
