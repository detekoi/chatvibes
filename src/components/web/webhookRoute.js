// src/components/web/webhookRoute.js
// Shared Express route builder for signed raw-body webhooks (Twitch EventSub and AltStream).
//
// Reads the body itself, before any JSON parser, because HMAC verification runs
// over the exact bytes sent on the wire. Stops reading at maxBodyBytes: the
// request has no signature check until the body is complete, so a larger body
// gets 413 and is not held in memory.

import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../lib/logger.js';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
// Refused requests that one address can send in a minute. Only refused requests
// count: Twitch and the AltStream proxy deliver events for many channels from
// shared egress addresses, so a limit on accepted deliveries would drop real chat.
export const MAX_REFUSED_PER_MINUTE = 120;

/**
 * Mount a signed raw-body POST webhook route on an Express app. Call before express.json().
 * @param {import('express').Express} app
 * @param {string} routePath
 * @param {{loadHandler: () => Promise<Function>, label?: string, maxBodyBytes?: number, maxRefused?: number}} options
 */
export function mountRawWebhook(
    app,
    routePath,
    {
        loadHandler,
        label = 'Webhook',
        maxBodyBytes = MAX_WEBHOOK_BODY_BYTES,
        maxRefused = MAX_REFUSED_PER_MINUTE,
    } = {},
) {
    const refusedLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: maxRefused,
        skipSuccessfulRequests: true,
        standardHeaders: true,
        legacyHeaders: false,
    });
    app.post(
        routePath,
        // Before the body parser: an address over the limit gets 429 and no body is read.
        refusedLimiter,
        // Every content type, and no decompression: the bytes stay as they came.
        express.raw({ type: () => true, limit: maxBodyBytes, inflate: false }),
        async (req, res) => {
            const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            const handler = await loadHandler();
            await handler(req, res, rawBody);
        },
        // Express 5 sends a rejected handler promise here, and the parser's errors too.
        (err, _req, res, _next) => {
            const status = err?.type === 'entity.too.large' ? 413
                : (err?.status >= 400 && err?.status < 500 ? err.status : 500);
            if (status === 500) logger.error({ err }, `${label} Webhook route failed`);
            if (!res.headersSent) res.status(status).end();
        },
    );
}
