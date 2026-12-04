// tests/unit/chatMode.test.js
// decideChatSpeech: what the channel's mode does with one chat message, for every
// platform. The Twitch chat handler and the YouTube chat client act on its answer
// (their own suites pin the end-to-end behavior); these tests pin the rules and the
// places where the platforms differ.

import { jest } from '@jest/globals';

jest.unstable_mockModule('../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { decideChatSpeech } = await import('../../src/lib/chatMode.js');

const message = (overrides = {}) => ({
    platform: 'twitch',
    channel: 'chan',
    user: { id: '1', login: 'viewer', displayName: 'Viewer', roles: {} },
    text: 'hello there',
    messageId: 'm1',
    bits: 0,
    isHighlight: false,
    rewardId: null,
    commandName: null,
    inlineSay: false,
    ...overrides,
});
const config = (overrides = {}) => ({ mode: 'all', ttsPermissionLevel: 'everyone', ...overrides });
const allow = () => true;
const deny = () => false;

describe('decideChatSpeech: plain chat by mode', () => {
    it('reads chat in all mode', () => {
        expect(decideChatSpeech(message(), config(), { checkPermission: allow })).toEqual({ action: 'speak', type: 'chat' });
    });

    it.each(['command', 'bits_points_only', 'highlighted_only'])('leaves chat silent in %s mode', (mode) => {
        expect(decideChatSpeech(message(), config({ mode }), { checkPermission: allow }).action).toBe('skip');
    });

    it('offers chat to the spotlight buffer in spotlight mode', () => {
        expect(decideChatSpeech(message(), config({ mode: 'spotlight' }), { checkPermission: allow })).toEqual({ action: 'spotlight' });
    });

    it('never offers a message that starts with ! in spotlight mode', () => {
        const decision = decideChatSpeech(message({ text: '  !lurk' }), config({ mode: 'spotlight', readCommandMessages: true }), { checkPermission: allow });
        expect(decision.action).toBe('skip');
    });

    it('skips a ! message in all mode only when readCommandMessages is off', () => {
        expect(decideChatSpeech(message({ text: '!lurk' }), config({ readCommandMessages: false }), { checkPermission: allow }).action).toBe('skip');
        expect(decideChatSpeech(message({ text: '!lurk' }), config(), { checkPermission: allow }).action).toBe('speak');
    });

    it('applies ttsPermissionLevel in all and spotlight mode', () => {
        const checkPermission = jest.fn(deny);
        expect(decideChatSpeech(message(), config({ ttsPermissionLevel: 'subs' }), { checkPermission }).action).toBe('skip');
        expect(checkPermission).toHaveBeenCalledWith('subscriber');
        expect(decideChatSpeech(message(), config({ mode: 'spotlight', ttsPermissionLevel: 'mods' }), { checkPermission }).action).toBe('skip');
        expect(checkPermission).toHaveBeenCalledWith('moderator');
    });

    it('asks the permission check for "everyone" too, as the Twitch handler always did', () => {
        const checkPermission = jest.fn(deny);
        expect(decideChatSpeech(message(), config(), { checkPermission }).action).toBe('skip');
        expect(checkPermission).toHaveBeenCalledWith('everyone');
    });

    it('denies an unrecognized ttsPermissionLevel without asking', () => {
        const checkPermission = jest.fn(allow);
        expect(decideChatSpeech(message(), config({ ttsPermissionLevel: 'bogus' }), { checkPermission }).action).toBe('skip');
        expect(checkPermission).not.toHaveBeenCalled();
    });

    it('does not ask for permission in modes where it does not apply', () => {
        const checkPermission = jest.fn(allow);
        decideChatSpeech(message(), config({ mode: 'command' }), { checkPermission });
        decideChatSpeech(message({ bits: 100 }), config(), { checkPermission });
        decideChatSpeech(message({ isHighlight: true }), config({ mode: 'highlighted_only' }), { checkPermission });
        expect(checkPermission).not.toHaveBeenCalled();
    });

    it('leaves Twitch chat silent in a mode it does not know', () => {
        expect(decideChatSpeech(message(), config({ mode: 'mystery' }), { checkPermission: allow }).action).toBe('skip');
    });

    it('defaults the permission check to the roles on the message', () => {
        const mod = message({ user: { id: '1', login: 'm', displayName: 'M', roles: { badges: { moderator: true } } } });
        expect(decideChatSpeech(mod, config({ ttsPermissionLevel: 'mods' })).action).toBe('speak');
        expect(decideChatSpeech(message(), config({ ttsPermissionLevel: 'mods' })).action).toBe('skip');
    });
});

describe('decideChatSpeech: commands', () => {
    it('reads another command aloud in all mode', () => {
        expect(decideChatSpeech(message({ text: '!myvoice', commandName: 'myvoice' }), config(), { checkPermission: allow }))
            .toEqual({ action: 'speak', type: 'command' });
    });

    it('does not read a command when readCommandMessages is off', () => {
        expect(decideChatSpeech(message({ text: '!myvoice', commandName: 'myvoice' }), config({ readCommandMessages: false })).action).toBe('skip');
    });

    it('never reads a !tts command back', () => {
        expect(decideChatSpeech(message({ text: '!tts hi', commandName: 'tts' }), config()).action).toBe('skip');
    });

    it.each(['command', 'spotlight', 'highlighted_only', 'bits_points_only'])('does not read a command in %s mode', (mode) => {
        expect(decideChatSpeech(message({ text: '!myvoice', commandName: 'myvoice' }), config({ mode })).action).toBe('skip');
    });

    it('checks no permission for a command', () => {
        const checkPermission = jest.fn(deny);
        decideChatSpeech(message({ text: '!myvoice', commandName: 'myvoice' }), config(), { checkPermission });
        expect(checkPermission).not.toHaveBeenCalled();
    });
});

describe('decideChatSpeech: inline "!tts <text>" (no command processing)', () => {
    const say = (overrides = {}) => message({ platform: 'youtube', text: 'hello', inlineSay: true, ...overrides });

    it.each(['all', 'command', 'spotlight'])('speaks it in %s mode', (mode) => {
        expect(decideChatSpeech(say(), config({ mode }))).toEqual({ action: 'speak', type: 'command_say' });
    });

    it.each(['bits_points_only', 'highlighted_only'])('stays silent in %s mode', (mode) => {
        expect(decideChatSpeech(say(), config({ mode })).action).toBe('skip');
    });

    it('applies ttsPermissionLevel', () => {
        expect(decideChatSpeech(say(), config({ mode: 'command', ttsPermissionLevel: 'mods' })).action).toBe('skip');
        expect(decideChatSpeech(say({ user: { id: 'UC1', login: null, displayName: 'Owner', roles: { badges: { broadcaster: true } } } }),
            config({ mode: 'command', ttsPermissionLevel: 'mods' })).action).toBe('speak');
        expect(decideChatSpeech(say(), config({ mode: 'command', ttsPermissionLevel: 'bogus' })).action).toBe('skip');
    });
});

describe('decideChatSpeech: cheers and highlights', () => {
    it('reads a cheer in any mode, without a permission check', () => {
        const checkPermission = jest.fn(deny);
        for (const mode of ['all', 'command', 'bits_points_only', 'highlighted_only', 'spotlight']) {
            expect(decideChatSpeech(message({ bits: 100 }), config({ mode, ttsPermissionLevel: 'mods' }), { checkPermission }))
                .toEqual({ action: 'speak', type: 'cheer_tts' });
        }
        expect(checkPermission).not.toHaveBeenCalled();
    });

    it('skips a cheer below bitsMinimumAmount', () => {
        expect(decideChatSpeech(message({ bits: 50 }), config({ bitsMinimumAmount: 100 })).action).toBe('skip');
    });

    it('skips a cheer when readCheerMessages is off, except in bits_points_only mode', () => {
        expect(decideChatSpeech(message({ bits: 100 }), config({ readCheerMessages: false })).action).toBe('skip');
        expect(decideChatSpeech(message({ bits: 100 }), config({ mode: 'bits_points_only', readCheerMessages: false })).action).toBe('speak');
    });

    it('reads a highlighted cheer the cheer rules skip as a highlight in highlighted_only mode', () => {
        expect(decideChatSpeech(message({ bits: 5, isHighlight: true }), config({ mode: 'highlighted_only', bitsMinimumAmount: 100 })))
            .toEqual({ action: 'speak', type: 'highlight' });
    });

    it('reads a highlight in highlighted_only mode and treats it as chat elsewhere', () => {
        expect(decideChatSpeech(message({ isHighlight: true }), config({ mode: 'highlighted_only' }))).toEqual({ action: 'speak', type: 'highlight' });
        expect(decideChatSpeech(message({ isHighlight: true }), config({ mode: 'all' }), { checkPermission: allow })).toEqual({ action: 'speak', type: 'chat' });
        expect(decideChatSpeech(message({ isHighlight: true }), config({ mode: 'command' })).action).toBe('skip');
    });

    it('leaves a reward redemption to the redemption path', () => {
        expect(decideChatSpeech(message({ rewardId: 'r1', bits: 100 }), config()).action).toBe('skip');
    });
});

describe('decideChatSpeech: where the platforms differ', () => {
    it('does not apply ttsPermissionLevel to YouTube chat in all mode, as before', () => {
        const checkPermission = jest.fn(deny);
        expect(decideChatSpeech(message({ platform: 'youtube' }), config({ ttsPermissionLevel: 'mods' }), { checkPermission }))
            .toEqual({ action: 'speak', type: 'chat' });
        expect(checkPermission).not.toHaveBeenCalled();
    });

    it('still applies it to YouTube chat in spotlight mode', () => {
        expect(decideChatSpeech(message({ platform: 'youtube' }), config({ mode: 'spotlight', ttsPermissionLevel: 'mods' })).action).toBe('skip');
    });

    it('reads YouTube chat in a mode it does not know, as before', () => {
        expect(decideChatSpeech(message({ platform: 'youtube' }), config({ mode: 'mystery' }))).toEqual({ action: 'speak', type: 'chat' });
        expect(decideChatSpeech(message({ platform: 'youtube' }), config({ mode: 'command' })).action).toBe('skip');
    });

    it('gives AltStream the Twitch rules', () => {
        const checkPermission = jest.fn(deny);
        expect(decideChatSpeech(message({ platform: 'altstream', channel: 'as:chan' }), config({ ttsPermissionLevel: 'subs' }), { checkPermission }).action).toBe('skip');
        expect(checkPermission).toHaveBeenCalledWith('subscriber');
        expect(decideChatSpeech(message({ platform: 'altstream', channel: 'as:chan' }), config({ mode: 'mystery' })).action).toBe('skip');
    });

    it('does not make an AltStream author the broadcaster by name', () => {
        const author = message({
            platform: 'altstream', channel: 'as:chan',
            user: { id: 'as:9', login: 'as:chan', displayName: 'Chan', roles: { username: 'as:chan' } },
        });
        expect(decideChatSpeech(author, config({ ttsPermissionLevel: 'mods' })).action).toBe('skip');
    });
});
