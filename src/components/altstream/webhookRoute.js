// src/components/altstream/webhookRoute.js
// The Express route of the AltStream webhook: POST /altstream/event.

import {
    mountRawWebhook,
    MAX_WEBHOOK_BODY_BYTES,
    MAX_REFUSED_PER_MINUTE,
} from '../web/webhookRoute.js';

export { MAX_WEBHOOK_BODY_BYTES, MAX_REFUSED_PER_MINUTE };

/**
 * Mount POST /altstream/event on the app. Call it before express.json().
 * @param {import('express').Express} app
 * @param {{loadHandler?: () => Promise<Function>, maxRefused?: number}} [options] Both are for tests.
 */
export function mountAltStreamWebhook(app, { loadHandler, maxRefused = MAX_REFUSED_PER_MINUTE } = {}) {
    // The handler module is loaded on first use, as the Twitch one is.
    const load = loadHandler || (async () => (await import('./webhook.js')).altStreamWebhookHandler);
    mountRawWebhook(app, '/altstream/event', {
        loadHandler: load,
        label: '[AltStream]',
        maxRefused,
    });
}
