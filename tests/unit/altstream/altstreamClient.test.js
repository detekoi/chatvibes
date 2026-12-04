// tests/unit/altstream/altstreamClient.test.js
// The AltStream REST client: the bot token from Firestore, the 500-character
// cap, 429 with Retry-After, tolerant list parsing, and no token in any log.

import { jest } from '@jest/globals';
import { createFakeFirestore } from '../../helpers/fakeFirestore.js';

const TOKEN = 'as_bot_0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY = 'as:3f1c2b7e-1d2a-4c5b-9e8f-0a1b2c3d4e5f';

let client;
let mockDb;
let request;
let logs;
let sleep;

beforeEach(async () => {
    jest.resetModules();
    mockDb = createFakeFirestore();
    request = jest.fn();
    logs = [];
    const log = level => (...args) => logs.push([level, ...args]);
    sleep = jest.fn().mockResolvedValue();

    jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
        default: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
    }));
    jest.unstable_mockModule('@google-cloud/firestore', () => ({ Firestore: jest.fn(() => mockDb) }));
    jest.unstable_mockModule('axios', () => ({ default: { request } }));
    jest.unstable_mockModule('../../../src/config/index.js', () => ({ default: { altstream: { apiBaseUrl: 'https://altstream.test' } } }));
    jest.unstable_mockModule('../../../src/lib/timeUtils.js', () => ({ sleep }));
    jest.unstable_mockModule('../../../src/lib/allowList.js', () => ({
        resolveToChannelId: jest.fn(name => (name === 'as:parfaitfair' ? KEY : null)),
    }));

    client = await import('../../../src/components/altstream/altstreamClient.js');
    client._resetAltStreamClient();
    mockDb._seed(`users/${KEY}/private/altstream`, { botToken: `${TOKEN}\n`, botName: 'WildcatTTS', tokenId: 't1' });
});

const ok = (status = 201, data = {}) => ({ status, data, headers: {} });

describe('sending chat', () => {
    it('posts the message with the channel bot token and the reply id', async () => {
        request.mockResolvedValue(ok(201));
        await expect(client.sendToChannel('#as:parfaitfair', 'hello', { replyToId: 'm1' })).resolves.toBe(true);
        expect(request).toHaveBeenCalledWith(expect.objectContaining({
            method: 'POST',
            url: 'https://altstream.test/api/v2/chat',
            data: { channel: 'parfaitfair', message: 'hello', replyToId: 'm1' },
            headers: { Authorization: `Bearer ${TOKEN}` },
            timeout: 10000,
        }));
    });

    it('caps a message at 500 characters', async () => {
        request.mockResolvedValue(ok(201));
        await client.sendChatMessage({ channelKey: KEY, login: 'parfaitfair', message: 'x'.repeat(800) });
        expect(request.mock.calls[0][0].data.message).toHaveLength(500);
    });

    it('sends nothing for a channel without a token, and logs that once', async () => {
        const other = 'as:no-token-channel';
        await expect(client.sendChatMessage({ channelKey: other, login: 'x', message: 'a' })).resolves.toBe(false);
        client.clearCredentialCache();
        await client.sendChatMessage({ channelKey: other, login: 'x', message: 'b' });
        expect(request).not.toHaveBeenCalled();
        expect(logs.filter(l => l[0] === 'warn' && String(l[2]).includes('No bot token'))).toHaveLength(1);
    });

    it('sends nothing for a channel it has no key for', async () => {
        await expect(client.sendToChannel('#as:stranger', 'hi')).resolves.toBe(false);
        expect(request).not.toHaveBeenCalled();
    });

    it('waits out a short Retry-After once, then succeeds', async () => {
        request
            .mockResolvedValueOnce({ status: 429, data: {}, headers: { 'retry-after': '2' } })
            .mockResolvedValueOnce(ok(201));
        await expect(client.sendChatMessage({ channelKey: KEY, login: 'parfaitfair', message: 'a' })).resolves.toBe(true);
        expect(sleep).toHaveBeenCalledWith(2000);
        expect(request).toHaveBeenCalledTimes(2);
    });

    it('does not wait out a long Retry-After, and fails fast until it passes', async () => {
        request.mockResolvedValue({ status: 429, data: {}, headers: { 'retry-after': '120' } });
        await expect(client.sendChatMessage({ channelKey: KEY, login: 'parfaitfair', message: 'a' })).resolves.toBe(false);
        await expect(client.sendChatMessage({ channelKey: KEY, login: 'parfaitfair', message: 'b' })).resolves.toBe(false);
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('never logs the token, even when the request throws', async () => {
        request.mockRejectedValue(Object.assign(new Error(`boom Bearer ${TOKEN}`), { config: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
        await client.sendChatMessage({ channelKey: KEY, login: 'parfaitfair', message: 'a' });
        expect(JSON.stringify(logs)).not.toContain(TOKEN);
    });
});

describe('lookups', () => {
    it('getUser reads the user and returns null for 404', async () => {
        request.mockResolvedValueOnce(ok(200, { id: 'uuid-1', displayName: 'Bob', channelName: 'Bob', pronouns: 'he/him', roles: { moderator: true } }));
        await expect(client.getUserInChannel('as:parfaitfair', 'bob')).resolves.toEqual({
            id: 'uuid-1', displayName: 'Bob', channelName: 'bob', pronouns: 'he/him', roles: { moderator: true },
        });
        expect(request.mock.calls[0][0].url).toBe('https://altstream.test/api/v2/users/bob');
        request.mockResolvedValueOnce({ status: 404, data: null, headers: {} });
        await expect(client.getUser(KEY, 'nobody')).resolves.toBeNull();
    });

    it('getUser throws a token-free error for a 401', async () => {
        request.mockResolvedValue({ status: 401, data: {}, headers: {} });
        await expect(client.getUser(KEY, 'bob')).rejects.toMatchObject({ code: 'unauthorized' });
    });

    it.each([
        [{ data: { rewards: [{ id: 5, title: 'Air Horn', cost: 3 }] } }],
        [{ data: [{ id: 5, name: 'Air Horn', cost: 3 }] }],
        [[{ id: '5', title: 'Air Horn', cost: 3 }]],
        [{ rewards: [{ id: 5, title: 'Air Horn', cost: 3 }, { title: 'no id' }, 'junk'] }],
    ])('listChannelRewards reads %j', async (body) => {
        request.mockResolvedValue(ok(200, body));
        await expect(client.listChannelRewards('parfaitfair')).resolves.toEqual([{ id: '5', title: 'Air Horn', cost: 3 }]);
        expect(request.mock.calls[0][0].headers).toBeUndefined();
    });

    it('getChannelEmotes reads names and image URLs, and caches them', async () => {
        request.mockResolvedValue(ok(200, { data: { emotes: [{ name: 'parfaitHype', url: 'https://altstream.online/e/1.png' }, { code: 'Wave', imageUrl: 'https://altstream.online/e/2.png' }, { name: 'has space' }] } }));
        const emotes = await client.getChannelEmotes('parfaitfair');
        expect(emotes).toEqual([
            { name: 'parfaitHype', url: 'https://altstream.online/e/1.png' },
            { name: 'Wave', url: 'https://altstream.online/e/2.png' },
        ]);
        await client.getChannelEmotes('parfaitfair');
        expect(request).toHaveBeenCalledTimes(1);
    });

    it('getChannelEmotes gives an empty list when AltStream fails', async () => {
        request.mockRejectedValue(new Error('down'));
        await expect(client.getChannelEmotes('parfaitfair')).resolves.toEqual([]);
    });
});

describe('redemptions', () => {
    it('settles a redemption with its numeric id', async () => {
        request.mockResolvedValue(ok(200));
        await expect(client.settleRedemption({ channelKey: KEY, login: 'parfaitfair', redemptionId: '42', action: 'refund' })).resolves.toBe(true);
        expect(request).toHaveBeenCalledWith(expect.objectContaining({
            method: 'PATCH',
            url: 'https://altstream.test/api/v2/rewards/redemptions',
            data: { channel: 'parfaitfair', id: 42, action: 'refund' },
        }));
    });

    it('lists unfulfilled redemptions', async () => {
        request.mockResolvedValue(ok(200, { data: [{ id: 42 }] }));
        await expect(client.listUnfulfilledRedemptions(KEY, 'parfaitfair')).resolves.toEqual([{ id: 42 }]);
        expect(request.mock.calls[0][0].params).toEqual({ channel: 'parfaitfair', status: 'unfulfilled' });
    });
});

describe('the bot credential', () => {
    it('is trimmed, with a lowercased bot name', async () => {
        await expect(client.getBotCredential(KEY)).resolves.toEqual({ botToken: TOKEN, botName: 'wildcattts' });
    });

    it('takes a raw AltStream id too', async () => {
        await expect(client.getBotCredential(KEY.slice(3))).resolves.toEqual(expect.objectContaining({ botToken: TOKEN }));
    });

    it('is null for a channel without one, or without a key', async () => {
        await expect(client.getBotCredential('as:someone-else')).resolves.toBeNull();
        await expect(client.getBotCredential(null)).resolves.toBeNull();
    });

    it('reads Retry-After as seconds or a date', () => {
        expect(client.retryAfterMs('3')).toBe(3000);
        expect(client.retryAfterMs(new Date(Date.now() + 4000).toUTCString(), Date.now())).toBeGreaterThan(2000);
        expect(client.retryAfterMs(undefined)).toBeNull();
    });
});
