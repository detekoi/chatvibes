// tests/unit/twitchWebhookRoute.test.js
// The Express route of the Twitch EventSub webhook: it gives the handler the
// exact body bytes, refuses a body over the limit before the handler runs,
// refuses compressed bodies, answers 500 when the handler fails, and rate-limits
// refused requests without counting accepted deliveries.

import { jest } from '@jest/globals';
import express from 'express';

jest.unstable_mockModule('../../src/lib/logger.js', () => ({
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { mountTwitchWebhook, MAX_WEBHOOK_BODY_BYTES } = await import('../../src/components/twitch/webhookRoute.js');

describe('POST /twitch/event route', () => {
    let server;
    let url;
    let handler;

    beforeEach(async () => {
        handler = jest.fn(async (_req, res) => { res.writeHead(200).end(); });
        const app = express();
        mountTwitchWebhook(app, { loadHandler: async () => handler, maxRefused: 3 });
        // A JSON parser after the route, as in server.js: it must not see the body first.
        app.use(express.json());
        await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
        url = `http://127.0.0.1:${server.address().port}/twitch/event`;
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    it('gives the handler the exact bytes of the body', async () => {
        const body = '{ "subscription":{},  "event" : {} }\n';
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        expect(res.status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
        const raw = handler.mock.calls[0][2];
        expect(Buffer.isBuffer(raw)).toBe(true);
        expect(raw.toString('utf8')).toBe(body);
    });

    it('gives an empty buffer for a request with no body', async () => {
        const res = await fetch(url, { method: 'POST' });
        expect(res.status).toBe(200);
        expect(handler.mock.calls[0][2].length).toBe(0);
    });

    it('answers 413 for a body over the limit and does not call the handler', async () => {
        const res = await fetch(url, { method: 'POST', body: Buffer.alloc(MAX_WEBHOOK_BODY_BYTES + 1, 0x61) });
        expect(res.status).toBe(413);
        expect(handler).not.toHaveBeenCalled();
    });

    it('answers 415 for a compressed request body and does not call the handler', async () => {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-encoding': 'gzip' },
            body: 'not-inflated',
        });
        expect(res.status).toBe(415);
        expect(handler).not.toHaveBeenCalled();
    });

    it('answers 500 when the handler throws', async () => {
        handler.mockRejectedValueOnce(new Error('boom'));
        const res = await fetch(url, { method: 'POST', body: '{}' });
        expect(res.status).toBe(500);
    });

    it('answers 429 after too many refused requests from one address', async () => {
        handler.mockImplementation(async (_req, res) => { res.writeHead(403).end(); });
        for (let i = 0; i < 3; i++) {
            expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(403);
        }
        const res = await fetch(url, { method: 'POST', body: '{}' });
        expect(res.status).toBe(429);
        expect(handler).toHaveBeenCalledTimes(3);
    });

    it('does not count accepted deliveries against the limit', async () => {
        for (let i = 0; i < 6; i++) {
            expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(200);
        }
    });
});
