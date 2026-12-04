// src/components/altstream/webhookRoute.js
// The Express route of the AltStream webhook: POST /altstream/event.
//
// The route reads the body itself, before any JSON parser, because the signature
// is over the exact bytes that the proxy sent. It stops reading at
// MAX_WEBHOOK_BODY_BYTES: the request has no signature check until the body is
// complete, so a larger body gets 413 and is not held in memory.

import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../lib/logger.js';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
// Refused requests that one address can send in a minute. Only refused requests
// count: the proxy sends every event of every channel from one address, so a
// limit on accepted deliveries would drop real chat.
export const MAX_REFUSED_PER_MINUTE = 120;

/**
 * Mount POST /altstream/event on the app. Call it before express.json().
 * @param {import('express').Express} app
 * @param {{loadHandler?: () => Promise<Function>, maxRefused?: number}} [options] Both are for tests.
 */
export function mountAltStreamWebhook(app, { loadHandler, maxRefused = MAX_REFUSED_PER_MINUTE } = {}) {
    // The handler module is loaded on first use, as the Twitch one is.
    const load = loadHandler || (async () => (await import('./webhook.js')).altStreamWebhookHandler);
    const refusedLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: maxRefused,
        skipSuccessfulRequests: true,
        standardHeaders: true,
        legacyHeaders: false,
    });
    app.post(
        '/altstream/event',
        // Before the body parser: an address over the limit gets 429 and no body is read.
        refusedLimiter,
        // Every content type, and no decompression: the bytes stay as they came.
        express.raw({ type: () => true, limit: MAX_WEBHOOK_BODY_BYTES, inflate: false }),
        async (req, res) => {
            const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            const handler = await load();
            await handler(req, res, rawBody);
        },
        // Express 5 sends a rejected handler promise here, and the parser's errors too.
        (err, _req, res, _next) => {
            const status = err?.type === 'entity.too.large' ? 413
                : (err?.status >= 400 && err?.status < 500 ? err.status : 500);
            if (status === 500) logger.error({ err }, '[AltStream] Webhook route failed');
            if (!res.headersSent) res.status(status).end();
        },
    );
}
