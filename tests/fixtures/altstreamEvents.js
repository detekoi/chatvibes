// tests/fixtures/altstreamEvents.js
// AltStream webhook bodies. `message` and `reply` are the shapes seen live; the
// other event types are from the documentation and have not been seen.

export const CHANNEL_LOGIN = 'parfaitfair';
export const CHANNEL_NAME = 'as:parfaitfair';
export const CHANNEL_KEY = 'as:3f1c2b7e-1d2a-4c5b-9e8f-0a1b2c3d4e5f';
export const VIEWER_ID = '8a6e0f6c-5b1d-4f0e-9a43-2b7d9c1e0f11';
export const BOT_NAME = 'wildcattts';

/** A live `message` event, with the given changes. */
export function messageEvent({ id = '347728344', text = 'hello chat', author = {}, roles = {}, sticker, source = 'local' } = {}) {
    return {
        id,
        type: 'message',
        source,
        sentAt: 1796345756619,
        sourceChannel: CHANNEL_LOGIN,
        author: {
            id: VIEWER_ID,
            displayName: 'ViewerOne',
            channelName: 'viewerone',
            pronouns: 'they/them',
            color: '#38bdf8',
            badges: [],
            ...author,
            roles: {
                broadcaster: false,
                moderator: false,
                channelSubscriber: false,
                altstreamSubscriber: false,
                follower: true,
                isBot: false,
                ...roles,
            },
        },
        message: { id, text, ...(sticker ? { sticker } : {}) },
    };
}

/** A live `reply` event. */
export function replyEvent(options = {}) {
    return {
        ...messageEvent(options),
        type: 'reply',
        reply: {
            messageId: '347728300',
            messageAuthorDisplayName: 'Streamer',
            messageAuthorChannelName: CHANNEL_LOGIN,
        },
    };
}

/** A message written by a bot: author.id is the lowercased bot name. */
export function botMessageEvent(botName, text = 'beep') {
    return messageEvent({
        text,
        author: { id: botName, displayName: botName, channelName: botName, pronouns: undefined },
        roles: { isBot: true, follower: false },
    });
}

/** The webhook body that the Wildcat chat proxy posts. */
export function webhookBody(type, event, { eventId = String(event?.id ?? 'e1'), login = CHANNEL_LOGIN } = {}) {
    return {
        id: `as:${login}:${type}:${eventId}`,
        platform: 'altstream',
        type,
        channel: { login },
        event,
        sentAt: new Date().toISOString(),
    };
}
