// tests/integration/altstreamBrowserSource.test.js
// The browser source of an AltStream channel connects with
// ?channel=as:<login>&token=<token> (tts-player.js encodes the colon) and gets
// the audio of that channel, and not of the Twitch channel with the same login.

import { jest } from '@jest/globals';
import http from 'http';
import { WebSocket } from 'ws';

const ALT_CHANNEL = 'as:parfaitfair';
const TWITCH_CHANNEL = 'parfaitfair';
const TOKENS = { [ALT_CHANNEL]: 'alt-obs-token', [TWITCH_CHANNEL]: 'twitch-obs-token' };

let webSocketModule;
let server;
let wss;
let port;
let getTtsState;

beforeEach(async () => {
    jest.resetModules();
    getTtsState = jest.fn(async name => ({ obsSocketToken: TOKENS[name] }));

    jest.unstable_mockModule('../../src/lib/logger.js', () => ({
        default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }));
    jest.unstable_mockModule('../../src/lib/allowList.js', () => ({
        isChannelAllowed: jest.fn(name => name in TOKENS),
        resolveToChannelName: jest.fn(id => String(id).toLowerCase()),
    }));
    jest.unstable_mockModule('../../src/components/tts/ttsState.js', () => ({
        getTtsState,
        setTtsState: jest.fn().mockResolvedValue(true),
    }));
    jest.unstable_mockModule('../../src/lib/secretManager.js', () => ({ getSecretValue: jest.fn().mockResolvedValue(null) }));
    jest.unstable_mockModule('../../src/lib/clientIp.js', () => ({ getClientIp: jest.fn(() => '127.0.0.1') }));
    jest.unstable_mockModule('../../src/lib/chatSender.js', () => ({ enqueueMessage: jest.fn() }));

    webSocketModule = await import('../../src/components/web/webSocket.js');
    server = http.createServer();
    await new Promise(resolve => server.listen(0, resolve));
    port = server.address().port;
    wss = webSocketModule.initializeWebSocketServer(server);
});

afterEach(async () => {
    wss?.clients?.forEach(c => c.terminate());
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
});

async function connect(channel, token) {
    // As tts-player.js builds it: encodeURIComponent on the channel.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?channel=${encodeURIComponent(channel)}&token=${token}`);
    const messages = [];
    ws.on('message', (data, isBinary) => messages.push({ data, isBinary }));
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send(JSON.stringify({ type: 'hello', features: ['binaryAudio'] }));
    await new Promise(resolve => setTimeout(resolve, 50));
    return { ws, messages };
}

const wav = () => ({ kind: 'buffer', data: Buffer.from([0x52, 0x49, 0x46, 0x46, 7, 7]), mime: 'audio/wav', sampleRate: 24000 });

it('an AltStream browser source connects with its token and gets its channel audio only', async () => {
    const alt = await connect(ALT_CHANNEL, TOKENS[ALT_CHANNEL]);
    const twitch = await connect(TWITCH_CHANNEL, TOKENS[TWITCH_CHANNEL]);

    expect(getTtsState).toHaveBeenCalledWith(ALT_CHANNEL);
    expect(webSocketModule.hasActiveClients(ALT_CHANNEL)).toBe(true);

    webSocketModule.sendAudioToChannel(ALT_CHANNEL, wav());
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(alt.messages.filter(m => m.isBinary)).toHaveLength(1);
    expect(twitch.messages.filter(m => m.isBinary)).toHaveLength(0);
});

it('the Twitch token does not open the AltStream channel', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?channel=${encodeURIComponent(ALT_CHANNEL)}&token=${TOKENS[TWITCH_CHANNEL]}`);
    const closed = new Promise(resolve => ws.on('close', resolve));
    ws.on('error', () => {});
    await closed;
    expect(webSocketModule.hasActiveClients(ALT_CHANNEL)).toBe(false);
});
