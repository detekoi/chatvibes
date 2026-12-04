// tests/unit/altstream/altstreamCommands.test.js
// Commands typed in AltStream chat run through the real command processor, and
// their replies reach AltStream chat through the chat sender, never Twitch.
// "!tts <text>", "!tts ignore", "!tts ignored", "!tts redeems" and "!tts emote"
// act on the AltStream viewer and the AltStream channel. "!tts preferences" names
// the chat commands, and the personal voice commands write under "as:<id>".

import { jest } from '@jest/globals';
import {
    CHANNEL_NAME, CHANNEL_KEY, CHANNEL_LOGIN, VIEWER_ID,
    messageEvent,
} from '../../fixtures/altstreamEvents.js';

const channel = { channelName: CHANNEL_NAME, channelKey: CHANNEL_KEY, login: CHANNEL_LOGIN };
const BOB_ID = '0b0b0b0b-1111-4222-8333-944444444444';

let handleAltStreamChat;
let config;
let dispatchTtsEvent;
let sendToChannel;
let twitchSendMessage;
let addIgnoredUser;
let muteReward;
let getUserInChannel;
let listChannelRewards;
let getUsersByLogin;
let updateGlobalUserPreferences;
let setGlobalUserPreference;
let clearGlobalUserPreference;

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

beforeEach(async () => {
    jest.resetModules();
    config = { engineEnabled: true, mode: 'command', emoteMode: 'read', ttsPermissionLevel: 'everyone', botRespondsInChat: true, ignoredUserIds: {}, mutedRewardIds: {} };
    dispatchTtsEvent = jest.fn().mockResolvedValue(undefined);
    sendToChannel = jest.fn().mockResolvedValue(true);
    twitchSendMessage = jest.fn().mockResolvedValue(true);
    addIgnoredUser = jest.fn().mockResolvedValue(true);
    muteReward = jest.fn().mockResolvedValue(true);
    getUserInChannel = jest.fn().mockResolvedValue({ id: BOB_ID, displayName: 'Bob', channelName: 'bob', pronouns: null, roles: {} });
    listChannelRewards = jest.fn().mockResolvedValue([{ id: '5', title: 'Air Horn', cost: 3 }, { id: '7', title: 'Read My Message', cost: 10 }]);
    getUsersByLogin = jest.fn().mockResolvedValue([]);
    updateGlobalUserPreferences = jest.fn().mockResolvedValue(true);
    setGlobalUserPreference = jest.fn().mockResolvedValue(true);
    clearGlobalUserPreference = jest.fn().mockResolvedValue(true);

    jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
        default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }));
    jest.unstable_mockModule('../../../src/components/tts/ttsState.js', () => ({
        getTtsState: jest.fn(async () => config),
        getUserEmoteModePreference: jest.fn().mockResolvedValue(null),
        isViewerGloballyOptedOut: jest.fn().mockResolvedValue(false),
        addIgnoredUser,
        removeIgnoredUser: jest.fn().mockResolvedValue(true),
        muteReward,
        unmuteReward: jest.fn().mockResolvedValue(true),
        getGlobalUserPreferences: jest.fn().mockResolvedValue({}),
        updateGlobalUserPreferences,
        setGlobalUserPreference,
        clearGlobalUserPreference,
    }));
    jest.unstable_mockModule('../../../src/components/tts/ttsService.js', () => ({
        getAvailableVoices: jest.fn().mockResolvedValue([{ id: 'puck', name: 'Puck' }]),
    }));
    jest.unstable_mockModule('../../../src/lib/ttsDispatch.js', () => ({ dispatchTtsEvent }));
    jest.unstable_mockModule('../../../src/lib/emotes/index.js', () => ({
        isGeminiAvailable: () => false,
        processMessageWithEmoteDescriptions: jest.fn(),
        describeEmoteFromUrl: jest.fn(),
        findEmoteDescriptionsByName: jest.fn(),
        invalidateEmoteDescription: jest.fn(),
        setEmoteDescription: jest.fn(),
    }));
    jest.unstable_mockModule('../../../src/lib/spotlight/spotlightBuffer.js', () => ({ offerSpotlightCandidate: jest.fn() }));
    jest.unstable_mockModule('../../../src/components/twitch/chatClient.js', () => ({ sendMessage: twitchSendMessage }));
    jest.unstable_mockModule('../../../src/lib/timeUtils.js', () => ({ sleep: jest.fn().mockResolvedValue() }));
    jest.unstable_mockModule('../../../src/components/twitch/helixClient.js', () => ({
        getUsersByLogin,
        getBroadcasterIdByLogin: jest.fn(),
        getChannelEmotes: jest.fn(),
    }));
    jest.unstable_mockModule('../../../src/components/twitch/customRewards.js', () => ({
        listCustomRewards: jest.fn(),
        RewardListError: class extends Error {},
    }));
    jest.unstable_mockModule('../../../src/lib/rewardMatcherApi.js', () => ({ pickRewardWithGemini: jest.fn().mockResolvedValue(null) }));
    jest.unstable_mockModule('../../../src/components/youtube/ytChatClient.js', () => ({ findRecentYouTubeChatter: jest.fn() }));
    jest.unstable_mockModule('../../../src/lib/allowList.js', () => ({ getChannelIdFromName: jest.fn(() => CHANNEL_KEY) }));
    jest.unstable_mockModule('../../../src/components/altstream/altstreamClient.js', () => ({
        sendToChannel,
        getUserInChannel,
        listChannelRewards,
        getBotCredential: jest.fn().mockResolvedValue(null),
        getChannelEmotes: jest.fn().mockResolvedValue([]),
        idText: v => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''),
    }));

    const say = (await import('../../../src/components/commands/tts/say.js')).default;
    const ignore = (await import('../../../src/components/commands/tts/ignoreUser.js')).default;
    const listIgnored = (await import('../../../src/components/commands/tts/listIgnored.js')).default;
    const redeems = (await import('../../../src/components/commands/tts/redeems.js')).default;
    const emote = (await import('../../../src/components/commands/tts/emote.js')).default;
    const preferences = (await import('../../../src/components/commands/tts/preferences.js')).default;
    const voice = (await import('../../../src/components/commands/tts/voice.js')).default;
    const pitch = (await import('../../../src/components/commands/tts/pitch.js')).default;
    const speed = (await import('../../../src/components/commands/tts/speed.js')).default;
    const style = (await import('../../../src/components/commands/tts/style.js')).default;
    const sub = { ping: null, ignore, ignored: listIgnored, redeems, emote, preferences, voice, pitch, speed, style };
    jest.unstable_mockModule('../../../src/components/commands/handlers/index.js', () => ({
        default: {
            myvoice: { name: 'myvoice', permission: 'everyone', execute: ctx => preferences.execute(ctx) },
            tts: {
                name: 'tts',
                permission: 'everyone',
                execute: async (ctx) => {
                    const [first, ...rest] = ctx.args;
                    if (first === 'ping') return ctx.reply('pong');
                    const handler = sub[first];
                    if (handler) {
                        if (handler.permission === 'moderator' && !ctx.user.mod) return undefined;
                        return handler.execute({ ...ctx, args: rest });
                    }
                    return say.execute(ctx);
                },
            },
        },
    }));

    ({ handleAltStreamChat } = await import('../../../src/components/altstream/chatHandler.js'));
});

const mod = { roles: { moderator: true } };

it('a command reply goes to AltStream chat as a reply, never to Twitch', async () => {
    await handleAltStreamChat(messageEvent({ text: '!tts ping' }), channel);
    await settle();
    expect(sendToChannel).toHaveBeenCalledWith(`#${CHANNEL_NAME}`, 'pong', { replyToId: '347728344' });
    expect(twitchSendMessage).not.toHaveBeenCalled();
});

it('"!tts <text>" is spoken as the AltStream viewer', async () => {
    await handleAltStreamChat(messageEvent({ text: '!tts hello there' }), channel);
    expect(dispatchTtsEvent).toHaveBeenCalledWith(CHANNEL_NAME, expect.objectContaining({
        text: 'hello there',
        type: 'command_say',
        userId: `as:${VIEWER_ID}`,
        messageId: '347728344',
        platform: 'altstream',
    }));
});

it('"!tts <text>" is silent for a viewer on the ignore list by AltStream id', async () => {
    // A second guard in say.js, for a path that reaches it past the chat handler.
    config.ignoredUserIds = { [`altstream:${VIEWER_ID}`]: {} };
    const say = (await import('../../../src/components/commands/tts/say.js')).default;
    await say.execute({
        channel: `#${CHANNEL_NAME}`,
        user: { username: 'viewerone', 'user-id': `as:${VIEWER_ID}`, id: 'm9' },
        args: ['hi'],
        replyToId: 'm9',
        t: k => k,
        eventData: {},
    });
    expect(dispatchTtsEvent).not.toHaveBeenCalled();
});

it('"!tts ignore add <login>" resolves the login on AltStream and stores altstream:<id>', async () => {
    await handleAltStreamChat(messageEvent({ text: '!tts ignore add bob', ...mod }), channel);
    await settle();
    expect(getUserInChannel).toHaveBeenCalledWith(CHANNEL_NAME, 'bob');
    expect(getUsersByLogin).not.toHaveBeenCalled();
    expect(addIgnoredUser).toHaveBeenCalledWith(CHANNEL_NAME, `altstream:${BOB_ID}`, 'Bob',
        expect.objectContaining({ source: 'moderator', by: `altstream:${VIEWER_ID}` }));
    expect(sendToChannel).toHaveBeenCalledWith(`#${CHANNEL_NAME}`, 'Bob will now be ignored by TTS.', { replyToId: '347728344' });
});

it('"!tts ignore add <login>" says so when AltStream has no such user', async () => {
    getUserInChannel.mockResolvedValue(null);
    await handleAltStreamChat(messageEvent({ text: '!tts ignore add nobody', ...mod }), channel);
    await settle();
    expect(addIgnoredUser).not.toHaveBeenCalled();
    expect(sendToChannel).toHaveBeenCalledWith(`#${CHANNEL_NAME}`, 'No AltStream account named "nobody" exists.', expect.anything());
});

it('a viewer can opt themselves out with their AltStream id', async () => {
    await handleAltStreamChat(messageEvent({ text: '!tts ignore viewerone' }), channel);
    await settle();
    expect(addIgnoredUser).toHaveBeenCalledWith(CHANNEL_NAME, `altstream:${VIEWER_ID}`, 'ViewerOne',
        expect.objectContaining({ source: 'self' }));
});

it('"!tts ignored" marks only entries of another platform', async () => {
    config.ignoredUserIds = {
        [`altstream:${BOB_ID}`]: { label: 'Bob', source: 'moderator' },
        'twitch:42': { label: 'TwitchPerson', source: 'moderator' },
    };
    await handleAltStreamChat(messageEvent({ text: '!tts ignored', ...mod }), channel);
    await settle();
    const text = sendToChannel.mock.calls.map(c => c[1]).join(' ');
    expect(text).toContain('Bob');
    expect(text).not.toContain('Bob (');
    expect(text).toContain('TwitchPerson (Twitch)');
});

it('"!tts redeems mute" lists the AltStream rewards and mutes by AltStream reward id', async () => {
    await handleAltStreamChat(messageEvent({ text: '!tts redeems mute Air Horn', ...mod }), channel);
    await settle();
    expect(listChannelRewards).toHaveBeenCalledWith(CHANNEL_LOGIN);
    expect(muteReward).toHaveBeenCalledWith(CHANNEL_NAME, '5', expect.objectContaining({ title: 'Air Horn', by: `altstream:${VIEWER_ID}` }));
});

it('"!tts redeems mute" refuses the AltStream TTS reward', async () => {
    config.altstreamTtsRewardId = '7';
    await handleAltStreamChat(messageEvent({ text: '!tts redeems mute Read My Message', ...mod }), channel);
    await settle();
    expect(muteReward).not.toHaveBeenCalled();
});

it('"!tts emote" says it is not available on AltStream', async () => {
    await handleAltStreamChat(messageEvent({ text: '!tts emote parfaitHype', ...mod }), channel);
    await settle();
    expect(sendToChannel).toHaveBeenCalledWith(`#${CHANNEL_NAME}`, 'You cannot change emote descriptions on AltStream.', expect.anything());
});

describe('personal voice settings', () => {
    const settingsUrl = /viewer-settings\.html/;

    it.each(['!tts preferences', '!myvoice'])('"%s" names the chat commands and sends no link', async (text) => {
        await handleAltStreamChat(messageEvent({ text }), channel);
        await settle();
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        const [target, reply, options] = sendToChannel.mock.calls[0];
        expect(target).toBe(`#${CHANNEL_NAME}`);
        expect(options).toEqual({ replyToId: '347728344' });
        expect(reply).not.toMatch(settingsUrl);
        expect(reply).not.toContain('http');
        for (const command of ['!tts voice <voice_id>', '!tts pitch', '!tts speed', '!tts language', '!tts style']) {
            expect(reply).toContain(command);
        }
        expect(reply.length).toBeLessThanOrEqual(500);
        expect(twitchSendMessage).not.toHaveBeenCalled();
    });

    it('"!tts preferences" says the streamer turned personal settings off, and nothing else', async () => {
        config.allowViewerPreferences = false;
        await handleAltStreamChat(messageEvent({ text: '!tts preferences' }), channel);
        await settle();
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        expect(sendToChannel.mock.calls[0][1]).toBe('The streamer has disabled personal voice settings for this channel.');
    });

    it('"!tts preferences" on a Twitch channel still sends the settings link', async () => {
        const preferences = (await import('../../../src/components/commands/tts/preferences.js')).default;
        const { getTranslator } = await import('../../../src/i18n/index.js');
        await preferences.execute({
            channel: '#twitchchannel',
            user: { username: 'viewerone', 'user-id': '4242' },
            args: [],
            replyToId: 'm1',
            t: getTranslator('en'),
        });
        await settle();
        expect(twitchSendMessage).toHaveBeenCalledTimes(1);
        const [target, reply] = twitchSendMessage.mock.calls[0];
        expect(target).toBe('#twitchchannel');
        expect(reply).toMatch(/viewer-settings\.html\?channel=twitchchannel/);
        expect(sendToChannel).not.toHaveBeenCalled();
    });

    const key = `as:${VIEWER_ID}`;

    // The key is the whole as:<id> string, never the bare id or the login.
    const expectKeyedByAltStreamId = (mock) => {
        expect(mock).toHaveBeenCalled();
        for (const [userId] of mock.mock.calls) {
            expect(userId).toBe(key);
            expect(userId).not.toBe(VIEWER_ID);
            expect(userId).not.toBe('viewerone');
        }
    };

    it('"!tts voice <id>" writes the voice under as:<id>', async () => {
        await handleAltStreamChat(messageEvent({ text: '!tts voice puck' }), channel);
        await settle();
        expectKeyedByAltStreamId(updateGlobalUserPreferences);
        expect(updateGlobalUserPreferences).toHaveBeenCalledWith(
            key, { set: { voiceId: 'puck' }, clear: ['voiceStyle', 'voiceLanguage'] }, 'viewerone');
        expect(sendToChannel).toHaveBeenCalledWith(`#${CHANNEL_NAME}`, 'Your TTS voice has been set to: puck.', expect.anything());
    });

    it('"!tts pitch" writes the pitch under as:<id>', async () => {
        await handleAltStreamChat(messageEvent({ text: '!tts pitch 3' }), channel);
        await settle();
        expectKeyedByAltStreamId(setGlobalUserPreference);
        expect(setGlobalUserPreference).toHaveBeenCalledWith(key, 'pitch', 3, 'viewerone');
    });

    it('"!tts speed" writes the speed under as:<id>', async () => {
        await handleAltStreamChat(messageEvent({ text: '!tts speed 1.5' }), channel);
        await settle();
        expectKeyedByAltStreamId(setGlobalUserPreference);
        expect(setGlobalUserPreference).toHaveBeenCalledWith(key, 'speed', 1.5, 'viewerone');
    });

    it('"!tts style" writes the style under as:<id>', async () => {
        await handleAltStreamChat(messageEvent({ text: '!tts style whispering' }), channel);
        await settle();
        expectKeyedByAltStreamId(updateGlobalUserPreferences);
        expect(updateGlobalUserPreferences).toHaveBeenCalledWith(key, { set: { style: 'whispering' }, clear: ['emotion'] }, 'viewerone');
    });

    it('"!tts pitch reset" clears the pitch under as:<id>', async () => {
        await handleAltStreamChat(messageEvent({ text: '!tts pitch reset' }), channel);
        await settle();
        expectKeyedByAltStreamId(clearGlobalUserPreference);
        expect(clearGlobalUserPreference).toHaveBeenCalledWith(key, 'pitch');
    });
});
