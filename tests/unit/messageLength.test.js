// tests/unit/messageLength.test.js
// The channel's character limit for a viewer message (maxMessageLength).

import { messageLimitOf, isValidMessageLimit, messageLength, exceedsMessageLimit, cutToLimit } from '../../src/lib/messageLength.js';

describe('messageLimitOf', () => {
    it('returns the stored limit', () => {
        expect(messageLimitOf({ maxMessageLength: 150 })).toBe(150);
    });

    it.each([
        ['unset', {}],
        ['null', { maxMessageLength: null }],
        ['below the range', { maxMessageLength: 19 }],
        ['above the range', { maxMessageLength: 501 }],
        ['a fraction', { maxMessageLength: 99.5 }],
        ['text', { maxMessageLength: '150' }],
        ['no config', undefined],
    ])('reads %s as no limit', (_label, config) => {
        expect(messageLimitOf(config)).toBeNull();
    });

    it('accepts both ends of the range', () => {
        expect(isValidMessageLimit(20)).toBe(true);
        expect(isValidMessageLimit(500)).toBe(true);
    });
});

describe('messageLength', () => {
    it('counts an emoji as one character', () => {
        expect(messageLength('hi 😀')).toBe(4);
        expect(messageLength('')).toBe(0);
        expect(messageLength(null)).toBe(0);
    });
});

describe('exceedsMessageLimit', () => {
    const config = { maxMessageLength: 20 };

    it('is false at the limit and true one character over', () => {
        expect(exceedsMessageLimit(config, 'x'.repeat(20))).toBe(false);
        expect(exceedsMessageLimit(config, 'x'.repeat(21))).toBe(true);
    });

    it('does not count the spaces around the message', () => {
        expect(exceedsMessageLimit(config, `  ${'x'.repeat(20)}  `)).toBe(false);
    });

    it('is false for a channel without a limit', () => {
        expect(exceedsMessageLimit({}, 'x'.repeat(500))).toBe(false);
    });
});

describe('cutToLimit', () => {
    it('leaves a text that fits, and any text when there is no limit', () => {
        expect(cutToLimit('hello there', 11)).toBe('hello there');
        expect(cutToLimit('hello there', null)).toBe('hello there');
    });

    it('cuts at the end of the last whole word that fits', () => {
        expect(cutToLimit('the quick brown fox jumps', 18)).toBe('the quick brown');
    });

    it('keeps a word that ends exactly at the limit', () => {
        expect(cutToLimit('the quick brown fox jumps', 19)).toBe('the quick brown fox');
    });

    it('cuts inside a word when the last space is in the first half', () => {
        expect(cutToLimit(`hi ${'a'.repeat(40)}`, 20)).toBe(`hi ${'a'.repeat(17)}`);
        expect(cutToLimit('a'.repeat(40), 20)).toBe('a'.repeat(20));
    });

    it('does not split an emoji', () => {
        expect(cutToLimit('😀'.repeat(30), 20)).toBe('😀'.repeat(20));
    });

    it('never returns more than the limit', () => {
        const text = 'word '.repeat(100);
        for (const max of [20, 21, 22, 23, 24, 25]) {
            expect(messageLength(cutToLimit(text, max))).toBeLessThanOrEqual(max);
        }
    });
});
