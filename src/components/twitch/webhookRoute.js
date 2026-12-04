// src/components/twitch/webhookRoute.js
// The Express route of the Twitch EventSub webhook: POST /twitch/event.

import {
    mountRawWebhook,
    MAX_WEBHOOK_BODY_BYTES,
    MAX_REFUSED_PER_MINUTE,
} from '../web/webhookRoute.js';

export { MAX_WEBHOOK_BODY_BYTES, MAX_REFUSED_PER_MINUTE };

/**
 * Mount POST /twitch/event on the app. Call it before express.json().
 * @param {import('express').Express} app
 * @param {{loadHandler?: () => Promise<Function>, maxRefused?: number}} [options] Both are for tests.
 */
export function mountTwitchWebhook(app, { loadHandler, maxRefused = MAX_REFUSED_PER_MINUTE } = {}) {
    // The handler module is loaded on first use.
    const load = loadHandler || (async () => (await import('./eventsub.js')).eventSubHandler);
    mountRawWebhook(app, '/twitch/event', {
        loadHandler: load,
        label: '[EventSub]',
        maxRefused,
    });
}
