// tests/unit/loggerErrorSerializer.test.js
// The error serializer of the logger must not write the request of a failed
// HTTP call: its headers hold the broadcaster token, and its body can hold
// the client secret.

import { AxiosError } from 'axios';
import { serializeError } from '../../src/lib/logger.js';

function failedCall(status = 401) {
    const config = {
        url: 'https://api.twitch.tv/helix/channel_points/custom_rewards/redemptions',
        headers: { Authorization: 'Bearer SECRET-TOKEN', 'Client-ID': 'client-id' },
        data: 'client_secret=SECRET-BODY',
    };
    const request = { _header: 'PATCH / HTTP/1.1\r\nAuthorization: Bearer SECRET-TOKEN\r\n' };
    const response = { status, data: { message: 'Invalid OAuth token' }, config, request, headers: {} };
    return new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, request, response);
}

describe('serializeError', () => {
    it('writes no token and no request body for a failed HTTP call', () => {
        const line = JSON.stringify(serializeError(failedCall()));
        expect(line).not.toContain('SECRET-TOKEN');
        expect(line).not.toContain('SECRET-BODY');
    });

    it('keeps the message, the stack, the status and the body of the answer', () => {
        const out = serializeError(failedCall(403));
        expect(out.message).toBe('Request failed with status code 401');
        expect(out.stack).toEqual(expect.any(String));
        expect(out.response).toEqual({ status: 403, data: { message: 'Invalid OAuth token' } });
    });

    it('handles an HTTP error without an answer, such as a timeout', () => {
        const error = new AxiosError('timeout', 'ECONNABORTED', { headers: { Authorization: 'Bearer SECRET-TOKEN' } }, {});
        const out = serializeError(error);
        expect(JSON.stringify(out)).not.toContain('SECRET-TOKEN');
        expect(out.code).toBe('ECONNABORTED');
    });

    it('leaves an ordinary error as it is', () => {
        const out = serializeError(Object.assign(new Error('boom'), { code: 'E_BOOM' }));
        expect(out).toMatchObject({ type: 'Error', message: 'boom', code: 'E_BOOM' });
    });
});
