// tests/unit/redemptionAnnouncement.test.js
// Tests for Channel Points redemption announcement handler

import { jest } from '@jest/globals';

// Mock dependencies before imports
const mockDispatchTtsEvent = jest.fn().mockResolvedValue(undefined);
const mockGetSharedSessionInfo = jest.fn().mockResolvedValue(null);
const mockLogger = {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn()
};

// Handlers now route through ttsDispatch, which decides between enqueueing locally
// and publishing to Pub/Sub. Mocking at that boundary keeps these tests where they
// were — asserting what the handler emits — without dragging in the web server graph.
jest.unstable_mockModule('../../src/lib/ttsDispatch.js', () => ({
    dispatchTtsEvent: mockDispatchTtsEvent
}));

jest.unstable_mockModule('../../src/components/twitch/eventUtils.js', () => ({
    getSharedSessionInfo: mockGetSharedSessionInfo
}));

jest.unstable_mockModule('../../src/lib/logger.js', () => ({
    default: mockLogger
}));

// Mock modules used by handleChannelPointsRedemption that we don't need for announcement tests
const mockAddRedemption = jest.fn();
const mockGetRedemption = jest.fn().mockReturnValue(null);
const mockRemoveRedemption = jest.fn();
jest.unstable_mockModule('../../src/components/twitch/redemptionCache.js', () => ({
    addRedemption: mockAddRedemption,
    getRedemption: mockGetRedemption,
    removeRedemption: mockRemoveRedemption
}));

jest.unstable_mockModule('../../src/lib/allowList.js', () => ({
    isChannelAllowed: jest.fn().mockReturnValue(true),
    isChannelActive: jest.fn().mockReturnValue(true)
}));

const mockGetTtsState = jest.fn().mockResolvedValue({});
const mockIsViewerGloballyOptedOut = jest.fn().mockResolvedValue(false);
jest.unstable_mockModule('../../src/components/tts/ttsState.js', () => ({
    getTtsState: mockGetTtsState,
    getUserEmoteModePreference: jest.fn().mockResolvedValue(null),
    isViewerGloballyOptedOut: mockIsViewerGloballyOptedOut,
}));

jest.unstable_mockModule('../../src/lib/urlProcessor.js', () => ({
    processMessageUrls: jest.fn((text) => text),
    // The rewrite engine imports this to mask URL spans before matching.
    URL_REGEX: /(https?:\/\/\S+|\b\w+\.[a-z]{2,}\b)/gi,
}));

// Mock formatTtsText — pass through by default, can be overridden per test
const mockFormatTtsText = jest.fn(async (text) => text);
jest.unstable_mockModule('../../src/lib/formatTtsText.js', () => ({
    formatTtsText: mockFormatTtsText
}));

// The chat reply for a TTS reward that is over the channel's character limit.
const mockEnqueueMessage = jest.fn();
jest.unstable_mockModule('../../src/lib/chatSender.js', () => ({
    enqueueMessage: mockEnqueueMessage,
}));

// Mock redemptionFragmentCache
const mockConsumeFragments = jest.fn().mockReturnValue(null);
jest.unstable_mockModule('../../src/components/twitch/redemptionFragmentCache.js', () => ({
    consumeFragments: mockConsumeFragments,
    storeFragments: jest.fn()
}));

// Twitch calls that settle a TTS reward redemption. Replaced so no test reaches
// the network, and so each test can see what the handler asked Twitch to do.
const mockSetRedemptionStatus = jest.fn().mockResolvedValue(true);
const mockStopRewardSkippingQueue = jest.fn().mockResolvedValue(true);
jest.unstable_mockModule('../../src/components/twitch/redemptionStatus.js', () => ({
    setRedemptionStatus: mockSetRedemptionStatus,
    stopRewardSkippingQueue: mockStopRewardSkippingQueue,
}));

const { handleRedemptionAnnouncement, handleChannelPointsRedemption } = await import('../../src/components/twitch/handlers/redemptionHandler.js');

describe('handleChannelPointsRedemption fragment cache', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockConsumeFragments.mockReturnValue(null);
        mockGetTtsState.mockResolvedValue({
            engineEnabled: true,
            channelPoints: { enabled: true, rewardId: 'tts-reward' }
        });
    });

    it('should look up stashed fragments with the documented argument order', async () => {
        await handleChannelPointsRedemption(
            'channel.channel_points_custom_reward_redemption.add',
            {
                id: 'redemption-9',
                broadcaster_user_id: '111',
                broadcaster_user_login: 'testchannel',
                user_login: 'testuser',
                user_id: '4242',
                reward: { id: 'tts-reward' },
                user_input: 'hello',
                status: 'unfulfilled'
            }
        );

        // storeFragments keys on (rewardId, userId, channelLogin) — a transposed
        // lookup here silently missed the cache on every manual-approval redemption.
        expect(mockConsumeFragments).toHaveBeenCalledWith('tts-reward', '4242', 'testchannel');
    });
});

// The bot settles each TTS reward redemption itself, because Twitch can refund
// a redemption only while it is UNFULFILLED: one that skips the request queue
// arrives FULFILLED and can never be refunded.
describe('handleChannelPointsRedemption settlement', () => {
    const ADD = 'channel.channel_points_custom_reward_redemption.add';
    const UPDATE = 'channel.channel_points_custom_reward_redemption.update';
    const baseConfig = {
        engineEnabled: true,
        channelPoints: { enabled: true, rewardId: 'tts-reward', skipQueue: true },
    };
    const redemption = (extra = {}) => ({
        id: 'redemption-1',
        broadcaster_user_id: '111',
        broadcaster_user_login: 'testchannel',
        user_login: 'viewer',
        user_id: '4242',
        reward: { id: 'tts-reward' },
        user_input: 'hello there',
        status: 'unfulfilled',
        ...extra,
    });
    const statusCalls = () => mockSetRedemptionStatus.mock.calls.map(c => [c[0].status, c[0].reason]);
    const withConfig = (patch) => mockGetTtsState.mockResolvedValue({ ...baseConfig, ...patch });

    beforeEach(() => {
        jest.clearAllMocks();
        mockConsumeFragments.mockReturnValue(null);
        mockGetRedemption.mockReturnValue(null);
        mockGetTtsState.mockResolvedValue(baseConfig);
    });

    describe('a redemption that waits in the queue (refund possible)', () => {
        it('approves and reads a clean message', async () => {
            await handleChannelPointsRedemption(ADD, redemption());

            expect(statusCalls()).toEqual([['FULFILLED', 'approved automatically']]);
            expect(mockSetRedemptionStatus.mock.calls[0][0]).toMatchObject({
                broadcasterId: '111', rewardId: 'tts-reward', redemptionId: 'redemption-1',
            });
            expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
                'testchannel',
                expect.objectContaining({ text: 'hello there', userId: '4242', type: 'reward' }),
                null
            );
        });

        it.each([
            ['a link', { user_input: 'see https://example.com' }, {}, 'Message contains blocked link'],
            ['a banned word', { user_input: 'a BadWord here' }, { contentPolicy: { bannedWords: ['badword'] } }, 'Message contains banned word'],
            ['an empty message', { user_input: '   ' }, {}, 'Message is empty'],
        ])('refunds %s and reads nothing', async (_label, eventPatch, policyPatch, reason) => {
            withConfig({ channelPoints: { ...baseConfig.channelPoints, ...policyPatch } });
            await handleChannelPointsRedemption(ADD, redemption(eventPatch));

            expect(statusCalls()).toEqual([['CANCELED', reason]]);
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('refunds a viewer a moderator muted here, and never reads them', async () => {
            // Paying must not get round a moderator's mute.
            withConfig({ ignoredUserIds: { 'twitch:4242': { label: 'viewer', source: 'moderator', by: 'twitch:9', at: 'then' } } });
            await handleChannelPointsRedemption(ADD, redemption());

            expect(statusCalls()).toEqual([['CANCELED', 'Viewer is muted in this channel']]);
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('treats a legacy ignore entry, whose source is unknown, as a moderator mute', async () => {
            withConfig({ ignoredUserIds: { 'twitch:4242': 'viewer' } });
            await handleChannelPointsRedemption(ADD, redemption());

            expect(statusCalls()).toEqual([['CANCELED', 'Viewer is muted in this channel']]);
        });

        it('reads a viewer who muted themselves here: the reward is a paid request to be read', async () => {
            withConfig({ ignoredUserIds: { 'twitch:4242': { label: 'viewer', source: 'self', by: 'twitch:4242', at: 'then' } } });
            await handleChannelPointsRedemption(ADD, redemption());

            expect(statusCalls()).toEqual([['FULFILLED', 'approved automatically']]);
            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
        });

        it('refunds while TTS is turned off, since nothing would play', async () => {
            withConfig({ engineEnabled: false });
            await handleChannelPointsRedemption(ADD, redemption());

            expect(statusCalls()).toEqual([['CANCELED', 'TTS is turned off']]);
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('still reads the message when Twitch refuses to fulfill it', async () => {
            // The viewer paid; the streamer can settle it by hand.
            mockSetRedemptionStatus.mockResolvedValueOnce(false);
            await handleChannelPointsRedemption(ADD, redemption());

            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
        });

        it('leaves a clean message for the streamer when approval is manual', async () => {
            withConfig({ channelPoints: { ...baseConfig.channelPoints, skipQueue: false } });
            await handleChannelPointsRedemption(ADD, redemption());

            expect(mockSetRedemptionStatus).not.toHaveBeenCalled();
            expect(mockAddRedemption).toHaveBeenCalledWith('redemption-1', 'hello there', 'viewer', 'testchannel', 'tts-reward', '4242', null);
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('refunds a blocked message even when approval is manual', async () => {
            withConfig({ channelPoints: { ...baseConfig.channelPoints, skipQueue: false } });
            await handleChannelPointsRedemption(ADD, redemption({ user_input: 'https://example.com' }));

            expect(statusCalls()).toEqual([['CANCELED', 'Message contains blocked link']]);
            expect(mockAddRedemption).not.toHaveBeenCalled();
        });
    });

    describe('the channel character limit', () => {
        const long = 'word '.repeat(10).trim(); // 49 characters

        it('refunds a message over the limit, reads nothing, and tells the viewer in chat', async () => {
            withConfig({ maxMessageLength: 30 });
            await handleChannelPointsRedemption(ADD, redemption({ user_input: long }));

            expect(statusCalls()).toEqual([['CANCELED', 'Message is over the channel limit']]);
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
            expect(mockEnqueueMessage).toHaveBeenCalledWith(
                '#testchannel',
                '@viewer, your message has 49 characters and the limit is 30. The bot refunded your points.'
            );
        });

        it('refunds it also when approval is manual', async () => {
            withConfig({ maxMessageLength: 30, channelPoints: { ...baseConfig.channelPoints, skipQueue: false } });
            await handleChannelPointsRedemption(ADD, redemption({ user_input: long }));

            expect(statusCalls()).toEqual([['CANCELED', 'Message is over the channel limit']]);
            expect(mockAddRedemption).not.toHaveBeenCalled();
        });

        it('says nothing in chat when Twitch refused the refund, and still reads nothing', async () => {
            withConfig({ maxMessageLength: 30 });
            mockSetRedemptionStatus.mockResolvedValueOnce(false);
            await handleChannelPointsRedemption(ADD, redemption({ user_input: long }));

            expect(mockEnqueueMessage).not.toHaveBeenCalled();
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('reads a message at the limit, counted without the spaces around it', async () => {
            withConfig({ maxMessageLength: 49 });
            await handleChannelPointsRedemption(ADD, redemption({ user_input: `  ${long}  ` }));

            expect(statusCalls()).toEqual([['FULFILLED', 'approved automatically']]);
            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
            expect(mockEnqueueMessage).not.toHaveBeenCalled();
        });

        it('sends no chat reply for the other refusals', async () => {
            withConfig({ maxMessageLength: 30 });
            await handleChannelPointsRedemption(ADD, redemption({ user_input: 'see https://example.com' }));

            expect(statusCalls()).toEqual([['CANCELED', 'Message contains blocked link']]);
            expect(mockEnqueueMessage).not.toHaveBeenCalled();
        });

        it('passes the limit to the formatter, which cuts a message that cannot be refunded', async () => {
            withConfig({ maxMessageLength: 30 });
            await handleChannelPointsRedemption(ADD, redemption({ status: 'fulfilled', user_input: long }));

            expect(mockSetRedemptionStatus).not.toHaveBeenCalled();
            expect(mockFormatTtsText).toHaveBeenCalledWith(long, null, expect.objectContaining({ maxLength: 30 }));
            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
            expect(mockEnqueueMessage).not.toHaveBeenCalled();
        });
    });

    describe('a redemption from a reward that still skips the queue (no refund possible)', () => {
        it('reads a clean message and switches the reward to the queue', async () => {
            await handleChannelPointsRedemption(ADD, redemption({ status: 'fulfilled' }));

            expect(mockStopRewardSkippingQueue).toHaveBeenCalledWith(expect.objectContaining({ broadcasterId: '111', rewardId: 'tts-reward' }));
            expect(mockSetRedemptionStatus).not.toHaveBeenCalled();
            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
        });

        it('keeps a moderator-muted viewer silent without trying a refund that cannot work', async () => {
            withConfig({ ignoredUserIds: { 'twitch:4242': { label: 'viewer', source: 'moderator', by: 'twitch:9', at: 'then' } } });
            await handleChannelPointsRedemption(ADD, redemption({ status: 'fulfilled' }));

            expect(mockSetRedemptionStatus).not.toHaveBeenCalled();
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('keeps a blocked message silent without trying a refund that cannot work', async () => {
            await handleChannelPointsRedemption(ADD, redemption({ status: 'fulfilled', user_input: 'https://example.com' }));

            expect(mockSetRedemptionStatus).not.toHaveBeenCalled();
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });
    });

    describe('approval by the streamer', () => {
        const cached = {
            channelName: 'testchannel', userInput: 'hello there', userName: 'viewer',
            rewardId: 'tts-reward', userId: '4242', fragments: null,
        };

        it('reads an approved redemption and then drops it from the cache', async () => {
            mockGetRedemption.mockReturnValue(cached);
            await handleChannelPointsRedemption(UPDATE, redemption({ status: 'fulfilled' }));

            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
            expect(mockRemoveRedemption).toHaveBeenCalledWith('redemption-1');
        });

        it('does not read it when a moderator muted the viewer while it waited', async () => {
            mockGetRedemption.mockReturnValue(cached);
            withConfig({ ignoredUserIds: { 'twitch:4242': { label: 'viewer', source: 'moderator', by: 'twitch:9', at: 'then' } } });
            await handleChannelPointsRedemption(UPDATE, redemption({ status: 'fulfilled' }));

            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
            expect(mockRemoveRedemption).toHaveBeenCalledWith('redemption-1');
        });

        it('ignores the update for a redemption the bot fulfilled itself', async () => {
            await handleChannelPointsRedemption(UPDATE, redemption({ status: 'fulfilled' }));

            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });
    });
});

describe('handleRedemptionAnnouncement', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockConsumeFragments.mockReturnValue(null);
        mockGetRedemption.mockReturnValue(null);
    });

    // No announceUnfulfilledRedemptions field, which is what a config written
    // before the setting existed looks like — it reads as on.
    const defaultTtsConfig = {
        engineEnabled: true,
        speakRedemptionEvents: true
    };

    // The opted-out channel: announcement waits for the streamer to accept.
    const deferredTtsConfig = { ...defaultTtsConfig, announceUnfulfilledRedemptions: false };

    it('should announce reward with user input text after formatting', async () => {
        mockFormatTtsText.mockResolvedValueOnce('drink some water!');
        const event = {
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-123', title: 'Hydrate' },
            user_input: 'drink some water!',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            defaultTtsConfig
        );

        expect(mockFormatTtsText).toHaveBeenCalledWith(
            'drink some water!',
            null,
            expect.objectContaining({ emoteMode: 'describe', readFullUrls: false })
        );
        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            expect.objectContaining({
                text: 'TestUser redeemed Hydrate',
                user: 'TestUser',
                // Spoken only for a viewer who did not opt out of TTS in every channel.
                textWithViewerMessage: 'TestUser redeemed Hydrate: drink some water!',
            }),
            null
        );
    });

    it('should not format the input of a viewer who opted out of TTS everywhere', async () => {
        // Formatting can send the text to the emote describer.
        mockIsViewerGloballyOptedOut.mockResolvedValueOnce(true);
        const event = {
            user_name: 'TestUser',
            user_login: 'testuser',
            user_id: '4242',
            reward: { id: 'reward-123', title: 'Hydrate' },
            user_input: 'drink some water!',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            defaultTtsConfig
        );

        expect(mockIsViewerGloballyOptedOut).toHaveBeenCalledWith('4242');
        expect(mockFormatTtsText).not.toHaveBeenCalled();
        expect(mockDispatchTtsEvent.mock.calls[0][1]).toMatchObject({ text: 'TestUser redeemed Hydrate' });
        expect(mockDispatchTtsEvent.mock.calls[0][1]).not.toHaveProperty('textWithViewerMessage');
    });

    it('should announce reward without user input', async () => {
        const event = {
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-456', title: 'Do 10 Pushups' },
            user_input: '',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            defaultTtsConfig
        );

        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            {
                text: 'TestUser redeemed Do 10 Pushups',
                user: 'TestUser',
                type: 'event'
            },
            null
        );
    });

    it('should skip configured TTS reward to avoid double-announcing', async () => {
        const ttsConfig = {
            ...defaultTtsConfig,
            channelPoints: { rewardId: 'tts-reward-id' }
        };

        const event = {
            user_name: 'TestUser',
            reward: { id: 'tts-reward-id', title: 'TTS Message' },
            user_input: 'hello world',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            ttsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        expect(mockLogger.debug).toHaveBeenCalledWith(
            expect.objectContaining({ channelLogin: 'testchannel', rewardId: 'tts-reward-id' }),
            'Skipping redemption announcement for configured TTS reward'
        );
    });

    it('should skip configured TTS reward using legacy channelPointRewardId', async () => {
        const ttsConfig = {
            ...defaultTtsConfig,
            channelPointRewardId: 'legacy-tts-reward-id'
        };

        const event = {
            user_name: 'TestUser',
            reward: { id: 'legacy-tts-reward-id', title: 'TTS Message' },
            user_input: 'hello world',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            ttsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('should announce a queued redemption on approval when opted out', async () => {
        mockFormatTtsText.mockResolvedValueOnce('play despacito');
        const event = {
            id: 'redemption-1',
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-123', title: 'Song Request' },
            user_input: 'play despacito',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.update',
            event,
            'testchannel',
            deferredTtsConfig
        );

        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            expect.objectContaining({ textWithViewerMessage: 'TestUser redeemed Song Request: play despacito' }),
            null
        );
    });

    it('should not announce the same redemption twice', async () => {
        const event = {
            id: 'redemption-dup',
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-123', title: 'Hydrate' },
            user_input: '',
            status: 'fulfilled'
        };

        // Guards against Twitch emitting .update alongside .add for skip-queue rewards
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add', event, 'testchannel', deferredTtsConfig);
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.update', event, 'testchannel', deferredTtsConfig);

        expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
    });

    it('should not announce a redemption that was canceled instead of approved', async () => {
        const event = {
            id: 'redemption-2',
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-123', title: 'Song Request' },
            user_input: 'play despacito',
            status: 'canceled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.update',
            event,
            'testchannel',
            deferredTtsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        expect(mockRemoveRedemption).toHaveBeenCalledWith('redemption-2');
    });

    it('should stash a pending redemption instead of announcing it when opted out', async () => {
        mockConsumeFragments.mockReturnValue([{ type: 'text', text: 'play despacito' }]);
        const event = {
            id: 'redemption-3',
            user_name: 'TestUser',
            user_login: 'testuser',
            user_id: '4242',
            reward: { id: 'reward-123', title: 'Song Request' },
            user_input: 'play despacito',
            status: 'unfulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            deferredTtsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        // Fragments are stashed on the 24h cache so they survive until approval
        expect(mockAddRedemption).toHaveBeenCalledWith(
            'redemption-3', 'play despacito', 'testuser', 'testchannel', 'reward-123', '4242',
            [{ type: 'text', text: 'play despacito' }]
        );
        expect(mockConsumeFragments).toHaveBeenCalledWith('reward-123', '4242', 'testchannel');
    });

    it('should reuse stashed fragments when announcing on approval when opted out', async () => {
        const stashed = [{ type: 'emote', text: 'Kappa' }];
        mockConsumeFragments.mockReturnValue(null);
        mockGetRedemption.mockReturnValue({ fragments: stashed });
        mockFormatTtsText.mockResolvedValueOnce('(a sarcastic face emote)');

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.update',
            {
                id: 'redemption-4',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'reward-123', title: 'Song Request' },
                user_input: 'Kappa',
                status: 'fulfilled'
            },
            'testchannel',
            deferredTtsConfig
        );

        expect(mockFormatTtsText).toHaveBeenCalledWith('Kappa', stashed, expect.any(Object));
        expect(mockDispatchTtsEvent).toHaveBeenCalled();
    });

    it('should not touch the redemption cache for the configured TTS reward', async () => {
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            {
                id: 'redemption-5',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'tts-reward', title: 'TTS' },
                user_input: 'hello',
                status: 'unfulfilled'
            },
            'testchannel',
            { ...defaultTtsConfig, channelPoints: { rewardId: 'tts-reward' } }
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        // handleChannelPointsRedemption owns this reward's cache entries — clobbering
        // them here would destroy the fragments it just stashed.
        expect(mockAddRedemption).not.toHaveBeenCalled();
        expect(mockConsumeFragments).not.toHaveBeenCalled();
    });

    it('should handle missing reward title gracefully', async () => {
        const event = {
            user_name: 'TestUser',
            reward: { id: 'reward-123' },
            user_input: '',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            defaultTtsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('should trim whitespace from user input', async () => {
        mockFormatTtsText.mockResolvedValueOnce('hello world');
        const event = {
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-123', title: 'Say Something' },
            user_input: '   hello world   ',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            defaultTtsConfig
        );

        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            expect.objectContaining({
                textWithViewerMessage: 'TestUser redeemed Say Something: hello world',
                user: 'TestUser',
            }),
            null
        );
    });

    it('should NOT announce unfulfilled redemptions when opted out (pending approval)', async () => {
        const event = {
            user_name: 'TestUser',
            user_login: 'testuser',
            reward: { id: 'reward-789', title: 'Song Request' },
            user_input: 'play despacito',
            status: 'unfulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            deferredTtsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
    });

    describe('announceUnfulfilledRedemptions', () => {
        // A reward that does not skip Twitch's request queue lands as .add + unfulfilled.
        // On — the default — it is announced then rather than when the streamer accepts it.
        const eagerTtsConfig = {
            engineEnabled: true,
            speakRedemptionEvents: true,
            announceUnfulfilledRedemptions: true
        };

        it('should announce an unfulfilled redemption as soon as it lands', async () => {
            const event = {
                id: 'redemption-eager-1',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'reward-789', title: 'Laundry Day' },
                user_input: '',
                status: 'unfulfilled'
            };

            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add',
                event,
                'testchannel',
                eagerTtsConfig
            );

            expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
                'testchannel',
                expect.objectContaining({ text: 'TestUser redeemed Laundry Day' }),
                null
            );
            // Nothing is waiting on approval, so nothing needs stashing.
            expect(mockAddRedemption).not.toHaveBeenCalled();
        });

        it('should not announce again when the streamer later approves it', async () => {
            const event = {
                id: 'redemption-eager-2',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'reward-789', title: 'Laundry Day' },
                user_input: '',
                status: 'fulfilled'
            };

            // The .add already spoke it. wasAnnounced would not catch this on a different
            // instance, so the update must be suppressed by the mode itself.
            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.update',
                event,
                'testchannel',
                eagerTtsConfig
            );

            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('should stay silent on the approval of a redemption it announced on add', async () => {
            const add = {
                id: 'redemption-eager-3',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'reward-789', title: 'Laundry Day' },
                user_input: 'fold them too',
                status: 'unfulfilled'
            };

            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add', add, 'testchannel', eagerTtsConfig
            );
            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.update',
                { ...add, status: 'fulfilled' },
                'testchannel',
                eagerTtsConfig
            );

            expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
        });

        it('should announce on add for a config that predates the setting', async () => {
            // The reported symptom came from channels whose stored config has no such
            // field, so the absent case has to land on announcing, not on deferring.
            const event = {
                id: 'redemption-legacy-1',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'reward-789', title: 'Laundry Day' },
                user_input: '',
                status: 'unfulfilled'
            };

            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add',
                event,
                'testchannel',
                defaultTtsConfig
            );

            expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
                'testchannel',
                expect.objectContaining({ text: 'TestUser redeemed Laundry Day' }),
                null
            );
        });

        it('should defer when the channel has opted out', async () => {
            const event = {
                id: 'redemption-deferred-1',
                user_name: 'TestUser',
                user_login: 'testuser',
                reward: { id: 'reward-789', title: 'Laundry Day' },
                user_input: '',
                status: 'unfulfilled'
            };

            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add',
                event,
                'testchannel',
                deferredTtsConfig
            );

            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
            expect(mockAddRedemption).toHaveBeenCalled();
        });
    });

    describe('mutedRewardIds', () => {
        const mutedConfig = {
            ...defaultTtsConfig,
            mutedRewardIds: { 'reward-horn': { title: 'Air Horn', by: 'twitch:1', at: null } },
        };
        const hornEvent = (status) => ({
            id: 'redemption-horn',
            user_name: 'TestUser',
            user_login: 'testuser',
            user_id: '4242',
            reward: { id: 'reward-horn', title: 'Air Horn' },
            user_input: '',
            status,
        });

        it('stays silent for a muted reward that skips the queue', async () => {
            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add', hornEvent('fulfilled'), 'testchannel', mutedConfig
            );
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('neither stashes nor later announces a muted reward on the deferred path', async () => {
            const deferredMuted = { ...mutedConfig, announceUnfulfilledRedemptions: false };
            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add', hornEvent('unfulfilled'), 'testchannel', deferredMuted
            );
            expect(mockAddRedemption).not.toHaveBeenCalled();
            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.update', hornEvent('fulfilled'), 'testchannel', deferredMuted
            );
            expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        });

        it('still announces every other reward', async () => {
            const event = { ...hornEvent('fulfilled'), id: 'redemption-other', reward: { id: 'reward-other', title: 'Hydrate' } };
            await handleRedemptionAnnouncement(
                'channel.channel_points_custom_reward_redemption.add', event, 'testchannel', mutedConfig
            );
            expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
                'testchannel', expect.objectContaining({ text: 'TestUser redeemed Hydrate' }), null
            );
        });
    });

    it('drops the stashed entry when an ignored user\'s deferred redemption is approved', async () => {
        const ignoredConfig = {
            ...deferredTtsConfig,
            ignoredUserIds: { 'twitch:4242': { label: 'Ignored', source: 'moderator', by: null, at: null } },
        };
        const event = {
            id: 'redemption-ignored',
            user_name: 'TestUser',
            user_login: 'testuser',
            user_id: '4242',
            reward: { id: 'reward-123', title: 'Hydrate' },
            user_input: '',
            status: 'fulfilled',
        };
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.update', event, 'testchannel', ignoredConfig
        );
        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        expect(mockRemoveRedemption).toHaveBeenCalledWith('redemption-ignored');
    });

    it('should use fallback name when user_name is missing', async () => {
        const event = {
            reward: { id: 'reward-123', title: 'Hydrate' },
            user_input: '',
            status: 'fulfilled'
        };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            defaultTtsConfig
        );

        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            {
                text: 'Someone redeemed Hydrate',
                user: 'Someone',
                type: 'event'
            },
            null
        );
    });

    it('should skip TTS when user is on the ignore list', async () => {
        const event = {
            user_name: 'SpamBot',
            user_login: 'spambot',
            user_id: '99999',
            reward: { id: 'reward-123', title: 'Hydrate' },
            user_input: 'spam message',
            status: 'fulfilled'
        };
        const ttsConfig = { ...defaultTtsConfig, ignoredUserIds: { 'twitch:99999': 'SpamBot' } };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            ttsConfig
        );

        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
        expect(mockFormatTtsText).not.toHaveBeenCalled();
    });

    it('should announce redemption but omit user_input containing banned word', async () => {
        const event = {
            user_name: 'viewer23',
            user_login: 'viewer23',
            reward: { id: 'reward-123', title: 'Say Something' },
            user_input: 'check out badword link',
            status: 'fulfilled'
        };
        const ttsConfig = { ...defaultTtsConfig, bannedWords: ['badword'] };

        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            event,
            'testchannel',
            ttsConfig
        );

        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            expect.objectContaining({ text: 'viewer23 redeemed Say Something' }),
            null
        );
        expect(mockFormatTtsText).not.toHaveBeenCalled();
    });
});

// highlighted_only removes free-text chat speech, nothing else. Neither handler
// reads mode, and these pin that: the configured TTS reward still speaks, and
// every other reward is still announced under speakRedemptionEvents and
// mutedRewardIds.
describe('redemptions in highlighted_only mode', () => {
    const highlightedConfig = {
        engineEnabled: true,
        mode: 'highlighted_only',
        speakRedemptionEvents: true,
        channelPoints: { enabled: true, rewardId: 'tts-reward' },
        mutedRewardIds: { 'reward-horn': { title: 'Air Horn', by: 'twitch:1', at: null } },
    };
    const redemption = (rewardId, title, userInput) => ({
        id: `redemption-${rewardId}`,
        broadcaster_user_id: '111',
        broadcaster_user_login: 'testchannel',
        user_name: 'TestUser',
        user_login: 'testuser',
        user_id: '4242',
        reward: { id: rewardId, title },
        user_input: userInput,
        status: 'fulfilled',
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockConsumeFragments.mockReturnValue(null);
        mockGetRedemption.mockReturnValue(null);
        mockGetTtsState.mockResolvedValue(highlightedConfig);
    });

    it('still speaks the configured TTS reward', async () => {
        await handleChannelPointsRedemption(
            'channel.channel_points_custom_reward_redemption.add',
            redemption('tts-reward', 'TTS', 'hello from points')
        );
        expect(mockDispatchTtsEvent).toHaveBeenCalledTimes(1);
        expect(mockDispatchTtsEvent.mock.calls[0][1]).toMatchObject({ text: 'hello from points' });
    });

    it('still announces another reward', async () => {
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            redemption('reward-123', 'Hydrate', ''),
            'testchannel',
            highlightedConfig
        );
        expect(mockDispatchTtsEvent).toHaveBeenCalledWith(
            'testchannel',
            expect.objectContaining({ text: 'TestUser redeemed Hydrate' }),
            null
        );
    });

    it('still honors mutedRewardIds and speakRedemptionEvents', async () => {
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            redemption('reward-horn', 'Air Horn', ''),
            'testchannel',
            highlightedConfig
        );
        await handleRedemptionAnnouncement(
            'channel.channel_points_custom_reward_redemption.add',
            redemption('reward-123', 'Hydrate', ''),
            'testchannel',
            { ...highlightedConfig, speakRedemptionEvents: false }
        );
        expect(mockDispatchTtsEvent).not.toHaveBeenCalled();
    });
});
