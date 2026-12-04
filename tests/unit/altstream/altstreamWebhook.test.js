// tests/unit/altstream/altstreamWebhook.test.js
// POST /altstream/event: the signature over the raw body, the replay guard, the
// claim on the event id, the channel check, and routing to the channel's owner.

import { jest } from '@jest/globals';
import crypto from 'crypto';
import { createMockFirestore, FieldValue } from '../../helpers/mockFirestore.js';
import { CHANNEL_KEY, CHANNEL_NAME, CHANNEL_LOGIN, messageEvent, webhookBody } from '../../fixtures/altstreamEvents.js';

const SECRET = 'wildcat-test-secret';
const mockConfig = { altstream: { webhookSecret: SECRET } };
const mockClaimOnce = jest.fn();
const mockResolveToChannelId = jest.fn();
const mockIsChannelActive = jest.fn();
const mockOwnership = { isOwnershipEnabled: jest.fn(), ownsBroadcaster: jest.fn(), getLeaseOwner: jest.fn() };
const mockForwardToInbox = jest.fn();
const mockChat = jest.fn();
const mockAnnouncement = jest.fn();
const mockRedemption = jest.fn();
const mockRemoval = jest.fn();

jest.unstable_mockModule('../../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('../../../src/config/index.js', () => ({ default: mockConfig }));
jest.unstable_mockModule('@google-cloud/firestore', () => ({
    Firestore: jest.fn(() => createMockFirestore()),
    FieldValue,
    Timestamp: { fromMillis: ms => ({ toMillis: () => ms }) },
}));
jest.unstable_mockModule('../../../src/lib/firestoreClaim.js', () => ({ claimOnce: mockClaimOnce }));
jest.unstable_mockModule('../../../src/lib/instanceId.js', () => ({ INSTANCE_ID: 'me' }));
jest.unstable_mockModule('../../../src/lib/allowList.js', () => ({
    resolveToChannelId: mockResolveToChannelId,
    isChannelActive: mockIsChannelActive,
}));
jest.unstable_mockModule('../../../src/lib/channelOwnership.js', () => mockOwnership);
jest.unstable_mockModule('../../../src/lib/channelInbox.js', () => ({ forwardToInbox: mockForwardToInbox }));
jest.unstable_mockModule('../../../src/components/altstream/chatHandler.js', () => ({ handleAltStreamChat: mockChat }));
jest.unstable_mockModule('../../../src/components/altstream/events.js', () => ({
    ANNOUNCEMENT_TYPES: ['tip', 'subscription', 'shop', 'raid_received'],
    REMOVAL_TYPES: ['delete', 'clear'],
    handleAltStreamAnnouncement: mockAnnouncement,
    handleAltStreamRedemption: mockRedemption,
    handleAltStreamRemoval: mockRemoval,
}));

const { currentTiming } = await import('../../../src/lib/ttsTiming.js');
const {
    altStreamWebhookHandler,
    handleForwardedAltStreamEvent,
    verifyAltStreamSignature,
    isFreshTimestamp,
    _resetAltStreamWebhook,
} = await import('../../../src/components/altstream/webhook.js');

const channel = { channelName: CHANNEL_NAME, channelKey: CHANNEL_KEY, login: CHANNEL_LOGIN };

function sign(id, timestamp, raw, secret = SECRET) {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(id + timestamp + raw).digest('hex');
}

function request(body, { timestamp = new Date().toISOString(), signature, raw } = {}) {
    const rawBody = Buffer.from(raw ?? JSON.stringify(body));
    const id = body?.id ?? 'x';
    return {
        req: {
            headers: {
                'x-wildcat-event-id': id,
                'x-wildcat-timestamp': timestamp,
                'x-wildcat-signature': signature ?? sign(id, timestamp, rawBody.toString('utf8')),
            },
        },
        rawBody,
    };
}

function response() {
    const res = { statusCode: null, ended: false };
    res.status = jest.fn(code => { res.statusCode = code; return res; });
    res.end = jest.fn(() => { res.ended = true; return res; });
    return res;
}

async function deliver(body, options) {
    const { req, rawBody } = request(body, options);
    const res = response();
    await altStreamWebhookHandler(req, res, rawBody);
    return res;
}

beforeEach(() => {
    jest.clearAllMocks();
    _resetAltStreamWebhook();
    mockConfig.altstream.webhookSecret = SECRET;
    mockClaimOnce.mockResolvedValue(true);
    mockResolveToChannelId.mockImplementation(name => (name === CHANNEL_NAME ? CHANNEL_KEY : null));
    mockIsChannelActive.mockImplementation(key => key === CHANNEL_KEY);
    mockOwnership.isOwnershipEnabled.mockReturnValue(false);
    mockOwnership.ownsBroadcaster.mockReturnValue(false);
    mockOwnership.getLeaseOwner.mockResolvedValue(null);
});

describe('verification', () => {
    it('accepts a signed, fresh event, answers 204, then handles it', async () => {
        const body = webhookBody('message', messageEvent());
        const res = await deliver(body);
        expect(res.statusCode).toBe(204);
        expect(mockChat).toHaveBeenCalledWith(body.event, channel);
    });

    it('rejects a wrong signature with 401 and does nothing', async () => {
        const res = await deliver(webhookBody('message', messageEvent()), { signature: 'sha256=' + 'a'.repeat(64) });
        expect(res.statusCode).toBe(401);
        expect(mockClaimOnce).not.toHaveBeenCalled();
        expect(mockChat).not.toHaveBeenCalled();
    });

    it('rejects a body changed after signing', async () => {
        const body = webhookBody('message', messageEvent());
        const timestamp = new Date().toISOString();
        const signature = sign(body.id, timestamp, JSON.stringify(body));
        const res = await deliver(body, { timestamp, signature, raw: JSON.stringify({ ...body, type: 'clear' }) });
        expect(res.statusCode).toBe(401);
    });

    it('rejects a signature of another length without throwing', async () => {
        const res = await deliver(webhookBody('message', messageEvent()), { signature: 'sha256=short' });
        expect(res.statusCode).toBe(401);
    });

    it('rejects a stale timestamp, even when it is signed', async () => {
        const old = new Date(Date.now() - 11 * 60 * 1000).toISOString();
        const res = await deliver(webhookBody('message', messageEvent()), { timestamp: old });
        expect(res.statusCode).toBe(401);
        expect(mockChat).not.toHaveBeenCalled();
    });

    it('answers 503 when no webhook secret is configured', async () => {
        mockConfig.altstream.webhookSecret = null;
        const res = await deliver(webhookBody('message', messageEvent()));
        expect(res.statusCode).toBe(503);
        expect(mockChat).not.toHaveBeenCalled();
    });

    it('answers 400 for a signed body that is not JSON', async () => {
        const res = await deliver({ id: 'x' }, { raw: 'not json' });
        expect(res.statusCode).toBe(400);
    });

    it('checks the helpers directly', () => {
        expect(verifyAltStreamSignature(SECRET, 'id', 't', Buffer.from('b'), sign('id', 't', 'b'))).toBe(true);
        expect(verifyAltStreamSignature(SECRET, 'id', 't', Buffer.from('b'), sign('id', 't', 'b', 'other'))).toBe(false);
        expect(verifyAltStreamSignature(SECRET, 'id', 't', Buffer.from('b'), undefined)).toBe(false);
        expect(isFreshTimestamp(new Date().toISOString())).toBe(true);
        expect(isFreshTimestamp('not a date')).toBe(false);
        expect(isFreshTimestamp(new Date(Date.now() + 11 * 60 * 1000).toISOString())).toBe(false);
    });
});

describe('deduplication', () => {
    it('handles the same id once when it arrives twice', async () => {
        const body = webhookBody('message', messageEvent());
        await deliver(body);
        const second = await deliver(body);
        expect(second.statusCode).toBe(204);
        expect(mockChat).toHaveBeenCalledTimes(1);
    });

    it('drops an id another instance already claimed', async () => {
        mockClaimOnce.mockResolvedValue(false);
        await deliver(webhookBody('message', messageEvent()));
        expect(mockChat).not.toHaveBeenCalled();
    });

    it('claims the body id in the EventSub dedup collection, marked as AltStream', async () => {
        const body = webhookBody('message', messageEvent());
        await deliver(body);
        expect(mockClaimOnce).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ eventSubMessageId: body.id, source: 'altstream', instance: 'me' }),
            expect.any(Number),
            expect.anything(),
        );
    });
});

describe('channels and types', () => {
    it('drops an event for an unknown channel with 2xx and no claim', async () => {
        const res = await deliver(webhookBody('message', messageEvent(), { login: 'stranger' }));
        expect(res.statusCode).toBe(204);
        expect(mockClaimOnce).not.toHaveBeenCalled();
        expect(mockChat).not.toHaveBeenCalled();
    });

    it('drops an event for a channel that is switched off', async () => {
        mockIsChannelActive.mockReturnValue(false);
        await deliver(webhookBody('message', messageEvent()));
        expect(mockChat).not.toHaveBeenCalled();
    });

    it.each(['shoutout', 'unknown', 'stream.online', 'stream.update', 'stream.offline'])('ignores %s quietly', async (type) => {
        const res = await deliver(webhookBody(type, { isLive: true, title: 't', game: 'g', viewers: 3 }));
        expect(res.statusCode).toBe(204);
        expect(mockClaimOnce).not.toHaveBeenCalled();
        expect(mockChat).not.toHaveBeenCalled();
        expect(mockAnnouncement).not.toHaveBeenCalled();
    });

    it('routes each handled type to its handler', async () => {
        await deliver(webhookBody('reply', messageEvent({ id: '1' })));
        await deliver(webhookBody('highlight', messageEvent({ id: '2' })));
        await deliver(webhookBody('delete', { targetId: '1' }, { eventId: 'd1' }));
        await deliver(webhookBody('clear', {}, { eventId: 'c1' }));
        await deliver(webhookBody('redemption', { id: 42 }, { eventId: 'r1' }));
        await deliver(webhookBody('tip', { amount: 5 }, { eventId: 't1' }));
        expect(mockChat).toHaveBeenCalledTimes(2);
        expect(mockChat.mock.calls[1][2]).toEqual({ isHighlight: true });
        expect(mockRemoval.mock.calls.map(c => c[0])).toEqual(['delete', 'clear']);
        expect(mockRedemption).toHaveBeenCalledWith({ id: 42 }, channel);
        expect(mockAnnouncement).toHaveBeenCalledWith('tip', { amount: 5 }, channel);
    });

    it('runs the handler with the AltStream timing source', async () => {
        let source;
        mockChat.mockImplementation(async () => { source = currentTiming()?.source; });
        await deliver(webhookBody('message', messageEvent()));
        expect(source).toBe('altstream');
    });
});

describe('channel ownership', () => {
    beforeEach(() => mockOwnership.isOwnershipEnabled.mockReturnValue(true));

    it('forwards to the owner when another instance holds the channel', async () => {
        mockOwnership.getLeaseOwner.mockResolvedValue({ ownerId: 'other' });
        const body = webhookBody('message', messageEvent());
        await deliver(body);
        expect(mockChat).not.toHaveBeenCalled();
        expect(mockForwardToInbox).toHaveBeenCalledWith(CHANNEL_KEY, expect.objectContaining({
            messageId: body.id,
            isChat: true,
            targetOwner: 'other',
            platform: 'altstream',
        }));
        expect(JSON.parse(mockForwardToInbox.mock.calls[0][1].payload)).toEqual(body);
    });

    it('handles it here when this instance owns the channel', async () => {
        mockOwnership.ownsBroadcaster.mockReturnValue(true);
        await deliver(webhookBody('message', messageEvent()));
        expect(mockForwardToInbox).not.toHaveBeenCalled();
        expect(mockChat).toHaveBeenCalledTimes(1);
    });

    it('handles it here when the channel has no owner', async () => {
        await deliver(webhookBody('tip', { amount: 1 }, { eventId: 't9' }));
        expect(mockForwardToInbox).not.toHaveBeenCalled();
        expect(mockAnnouncement).toHaveBeenCalledTimes(1);
    });

    it('handles it here when the forward fails', async () => {
        mockOwnership.getLeaseOwner.mockResolvedValue({ ownerId: 'other' });
        mockForwardToInbox.mockRejectedValueOnce(new Error('firestore down'));
        await deliver(webhookBody('message', messageEvent()));
        expect(mockChat).toHaveBeenCalledTimes(1);
    });

    it('the owner handles a forwarded event under the inbox route', async () => {
        let timing;
        mockChat.mockImplementation(async () => { timing = currentTiming(); });
        const body = webhookBody('message', messageEvent());
        await handleForwardedAltStreamEvent(body, { source: 'altstream', originMs: 1 });
        expect(mockChat).toHaveBeenCalledWith(body.event, channel);
        expect(timing).toEqual(expect.objectContaining({ source: 'altstream', route: 'inbox' }));
    });
});
