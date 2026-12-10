// tests/unit/altstream/altstreamEvents.test.js
// AltStream moderation, announcements and rewards. Only message and reply were
// seen live; every other shape here is from the documentation, so the readers
// must take a missing or renamed field without throwing.

import { jest } from '@jest/globals';
import { CHANNEL_NAME, CHANNEL_KEY, CHANNEL_LOGIN, VIEWER_ID } from '../../fixtures/altstreamEvents.js';

const channel = { channelName: CHANNEL_NAME, channelKey: CHANNEL_KEY, login: CHANNEL_LOGIN };
const baseConfig = {
    engineEnabled: true, speakEvents: true, emoteMode: 'read', ignoredUserIds: {}, mutedRewardIds: {},
    channelPoints: { enabled: true, skipQueue: true, contentPolicy: { blockLinks: true, bannedWords: ['badword'] } },
    altstreamTtsRewardId: '5',
};

let events;
let config;
let dispatchTtsEvent;
let removeChatClips;
let settleRedemption;
let isViewerGloballyOptedOut;
let enqueueMessage;

beforeEach(async () => {
    jest.resetModules();
    config = structuredClone(baseConfig);
    dispatchTtsEvent = jest.fn().mockResolvedValue(undefined);
    removeChatClips = jest.fn().mockReturnValue({ queued: 0, generating: false, sent: 0 });
    settleRedemption = jest.fn().mockResolvedValue(true);
    isViewerGloballyOptedOut = jest.fn().mockResolvedValue(false);
    enqueueMessage = jest.fn();

    jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
        default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }));
    jest.unstable_mockModule('../../../src/components/tts/ttsQueue.js', () => ({ removeChatClips }));
    jest.unstable_mockModule('../../../src/components/tts/ttsState.js', () => ({
        getTtsState: jest.fn(async () => config),
        getUserEmoteModePreference: jest.fn().mockResolvedValue(null),
        isViewerGloballyOptedOut,
    }));
    jest.unstable_mockModule('../../../src/lib/ttsDispatch.js', () => ({ dispatchTtsEvent }));
    jest.unstable_mockModule('../../../src/lib/chatSender.js', () => ({ enqueueMessage }));
    jest.unstable_mockModule('../../../src/lib/emotes/index.js', () => ({
        isGeminiAvailable: () => false,
        processMessageWithEmoteDescriptions: jest.fn(),
        describeEmoteFromUrl: jest.fn(),
    }));
    jest.unstable_mockModule('../../../src/components/altstream/altstreamClient.js', () => ({
        getChannelEmotes: jest.fn().mockResolvedValue([]),
        settleRedemption,
        ALTSTREAM_MAX_MESSAGE_LENGTH: 500,
        idText: v => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''),
    }));

    events = await import('../../../src/components/altstream/events.js');
});

const spoken = () => dispatchTtsEvent.mock.calls.map(c => c[1]);

describe('moderation', () => {
    it('a delete removes the clips of that message on AltStream', () => {
        events.handleAltStreamRemoval('delete', { targetId: '347728344' }, channel);
        expect(removeChatClips).toHaveBeenCalledWith(CHANNEL_NAME, expect.objectContaining({ messageId: '347728344', platform: 'altstream' }));
    });

    it('a delete with a numeric target id is read as a string', () => {
        events.handleAltStreamRemoval('delete', { targetId: 347728344 }, channel);
        expect(removeChatClips.mock.calls[0][1].messageId).toBe('347728344');
    });

    it('a delete without a target removes nothing', () => {
        events.handleAltStreamRemoval('delete', {}, channel);
        expect(removeChatClips).not.toHaveBeenCalled();
    });

    it('a clear removes every earlier AltStream message of the channel', () => {
        events.handleAltStreamRemoval('clear', {}, channel);
        expect(removeChatClips).toHaveBeenCalledWith(CHANNEL_NAME, expect.objectContaining({ all: true, platform: 'altstream' }));
    });

    it('a clear that names a viewer removes only that viewer, by record key', () => {
        events.handleAltStreamRemoval('clear', { targetUserId: VIEWER_ID }, channel);
        expect(removeChatClips).toHaveBeenCalledWith(CHANNEL_NAME, expect.objectContaining({ userId: `as:${VIEWER_ID}`, platform: 'altstream' }));
    });
});

describe('announcements', () => {
    it('a tip names the supporter and the amount, and reads the message after it', async () => {
        await events.handleAltStreamAnnouncement('tip', {
            supporter: { id: VIEWER_ID, displayName: 'ViewerOne', pronouns: 'she/her' },
            amount: 5, currency: 'USD', message: 'love the stream',
        }, channel);
        const [data] = spoken();
        expect(data.text).toBe('ViewerOne tipped $5.00!');
        expect(data.textWithViewerMessage).toBe('ViewerOne tipped $5.00! She said: love the stream');
        expect(data).toEqual(expect.objectContaining({ type: 'event', platform: 'altstream', userId: VIEWER_ID }));
    });

    it('a tip with a bare supporter name and no amount still speaks', async () => {
        await events.handleAltStreamAnnouncement('tip', { supporterName: 'Kim' }, channel);
        expect(spoken()[0].text).toBe('Kim sent a tip!');
    });

    it('a tip with an unknown currency code keeps the code', async () => {
        await events.handleAltStreamAnnouncement('tip', { supporter: 'Kim', amount: '12', currency: 'ZZZ' }, channel);
        expect(spoken()[0].text).toMatch(/^Kim tipped .*12/);
    });

    it('a tip follows the cheer switch, not the general one', async () => {
        config.speakCheerEvents = false;
        await events.handleAltStreamAnnouncement('tip', { supporter: 'Kim', amount: 1 }, channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('an ignored supporter is not announced', async () => {
        config.ignoredUserIds = { [`altstream:${VIEWER_ID}`]: {} };
        await events.handleAltStreamAnnouncement('tip', { supporter: { id: VIEWER_ID, displayName: 'V' }, amount: 1 }, channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('an opted-out supporter is announced without the message', async () => {
        isViewerGloballyOptedOut.mockResolvedValue(true);
        await events.handleAltStreamAnnouncement('tip', { supporter: { id: VIEWER_ID, displayName: 'V' }, amount: 1, currency: 'USD', message: 'hi' }, channel);
        expect(isViewerGloballyOptedOut).toHaveBeenCalledWith(`as:${VIEWER_ID}`);
        expect(spoken()[0].textWithViewerMessage).toBeUndefined();
    });

    it('a message with a banned word is left out', async () => {
        config.bannedWords = ['badword'];
        await events.handleAltStreamAnnouncement('tip', { supporter: 'Kim', amount: 1, currency: 'USD', message: 'badword' }, channel);
        expect(spoken()[0].textWithViewerMessage).toBeUndefined();
    });

    it('a subscription reads the tier when it is one the bot knows', async () => {
        await events.handleAltStreamAnnouncement('subscription', { user: { displayName: 'Sam', id: 'u1' }, tier: 2, amount: 5 }, channel);
        await events.handleAltStreamAnnouncement('subscription', { subscriber: 'Lee', tier: 'gold' }, channel);
        await events.handleAltStreamAnnouncement('subscription', {}, channel);
        expect(spoken().map(d => d.text)).toEqual([
            'Sam just subscribed (Tier 2)!',
            'Lee just subscribed!',
            'Someone just subscribed!',
        ]);
    });

    it('a shop purchase names the item when there is one', async () => {
        await events.handleAltStreamAnnouncement('shop', { buyer: { displayName: 'Ada' }, item: { name: 'Mug' } }, channel);
        await events.handleAltStreamAnnouncement('shop', { user: 'Bo' }, channel);
        expect(spoken().map(d => d.text)).toEqual(['Ada bought Mug!', 'Bo bought something from the shop!']);
    });

    it('a raid names the raider and the viewers, in any of the documented fields', async () => {
        await events.handleAltStreamAnnouncement('raid_received', { raider: { displayName: 'BigStreamer', channelName: 'bigstreamer' }, viewers: 42 }, channel);
        await events.handleAltStreamAnnouncement('raid_received', { from: { channelName: 'small' }, viewerCount: 1 }, channel);
        await events.handleAltStreamAnnouncement('raid_received', null, channel);
        expect(spoken().map(d => d.text)).toEqual([
            'BigStreamer is raiding with 42 viewers!',
            'small is raiding with 1 viewer!',
            'A streamer is raiding with 0 viewers!',
        ]);
    });

    it('subscription, shop and raid follow speakEvents, and nothing speaks with the engine off', async () => {
        config.speakEvents = false;
        await events.handleAltStreamAnnouncement('subscription', { user: 'a' }, channel);
        await events.handleAltStreamAnnouncement('shop', { user: 'a' }, channel);
        await events.handleAltStreamAnnouncement('raid_received', { raider: 'a' }, channel);
        config.speakEvents = true;
        config.engineEnabled = false;
        await events.handleAltStreamAnnouncement('tip', { supporter: 'a', amount: 1 }, channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });
});

describe('the TTS reward', () => {
    const redemption = (over = {}) => ({
        id: 42, rewardId: 5, rewardName: 'Read My Message', rewardCost: 3,
        userInput: 'hello from points', status: 'unfulfilled',
        user: { id: VIEWER_ID, username: 'viewerone', displayName: 'ViewerOne' },
        ...over,
    });

    it('is fulfilled, then read as a reward from the viewer', async () => {
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(settleRedemption).toHaveBeenCalledWith({ channelKey: CHANNEL_KEY, login: CHANNEL_LOGIN, redemptionId: '42', action: 'fulfill' });
        expect(spoken()[0]).toEqual(expect.objectContaining({ text: 'hello from points', type: 'reward', userId: VIEWER_ID, platform: 'altstream' }));
    });

    it('takes the reward id from the channelPoints copy too', async () => {
        delete config.altstreamTtsRewardId;
        config.channelPoints.altstreamTtsRewardId = '5';
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'fulfill' }));
    });

    it.each([
        ['an empty message', { userInput: '   ' }],
        ['a banned word', { userInput: 'this is a badword' }],
        ['a link', { userInput: 'see https://example.com' }],
        ['a message too long', { userInput: 'x'.repeat(501) }],
    ])('is refunded for %s, and not read', async (_label, over) => {
        await events.handleAltStreamRedemption(redemption(over), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ redemptionId: '42', action: 'refund' }));
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('is refunded over the channel character limit, with a reply in chat', async () => {
        config.maxMessageLength = 30;
        await events.handleAltStreamRedemption(redemption({ userInput: 'word '.repeat(10) }), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ redemptionId: '42', action: 'refund' }));
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
        expect(enqueueMessage).toHaveBeenCalledWith(
            `#${CHANNEL_NAME}`,
            '@ViewerOne, your message has 49 characters. The limit is 30. The bot refunded your points.'
        );
    });

    it('gets the reply for the channel limit also when the message is over the fixed 500', async () => {
        config.maxMessageLength = 500;
        await events.handleAltStreamRedemption(redemption({ userInput: 'x'.repeat(501) }), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'refund' }));
        expect(enqueueMessage).toHaveBeenCalledWith(`#${CHANNEL_NAME}`, expect.stringContaining('has 501 characters. The limit is 500.'));
    });

    it('is refunded without a reply over the fixed 500 when the channel has no limit', async () => {
        await events.handleAltStreamRedemption(redemption({ userInput: 'x'.repeat(501) }), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'refund' }));
        expect(enqueueMessage).not.toHaveBeenCalled();
    });

    it('counts an emoji as one character, so 300 of them are read', async () => {
        await events.handleAltStreamRedemption(redemption({ userInput: '😀'.repeat(300) }), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'fulfill' }));
        expect(dispatchTtsEvent).toHaveBeenCalledTimes(1);
    });

    it('refunds a link in a message over the limit as a link, without a reply', async () => {
        config.maxMessageLength = 30;
        await events.handleAltStreamRedemption(redemption({ userInput: `see https://example.com ${'x'.repeat(40)}` }), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'refund' }));
        expect(enqueueMessage).not.toHaveBeenCalled();
    });

    it('gets no chat reply when the refund failed, or for another refusal', async () => {
        config.maxMessageLength = 30;
        settleRedemption.mockResolvedValueOnce(false);
        await events.handleAltStreamRedemption(redemption({ userInput: 'word '.repeat(10) }), channel);
        await events.handleAltStreamRedemption(redemption({ id: 43, userInput: 'see https://example.com' }), channel);
        expect(enqueueMessage).not.toHaveBeenCalled();
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('is cut, not dropped, when the streamer approved a message that is now over the limit', async () => {
        config.channelPoints.skipQueue = false;
        await events.handleAltStreamRedemption(redemption({ userInput: 'the quick brown fox jumps over the lazy dog' }), channel);
        config.maxMessageLength = 22;
        await events.handleAltStreamRedemption(redemption({ status: 'fulfilled' }), channel);
        expect(spoken()[0].text).toBe('the quick brown fox');
        expect(settleRedemption).not.toHaveBeenCalled();
    });

    it('is refunded with the engine off', async () => {
        config.engineEnabled = false;
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'refund' }));
    });

    it('is refunded for a viewer a moderator muted, but read for one who muted themselves', async () => {
        config.ignoredUserIds = { [`altstream:${VIEWER_ID}`]: { source: 'moderator' } };
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(settleRedemption).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'refund' }));
        config.ignoredUserIds = { [`altstream:${VIEWER_ID}`]: { source: 'self' } };
        await events.handleAltStreamRedemption(redemption({ id: 43 }), channel);
        expect(settleRedemption).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'fulfill' }));
    });

    it('does not act twice on the update of its own fulfill', async () => {
        await events.handleAltStreamRedemption(redemption(), channel);
        await events.handleAltStreamRedemption(redemption({ status: 'fulfilled' }), channel);
        expect(dispatchTtsEvent).toHaveBeenCalledTimes(1);
    });

    it('waits for the streamer when the reward does not skip the queue, and reads it on approval', async () => {
        config.channelPoints.skipQueue = false;
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(settleRedemption).not.toHaveBeenCalled();
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
        await events.handleAltStreamRedemption(redemption({ status: 'fulfilled', userInput: '' }), channel);
        expect(spoken()[0].text).toBe('hello from points');
    });

    it('does nothing while the TTS reward is switched off', async () => {
        config.channelPoints.enabled = false;
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(settleRedemption).not.toHaveBeenCalled();
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('reads a redemption wrapped in `redemption`, with the reward as an object', async () => {
        await events.handleAltStreamRedemption({ redemption: { id: '42', reward: { id: '5', title: 'Read' }, userInput: 'hi', user: { id: VIEWER_ID, username: 'v' } } }, channel);
        expect(settleRedemption).toHaveBeenCalledWith(expect.objectContaining({ action: 'fulfill' }));
    });
});

describe('other rewards', () => {
    const redemption = (over = {}) => ({
        id: 77, rewardId: 9, rewardName: 'Hydrate', userInput: '', status: 'unfulfilled',
        user: { id: VIEWER_ID, username: 'viewerone', displayName: 'ViewerOne' }, ...over,
    });

    it('are announced once, with the viewer input', async () => {
        await events.handleAltStreamRedemption(redemption({ userInput: 'drink up' }), channel);
        await events.handleAltStreamRedemption(redemption({ userInput: 'drink up', status: 'fulfilled' }), channel);
        expect(spoken()).toHaveLength(1);
        expect(spoken()[0]).toEqual(expect.objectContaining({
            text: 'ViewerOne redeemed Hydrate',
            textWithViewerMessage: 'ViewerOne redeemed Hydrate: drink up',
            type: 'event',
            platform: 'altstream',
        }));
        expect(settleRedemption).not.toHaveBeenCalled();
    });

    it('are not announced when muted by AltStream reward id', async () => {
        config.mutedRewardIds = { 9: { title: 'Hydrate' } };
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('wait for fulfillment when the channel announces only fulfilled redemptions', async () => {
        config.announceUnfulfilledRedemptions = false;
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
        await events.handleAltStreamRedemption(redemption({ status: 'fulfilled' }), channel);
        expect(dispatchTtsEvent).toHaveBeenCalledTimes(1);
    });

    it('follow the redemption switch', async () => {
        config.speakRedemptionEvents = false;
        await events.handleAltStreamRedemption(redemption(), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('a redemption with no id or reward id is skipped', async () => {
        await events.handleAltStreamRedemption({ rewardName: 'x' }, channel);
        await events.handleAltStreamRedemption(null, channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });
});

describe('readRedemption with the live event shape', () => {
    it('reads the viewer from redemption.from', async () => {
        const { readRedemption } = await import('../../../src/components/altstream/events.js');
        const live = { id: '2024794336', type: 'redemption', source: 'local', sentAt: 1796349704000, author: { id: '3afbc509-b57a-44d8-98b1-dfa0586bb9a9', displayName: 'ParfaitFair', channelName: 'parfaitfair', roles: { broadcaster: true, isBot: false }, badges: ['broadcaster'] }, redemption: { id: '11422', rewardId: '3506', from: { id: '3afbc509-b57a-44d8-98b1-dfa0586bb9a9', displayName: 'ParfaitFair', channelName: 'parfaitfair' }, rewardName: 'Text-to-speech', cost: 100, pointsName: 'Points', userInput: 'vibe check' } };
        const r = readRedemption(live);
        expect(r).toMatchObject({ id: '11422', rewardId: '3506', rewardName: 'Text-to-speech', userInput: 'vibe check', status: 'unfulfilled' });
        expect(r.user).toMatchObject({ id: '3afbc509-b57a-44d8-98b1-dfa0586bb9a9', name: 'ParfaitFair', login: 'parfaitfair' });
    });
});
