// tests/unit/lib/permissionsPlatform.test.js
// A username equal to the channel name makes the author the broadcaster only on a
// Twitch channel. On an AltStream channel only the role the platform sends counts.

import { jest } from '@jest/globals';

jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { isPrivilegedUser, hasPermissionLevel } = await import('../../../src/lib/permissions.js');

describe('broadcaster by name', () => {
    it('still applies on a Twitch channel', () => {
        expect(isPrivilegedUser({ username: 'foo' }, 'foo')).toBe(true);
        expect(hasPermissionLevel('broadcaster', { username: 'Foo' }, 'foo')).toBe(true);
    });

    it('does not apply on an AltStream channel', () => {
        expect(isPrivilegedUser({ username: 'as:foo' }, 'as:foo')).toBe(false);
        expect(isPrivilegedUser({ username: 'foo' }, 'as:foo')).toBe(false);
        expect(isPrivilegedUser({ username: 'as:foo' }, '#as:foo')).toBe(false);
        expect(hasPermissionLevel('moderator', { username: 'as:foo' }, 'as:foo')).toBe(false);
    });

    it('leaves the broadcaster role from the platform working on AltStream', () => {
        expect(isPrivilegedUser({ username: 'as:foo', badges: { broadcaster: true } }, 'as:foo')).toBe(true);
        expect(hasPermissionLevel('subscriber', { badges: { subscriber: true } }, 'as:foo')).toBe(true);
        expect(hasPermissionLevel('moderator', { badges: { moderator: true } }, 'as:foo')).toBe(true);
    });
});
