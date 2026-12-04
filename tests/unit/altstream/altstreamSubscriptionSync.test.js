// tests/unit/altstream/altstreamSubscriptionSync.test.js
// The chat proxy subscriptions follow the managedChannels changes: PUT with the
// channel's bot token for an active AltStream channel, DELETE when it is switched
// off or removed, nothing for Twitch, and one warning when not configured.

import { jest } from '@jest/globals';

const TOKEN = 'as_bot_secret_token_value';
const mockConfig = { altstream: { proxyUrl: 'https://proxy.test', proxyAdminSecret: 'admin-secret' } };
let request;
let getBotCredential;
let warn;
let sync;

beforeEach(async () => {
    jest.resetModules();
    request = jest.fn().mockResolvedValue({ status: 204 });
    getBotCredential = jest.fn().mockResolvedValue({ botToken: TOKEN, botName: 'bot' });
    warn = jest.fn();
    mockConfig.altstream = { proxyUrl: 'https://proxy.test', proxyAdminSecret: 'admin-secret' };
    jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
        default: { debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() },
    }));
    jest.unstable_mockModule('axios', () => ({ default: { request } }));
    jest.unstable_mockModule('../../../src/config/index.js', () => ({ default: mockConfig }));
    jest.unstable_mockModule('../../../src/components/altstream/altstreamClient.js', () => ({ getBotCredential }));
    sync = await import('../../../src/components/altstream/subscriptionSync.js');
});

const change = (over = {}) => ({ type: 'added', channelName: 'as:parfaitfair', isActive: true, twitchUserId: 'as:usr-1', platform: 'altstream', ...over });

it('subscribes every active AltStream channel on the first snapshot, with its token', async () => {
    await sync.syncAltStreamSubscriptions([change(), change({ channelName: 'as:off', isActive: false, twitchUserId: 'as:usr-2' })], { initial: true });
    expect(getBotCredential).toHaveBeenCalledWith('as:usr-1');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'PUT',
        url: 'https://proxy.test/altstream/subscriptions/tts/parfaitfair',
        headers: { 'X-Wildcat-Admin-Secret': 'admin-secret' },
        data: { botToken: TOKEN },
        timeout: 10000,
    }));
});

it('removes the subscription of a channel switched off or deleted', async () => {
    await sync.syncAltStreamSubscriptions([
        change({ type: 'modified', isActive: false }),
        change({ type: 'removed', channelName: 'as:gone', isActive: true }),
    ]);
    expect(request.mock.calls.map(c => [c[0].method, c[0].url])).toEqual([
        ['DELETE', 'https://proxy.test/altstream/subscriptions/tts/parfaitfair'],
        ['DELETE', 'https://proxy.test/altstream/subscriptions/tts/gone'],
    ]);
});

it('ignores Twitch channels', async () => {
    await sync.syncAltStreamSubscriptions([change({ platform: 'twitch', channelName: 'parfaitfair', twitchUserId: '1' })]);
    expect(request).not.toHaveBeenCalled();
});

it('skips a channel without a stored token', async () => {
    getBotCredential.mockResolvedValue(null);
    await sync.syncAltStreamSubscriptions([change()]);
    expect(request).not.toHaveBeenCalled();
});

it('does nothing, with one warning, when the proxy is not configured', async () => {
    mockConfig.altstream = { proxyUrl: null, proxyAdminSecret: null };
    await sync.syncAltStreamSubscriptions([change()]);
    await sync.syncAltStreamSubscriptions([change({ type: 'modified', isActive: false })]);
    expect(request).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
});

it('is best effort: a failing proxy is logged without the token, and the rest goes on', async () => {
    request.mockRejectedValueOnce(new Error(`network ${TOKEN}`)).mockResolvedValueOnce({ status: 500 });
    await sync.syncAltStreamSubscriptions([change(), change({ channelName: 'as:two', twitchUserId: 'as:usr-2' })]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
});
