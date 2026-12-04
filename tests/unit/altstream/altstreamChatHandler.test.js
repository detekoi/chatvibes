// tests/unit/altstream/altstreamChatHandler.test.js
// AltStream chat goes through the same steps as Twitch chat: the ignore list,
// the global opt-out and banned words suppress speech but not commands, the
// mode decides the rest, and the speech is an AltStream viewer's ("as:<id>").

import { jest } from '@jest/globals';
import {
    CHANNEL_NAME, CHANNEL_KEY, CHANNEL_LOGIN, VIEWER_ID, BOT_NAME,
    messageEvent, replyEvent, botMessageEvent,
} from '../../fixtures/altstreamEvents.js';

const channel = { channelName: CHANNEL_NAME, channelKey: CHANNEL_KEY, login: CHANNEL_LOGIN };
const baseConfig = { engineEnabled: true, mode: 'all', emoteMode: 'read', ttsPermissionLevel: 'everyone', ignoredUserIds: {} };

let handleAltStreamChat;
let altStreamRoleTags;
let readAuthor;
let processMessage;
let dispatchTtsEvent;
let getTtsState;
let isViewerGloballyOptedOut;
let getUserEmoteModePreference;
let getBotCredential;
let getChannelEmotes;
let offerSpotlightCandidate;

beforeEach(async () => {
    jest.resetModules();
    processMessage = jest.fn().mockResolvedValue(null);
    dispatchTtsEvent = jest.fn().mockResolvedValue(undefined);
    getTtsState = jest.fn().mockResolvedValue({ ...baseConfig });
    isViewerGloballyOptedOut = jest.fn().mockResolvedValue(false);
    getUserEmoteModePreference = jest.fn().mockResolvedValue(null);
    getBotCredential = jest.fn().mockResolvedValue({ botToken: 'as_bot_x', botName: BOT_NAME });
    getChannelEmotes = jest.fn().mockResolvedValue([]);
    offerSpotlightCandidate = jest.fn();

    jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
        default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }));
    jest.unstable_mockModule('../../../src/components/commands/commandProcessor.js', () => ({
        processMessage,
        hasPermission: jest.fn().mockReturnValue(true),
    }));
    jest.unstable_mockModule('../../../src/components/tts/ttsState.js', () => ({
        getTtsState, getUserEmoteModePreference, isViewerGloballyOptedOut,
    }));
    jest.unstable_mockModule('../../../src/lib/ttsDispatch.js', () => ({ dispatchTtsEvent }));
    jest.unstable_mockModule('../../../src/lib/emotes/index.js', () => ({
        isGeminiAvailable: () => false,
        processMessageWithEmoteDescriptions: jest.fn(),
        describeEmoteFromUrl: jest.fn(),
    }));
    jest.unstable_mockModule('../../../src/lib/spotlight/spotlightBuffer.js', () => ({ offerSpotlightCandidate }));
    jest.unstable_mockModule('../../../src/components/altstream/altstreamClient.js', () => ({
        getBotCredential,
        getChannelEmotes,
        idText: v => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''),
    }));

    ({ handleAltStreamChat, altStreamRoleTags, readAuthor } = await import('../../../src/components/altstream/chatHandler.js'));
});

const lastDispatch = () => dispatchTtsEvent.mock.calls.at(-1);

describe('a chat message', () => {
    it('is spoken as the AltStream viewer, keyed by its message id', async () => {
        await handleAltStreamChat(messageEvent(), channel);
        expect(dispatchTtsEvent).toHaveBeenCalledTimes(1);
        const [channelName, data, shared] = lastDispatch();
        expect(channelName).toBe(CHANNEL_NAME);
        expect(shared).toBeNull();
        expect(data).toEqual(expect.objectContaining({
            text: 'hello chat',
            user: 'viewerone',
            userId: VIEWER_ID,
            type: 'chat',
            messageId: '347728344',
            platform: 'altstream',
        }));
        // Viewer preferences come from the AltStream viewer's own record.
        expect(getUserEmoteModePreference).toHaveBeenCalledWith(`as:${VIEWER_ID}`);
        expect(isViewerGloballyOptedOut).toHaveBeenCalledWith(`as:${VIEWER_ID}`);
    });

    it('runs through the command processor with AltStream role tags', async () => {
        await handleAltStreamChat(messageEvent({ text: '!tts status', roles: { moderator: true, channelSubscriber: true } }), channel);
        expect(processMessage).toHaveBeenCalledTimes(1);
        const [name, tags, text, eventData] = processMessage.mock.calls[0];
        expect(name).toBe(CHANNEL_NAME);
        expect(text).toBe('!tts status');
        expect(tags).toEqual(expect.objectContaining({
            username: 'viewerone',
            'display-name': 'ViewerOne',
            'user-id': `as:${VIEWER_ID}`,
            id: '347728344',
            mod: true,
            subscriber: true,
            vip: false,
            badges: { moderator: '1', subscriber: '1' },
        }));
        expect(eventData.platform).toBe('altstream');
        expect(typeof eventData.emoteProcessor).toBe('function');
    });

    it('strips the @mention that starts a reply', async () => {
        await handleAltStreamChat(replyEvent({ text: '@Streamer good point' }), channel);
        expect(lastDispatch()[1].text).toBe('good point');
    });

    it('is not spoken in command mode', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, mode: 'command' });
        await handleAltStreamChat(messageEvent(), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('goes to the spotlight buffer in spotlight mode, keyed by the channel key', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, mode: 'spotlight' });
        await handleAltStreamChat(messageEvent(), channel);
        expect(offerSpotlightCandidate).toHaveBeenCalledWith(expect.objectContaining({
            broadcasterId: CHANNEL_KEY,
            channelName: CHANNEL_NAME,
            platform: 'altstream',
            userId: `as:${VIEWER_ID}`,
        }));
    });

    it('skips a system message and one with no author id', async () => {
        await handleAltStreamChat(messageEvent({ source: 'system' }), channel);
        await handleAltStreamChat(messageEvent({ author: { id: undefined } }), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
        expect(processMessage).not.toHaveBeenCalled();
    });
});

describe('suppressed speech', () => {
    it('honours the ignore list by AltStream id, but still runs commands', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, ignoredUserIds: { [`altstream:${VIEWER_ID}`]: { label: 'ViewerOne' } } });
        await handleAltStreamChat(messageEvent({ text: '!tts ignore del' }), channel);
        expect(processMessage).toHaveBeenCalledTimes(1);
        await handleAltStreamChat(messageEvent({ text: 'hello' }), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('does not let a Twitch entry with the same id silence an AltStream viewer', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, ignoredUserIds: { [`twitch:${VIEWER_ID}`]: {} } });
        await handleAltStreamChat(messageEvent(), channel);
        expect(dispatchTtsEvent).toHaveBeenCalledTimes(1);
    });

    it('honours the global opt-out', async () => {
        isViewerGloballyOptedOut.mockResolvedValue(true);
        await handleAltStreamChat(messageEvent(), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('holds back "!tts <text>" from an opted-out viewer before any command runs', async () => {
        isViewerGloballyOptedOut.mockResolvedValue(true);
        await handleAltStreamChat(messageEvent({ text: '!tts hello' }), channel);
        expect(processMessage).not.toHaveBeenCalled();
    });

    it('drops a message with a banned word', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, bannedWords: ['badword'] });
        await handleAltStreamChat(messageEvent({ text: 'this is a badword' }), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('speaks nothing with the engine off, but runs commands', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, engineEnabled: false });
        await handleAltStreamChat(messageEvent({ text: '!tts on' }), channel);
        expect(processMessage).toHaveBeenCalledTimes(1);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });
});

describe('bot messages', () => {
    it('skips another bot by default, and runs none of its commands', async () => {
        await handleAltStreamChat(botMessageEvent('otherbot', '!tts hello'), channel);
        expect(processMessage).not.toHaveBeenCalled();
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('reads another bot when the channel turned readBotMessages on', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, readBotMessages: true });
        await handleAltStreamChat(botMessageEvent('otherbot', 'beep boop'), channel);
        expect(dispatchTtsEvent).toHaveBeenCalledTimes(1);
        expect(lastDispatch()[1]).toEqual(expect.objectContaining({ text: 'beep boop', userId: 'otherbot' }));
    });

    it('always skips its own messages, even with readBotMessages on', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, readBotMessages: true });
        await handleAltStreamChat(botMessageEvent(BOT_NAME, 'my own reply'), channel);
        expect(getBotCredential).toHaveBeenCalledWith(CHANNEL_KEY);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });
});

describe('emotes and stickers', () => {
    const emotes = [{ name: 'parfaitHype', url: 'https://altstream.online/emotes/hype.png' }];

    it('drops channel emote names in skip mode', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, emoteMode: 'skip' });
        getChannelEmotes.mockResolvedValue(emotes);
        await handleAltStreamChat(messageEvent({ text: 'so good parfaitHype' }), channel);
        expect(getChannelEmotes).toHaveBeenCalledWith(CHANNEL_LOGIN);
        expect(lastDispatch()[1].text).toBe('so good');
    });

    it('keeps emote names in read mode', async () => {
        getChannelEmotes.mockResolvedValue(emotes);
        await handleAltStreamChat(messageEvent({ text: 'so good parfaitHype' }), channel);
        expect(lastDispatch()[1].text).toBe('so good parfaitHype');
    });

    it('reads a sticker by name in read mode, even with no text', async () => {
        await handleAltStreamChat(messageEvent({ text: '', sticker: { url: 'https://altstream.online/stickers/hype.png', name: 'hype' } }), channel);
        expect(lastDispatch()[1].text).toBe('hype');
    });

    it('drops a sticker in skip mode', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, emoteMode: 'skip' });
        await handleAltStreamChat(messageEvent({ text: 'look', sticker: { url: 'https://altstream.online/s.png', name: 'hype' } }), channel);
        expect(lastDispatch()[1].text).toBe('look');
    });

    it('puts the emote images on a spotlight card', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, mode: 'spotlight' });
        getChannelEmotes.mockResolvedValue(emotes);
        await handleAltStreamChat(messageEvent({ text: 'wow parfaitHype' }), channel);
        await offerSpotlightCandidate.mock.calls[0][0].speak();
        expect(lastDispatch()[1].display.parts).toEqual([
            { type: 'text', text: 'wow ' },
            { type: 'emote', name: 'parfaitHype', src: 'https://altstream.online/emotes/hype.png' },
        ]);
    });
});

describe('highlight events', () => {
    it('are spoken as a highlight in highlighted_only mode, and run no command', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, mode: 'highlighted_only' });
        await handleAltStreamChat(messageEvent({ text: '!tts hi there' }), channel, { isHighlight: true });
        expect(processMessage).not.toHaveBeenCalled();
        expect(lastDispatch()[1]).toEqual(expect.objectContaining({ type: 'highlight', text: '!tts hi there' }));
    });

    it('are left to the plain message in every other mode', async () => {
        await handleAltStreamChat(messageEvent(), channel, { isHighlight: true });
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });

    it('a plain message is not spoken in highlighted_only mode', async () => {
        getTtsState.mockResolvedValue({ ...baseConfig, mode: 'highlighted_only' });
        await handleAltStreamChat(messageEvent(), channel);
        expect(dispatchTtsEvent).not.toHaveBeenCalled();
    });
});

describe('role tags', () => {
    it('take the broadcaster from the platform role only', () => {
        const tags = altStreamRoleTags(readAuthor(messageEvent({ roles: { broadcaster: true } })), 'm1');
        expect(tags.badges).toEqual({ broadcaster: '1' });
        expect(tags.mod).toBe(true);
    });

    it('do not count an AltStream-wide subscriber as a channel subscriber', () => {
        const tags = altStreamRoleTags(readAuthor(messageEvent({ roles: { altstreamSubscriber: true } })), 'm1');
        expect(tags.subscriber).toBe(false);
        expect(tags.badges).toEqual({});
    });
});
