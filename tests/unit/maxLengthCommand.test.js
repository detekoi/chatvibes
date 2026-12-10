// tests/unit/maxLengthCommand.test.js
// !tts maxlength <number|off>: the channel's character limit for a TTS message.

import { jest } from '@jest/globals';
import { getTranslator } from '../../src/i18n/index.js';

describe('!tts maxlength', () => {
    let enqueueMessage;
    let getTtsState;
    let setTtsStateFields;
    let clearTtsStateField;
    let stopRewardSkippingQueue;
    let maxLength;

    const reply = () => enqueueMessage.mock.calls.at(-1)?.[1] ?? '';
    const context = (args, channel = '#testchannel') => ({
        channel,
        user: { username: 'somemod', 'user-id': '777' },
        args,
        replyToId: 'msg-1',
        t: getTranslator('en'),
    });

    beforeEach(async () => {
        jest.resetModules();
        enqueueMessage = jest.fn();
        getTtsState = jest.fn().mockResolvedValue({});
        setTtsStateFields = jest.fn().mockResolvedValue(true);
        clearTtsStateField = jest.fn().mockResolvedValue(true);
        stopRewardSkippingQueue = jest.fn().mockResolvedValue(true);

        jest.unstable_mockModule('../../src/lib/logger.js', () => ({
            default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        jest.unstable_mockModule('../../src/lib/chatSender.js', () => ({ enqueueMessage }));
        jest.unstable_mockModule('../../src/components/tts/ttsState.js', () => ({ getTtsState, setTtsStateFields, clearTtsStateField }));
        jest.unstable_mockModule('../../src/components/twitch/redemptionStatus.js', () => ({ stopRewardSkippingQueue }));
        jest.unstable_mockModule('../../src/lib/allowList.js', () => ({
            getChannelIdFromName: name => (name === 'testchannel' ? '111' : undefined),
        }));

        ({ default: maxLength } = await import('../../src/components/commands/tts/maxLength.js'));
    });

    it('is a moderator command', () => {
        expect(maxLength.permission).toBe('moderator');
        expect(maxLength.usage).toBe('!tts maxlength <number|off>');
    });

    it('says when no limit is set', async () => {
        await maxLength.execute(context([]));
        expect(reply()).toMatch(/no character limit/);
        expect(reply()).toContain('!tts maxlength <number|off>');
    });

    it('shows the current limit', async () => {
        getTtsState.mockResolvedValue({ maxMessageLength: 150 });
        await maxLength.execute(context([]));
        expect(reply()).toContain('150');
    });

    it('stores a limit in range as a number', async () => {
        await maxLength.execute(context(['150']));
        expect(setTtsStateFields).toHaveBeenCalledWith('testchannel', { maxMessageLength: 150 });
        expect(reply()).toContain('150');
        expect(reply()).toMatch(/refunds/);
    });

    it.each([['20'], ['500']])('accepts the end of the range %s', async (value) => {
        await maxLength.execute(context([value]));
        expect(setTtsStateFields).toHaveBeenCalledTimes(1);
    });

    it.each([['19'], ['501'], ['0'], ['-50'], ['12.5'], ['abc'], ['1e2']])('refuses %s without writing', async (value) => {
        await maxLength.execute(context([value]));
        expect(setTtsStateFields).not.toHaveBeenCalled();
        expect(reply()).toBe('Use a number from 20 to 500. To remove the limit, use off.');
    });

    it('refuses more than one word without writing', async () => {
        await maxLength.execute(context(['150', 'characters']));
        expect(setTtsStateFields).not.toHaveBeenCalled();
    });

    it.each([['off'], ['OFF'], ['reset'], ['none'], ['clear']])('removes the limit with "%s"', async (word) => {
        await maxLength.execute(context([word]));
        expect(clearTtsStateField).toHaveBeenCalledWith('testchannel', 'maxMessageLength');
        expect(reply()).toMatch(/removed the character limit/);
    });

    it('says when the write failed', async () => {
        setTtsStateFields.mockResolvedValue(false);
        await maxLength.execute(context(['150']));
        expect(reply()).toMatch(/did not save/);
        clearTtsStateField.mockResolvedValue(false);
        await maxLength.execute(context(['off']));
        expect(reply()).toMatch(/did not save/);
    });

    it('makes an old Twitch reward refundable when it sets a limit', async () => {
        getTtsState.mockResolvedValue({ maxMessageLength: 150, channelPoints: { rewardId: 'rw' } });
        await maxLength.execute(context(['150']));
        expect(stopRewardSkippingQueue).toHaveBeenCalledWith({ broadcasterId: '111', channelLogin: 'testchannel', rewardId: 'rw' });
    });

    it('does not call Twitch for an AltStream channel or a channel without a reward', async () => {
        getTtsState.mockResolvedValue({ channelPoints: { rewardId: 'rw' } });
        await maxLength.execute(context(['150'], '#as:testchannel'));
        getTtsState.mockResolvedValue({});
        await maxLength.execute(context(['150']));
        expect(stopRewardSkippingQueue).not.toHaveBeenCalled();
    });
});
