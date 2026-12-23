/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { WebSocketServer } from 'ws';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import {
  clearVoiceDnsCacheForTesting,
  resolveVoiceBaseUrlNetworkAllowed,
  transcribeVoiceAudio,
} from './voice-transcriber.js';
import { openQwenAsrRealtimeStream } from '../ui/voice/qwen-asr-realtime-session.js';
import { openVoiceStream } from '../ui/voice/voice-stream-session.js';

const PROXY_ENV_KEYS = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'no_proxy',
  'NO_PROXY',
] as const;

function findNonLoopbackIpv4(): string | undefined {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        return info.address;
      }
    }
  }
  return undefined;
}

const nonLoopbackIp = findNonLoopbackIpv4();
const describeRealSocket = nonLoopbackIp ? describe : describe.skip;

// Exercises the real `undici.EnvHttpProxyAgent` and real `ws.WebSocket`
// transports over real TCP sockets (zero transport or DNS module mocks) to
// prove the socket dial actually binds to the pinned IP and honors proxies.
describeRealSocket('voice-transcriber DNS pinning (real sockets)', () => {
  let asrServer: http.Server;
  let wss: WebSocketServer;
  let proxyServer: http.Server;
  let asrPort = 0;
  let proxyPort = 0;
  let baseUrl = '';
  let httpRequests: Array<{ host?: string; url?: string; auth?: string }> = [];
  let wsRequests: Array<{ host?: string; url?: string }> = [];
  let proxyConnectTargets: string[] = [];
  const savedProxyEnv: Partial<
    Record<(typeof PROXY_ENV_KEYS)[number], string>
  > = {};

  beforeAll(async () => {
    asrServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        httpRequests.push({
          host: req.headers.host,
          url: req.url,
          auth: req.headers.authorization,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'pinned-real-http-ok' } }],
          }),
        );
      });
    });

    wss = new WebSocketServer({ noServer: true });
    asrServer.on('upgrade', (req, socket, head) => {
      wsRequests.push({ host: req.headers.host, url: req.url });
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: 'session.created' }));
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as {
            type?: string;
            header?: { action?: string; task_id?: string };
          };
          if (msg.type === 'session.update') {
            ws.send(JSON.stringify({ type: 'session.updated' }));
          } else if (msg.type === 'session.finish') {
            ws.send(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.completed',
                transcript: 'pinned-real-qwen-ws-ok',
              }),
            );
            ws.send(JSON.stringify({ type: 'session.finished' }));
          } else if (msg.header?.action === 'run-task') {
            ws.send(
              JSON.stringify({
                header: {
                  event: 'task-started',
                  task_id: msg.header.task_id,
                },
              }),
            );
          } else if (msg.header?.action === 'finish-task') {
            ws.send(
              JSON.stringify({
                header: {
                  event: 'result-generated',
                  task_id: msg.header.task_id,
                },
                payload: {
                  output: {
                    sentence: {
                      text: 'pinned-real-paraformer-ws-ok',
                      sentence_end: true,
                    },
                  },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                header: {
                  event: 'task-finished',
                  task_id: msg.header.task_id,
                },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) =>
      asrServer.listen(0, nonLoopbackIp!, resolve),
    );
    asrPort = (asrServer.address() as net.AddressInfo).port;
    baseUrl = `http://rebind-real.invalid:${asrPort}/v1`;

    proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      proxyConnectTargets.push(req.url ?? '');
      const upstream = net.connect(asrPort, nonLoopbackIp!, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) =>
      proxyServer.listen(0, '127.0.0.1', resolve),
    );
    proxyPort = (proxyServer.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => asrServer.close(() => resolve())),
      new Promise<void>((resolve) => proxyServer.close(() => resolve())),
    ]);
  });

  beforeEach(() => {
    clearVoiceDnsCacheForTesting();
    httpRequests = [];
    wsRequests = [];
    proxyConnectTargets = [];
    for (const key of PROXY_ENV_KEYS) {
      savedProxyEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    clearVoiceDnsCacheForTesting();
    for (const key of PROXY_ENV_KEYS) {
      const value = savedProxyEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function makeBatchArgs(overrides?: {
    settingsProxy?: string;
    configProxy?: string;
  }) {
    return {
      config: {
        getAllConfiguredModels: () => [
          {
            id: 'qwen3-asr-flash',
            label: 'ASR',
            authType: AuthType.USE_OPENAI,
            baseUrl,
            envKey: 'VOICE_KEY',
          },
        ],
        ...(overrides?.configProxy !== undefined
          ? { getProxy: () => overrides.configProxy }
          : {}),
      },
      settings: {
        isTrusted: true,
        merged: {
          env: { VOICE_KEY: 'sk-real-socket' },
          security: { allowedInsecureVoiceBaseUrls: [baseUrl] },
          ...(overrides?.settingsProxy !== undefined
            ? { proxy: overrides.settingsProxy }
            : {}),
        },
      } as unknown as LoadedSettings,
      voiceModel: 'qwen3-asr-flash',
      lookupHost: async () => [{ address: nonLoopbackIp! }],
    };
  }

  it('dials a nonexistent hostname via its pinned IP over real undici.EnvHttpProxyAgent while preserving Host', async () => {
    const text = await transcribeVoiceAudio(
      { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
      makeBatchArgs(),
    );
    expect(text).toBe('pinned-real-http-ok');
    expect(httpRequests).toEqual([
      {
        host: `rebind-real.invalid:${asrPort}`,
        url: '/v1/chat/completions',
        auth: 'Bearer sk-real-socket',
      },
    ]);
    expect(proxyConnectTargets).toEqual([]);
  });

  it('dials a nonexistent hostname via its pinned IP over both real ws streaming transports while preserving Host', async () => {
    const lookup = await resolveVoiceBaseUrlNetworkAllowed(
      {
        model: 'qwen3-asr-flash-realtime',
        baseUrl,
        allowInsecureBaseUrl: true,
      },
      async () => [{ address: nonLoopbackIp! }],
    );
    expect(lookup).toBeTypeOf('function');

    const realtimeSession = await openQwenAsrRealtimeStream(
      { baseUrl, model: 'qwen3-asr-flash-realtime', apiKey: 'sk-real-socket' },
      {},
      { lookup },
    );
    expect(await realtimeSession.finish()).toBe('pinned-real-qwen-ws-ok');

    const taskSession = await openVoiceStream(
      { baseUrl, model: 'paraformer-realtime-v2', apiKey: 'sk-real-socket' },
      {},
      { lookup },
    );
    expect(await taskSession.finish()).toBe('pinned-real-paraformer-ws-ok');

    expect(wsRequests).toHaveLength(2);
    expect(wsRequests[0]?.host).toBe(`rebind-real.invalid:${asrPort}`);
    expect(wsRequests[1]?.host).toBe(`rebind-real.invalid:${asrPort}`);
  });

  it('tunnels through HTTP_PROXY, settings.proxy, and config.getProxy(), and still pins direct NO_PROXY bypasses', async () => {
    // 1. Env HTTP_PROXY
    process.env['HTTP_PROXY'] = `http://localhost:${proxyPort}`;
    expect(
      await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        makeBatchArgs(),
      ),
    ).toBe('pinned-real-http-ok');
    expect(proxyConnectTargets).toEqual([`rebind-real.invalid:${asrPort}`]);

    // 2. settings.proxy only (env unset, scheme-less form normalized)
    delete process.env['HTTP_PROXY'];
    proxyConnectTargets = [];
    expect(
      await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        makeBatchArgs({ settingsProxy: `127.0.0.1:${proxyPort}` }),
      ),
    ).toBe('pinned-real-http-ok');
    expect(proxyConnectTargets).toEqual([`rebind-real.invalid:${asrPort}`]);

    // 3. config.getProxy() (`--proxy`) takes precedence over settings.proxy
    proxyConnectTargets = [];
    expect(
      await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        makeBatchArgs({
          configProxy: `http://127.0.0.1:${proxyPort}`,
          settingsProxy: 'http://127.0.0.1:1',
        }),
      ),
    ).toBe('pinned-real-http-ok');
    expect(proxyConnectTargets).toEqual([`rebind-real.invalid:${asrPort}`]);

    // 4. NO_PROXY matching target bypasses settings.proxy and dials pinned IP directly
    process.env['NO_PROXY'] = 'rebind-real.invalid';
    proxyConnectTargets = [];
    httpRequests = [];
    expect(
      await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        makeBatchArgs({ settingsProxy: `http://127.0.0.1:${proxyPort}` }),
      ),
    ).toBe('pinned-real-http-ok');
    expect(proxyConnectTargets).toEqual([]);
    expect(httpRequests).toHaveLength(1);
  });
});
