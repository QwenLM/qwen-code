/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import * as loadUndiciModule from '../utils/load-undici.js';

const { dnsLookupPromiseMock, dnsLookupCallbackMock } = vi.hoisted(() => ({
  dnsLookupPromiseMock: vi.fn(),
  dnsLookupCallbackMock: vi.fn(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: dnsLookupPromiseMock,
}));

vi.mock('node:dns', () => ({
  lookup: dnsLookupCallbackMock,
}));

import {
  clearVoiceDnsCacheForTesting,
  resolveVoiceBaseUrlNetworkAllowed,
  transcribeVoiceAudio,
  type VoicePinnedLookup,
} from './voice-transcriber.js';
import {
  openVoiceStream,
  type SocketLike,
} from '../ui/voice/voice-stream-session.js';
import { openQwenAsrRealtimeStream } from '../ui/voice/qwen-asr-realtime-session.js';

function runLookup(
  lookup: VoicePinnedLookup,
  hostname: string,
  options?: unknown,
): Promise<{ address: unknown; family?: number }> {
  return new Promise((resolve, reject) => {
    const cb = (
      err: NodeJS.ErrnoException | null,
      address: unknown,
      family?: number,
    ) => {
      if (err) reject(err);
      else resolve({ address, family });
    };
    if (options === undefined) {
      lookup(hostname, cb as never);
    } else {
      lookup(hostname, options as never, cb as never);
    }
  });
}

function makeSilentPcm16Wav(): Uint8Array {
  const dataLen = 16_000;
  const buf = new ArrayBuffer(44 + dataLen);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + dataLen, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, dataLen, true);
  return bytes;
}

describe('voice-transcriber DNS pinning', () => {
  beforeEach(() => {
    clearVoiceDnsCacheForTesting();
    dnsLookupPromiseMock.mockReset();
    dnsLookupCallbackMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearVoiceDnsCacheForTesting();
  });

  it('returns undefined for loopback and IP literals, and pins resolved IPs across the 30s cache window against DNS rebinding', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));

    expect(
      await resolveVoiceBaseUrlNetworkAllowed({
        model: 'qwen3-asr-flash',
        baseUrl: 'http://localhost:8080/v1',
      }),
    ).toBeUndefined();
    expect(
      await resolveVoiceBaseUrlNetworkAllowed({
        model: 'qwen3-asr-flash',
        baseUrl: 'https://8.8.8.8/v1',
      }),
    ).toBeUndefined();

    // First lookup succeeds with a public IP, priming the 30s cache.
    dnsLookupPromiseMock.mockResolvedValueOnce([
      { address: '8.8.8.8' },
      { address: '2001:4860:4860::8888' },
    ]);
    const coldLookup = await resolveVoiceBaseUrlNetworkAllowed({
      model: 'qwen3-asr-flash',
      baseUrl: 'https://rebind.example/v1',
    });
    expect(coldLookup).toBeTypeOf('function');

    // Attacker flips DNS to loopback/metadata inside the 30s cache window.
    dnsLookupPromiseMock.mockResolvedValue([
      { address: '127.0.0.1' },
      { address: '169.254.169.254' },
    ]);
    vi.advanceTimersByTime(15_000);
    const warmLookup = await resolveVoiceBaseUrlNetworkAllowed({
      model: 'qwen3-asr-flash',
      baseUrl: 'https://REBIND.EXAMPLE/v1',
    });
    expect(warmLookup).toBeTypeOf('function');
    expect(dnsLookupPromiseMock).toHaveBeenCalledTimes(1);

    // The pinned lookup still dials only the originally validated public IPs
    // and never calls the system resolver for the target hostname.
    expect(
      await runLookup(warmLookup!, 'rebind.example', { all: true }),
    ).toEqual({
      address: [
        { address: '8.8.8.8', family: 4 },
        { address: '2001:4860:4860::8888', family: 6 },
      ],
      family: undefined,
    });
    expect(await runLookup(warmLookup!, 'REBIND.EXAMPLE')).toEqual({
      address: '8.8.8.8',
      family: 4,
    });
    expect(await runLookup(warmLookup!, 'rebind.example', 6)).toEqual({
      address: '2001:4860:4860::8888',
      family: 6,
    });
    expect(
      await runLookup(warmLookup!, 'rebind.example', { family: 'IPv4' }),
    ).toEqual({
      address: '8.8.8.8',
      family: 4,
    });
    expect(dnsLookupCallbackMock).not.toHaveBeenCalled();

    // Once the 30s TTL expires, re-validation runs and rejects the flipped DNS.
    vi.advanceTimersByTime(15_000);
    await expect(
      resolveVoiceBaseUrlNetworkAllowed({
        model: 'qwen3-asr-flash',
        baseUrl: 'https://rebind.example/v1',
      }),
    ).rejects.toThrow(/loopback/);
    expect(dnsLookupPromiseMock).toHaveBeenCalledTimes(2);
  });

  it('delegates unrelated proxy hostnames to system dns.lookup and rejects unmatched address families with ENOTFOUND', async () => {
    dnsLookupPromiseMock.mockResolvedValueOnce([{ address: '8.8.4.4' }]);
    const lookup = await resolveVoiceBaseUrlNetworkAllowed({
      model: 'qwen3-asr-flash',
      baseUrl: 'https://asr.example/v1',
    });
    expect(lookup).toBeDefined();

    // IPv4-only validated answer rejects IPv6-only family request cleanly.
    await expect(
      runLookup(lookup!, 'asr.example', { family: 6 }),
    ).rejects.toMatchObject({ code: 'ENOTFOUND' });
    await expect(
      runLookup(lookup!, 'asr.example', { family: 'IPv6' }),
    ).rejects.toMatchObject({ code: 'ENOTFOUND' });

    // A proxy hostname differs from the pinned ASR target and passes through.
    dnsLookupCallbackMock.mockImplementationOnce(
      (
        _host: string,
        _opts: unknown,
        cb: (err: null, addr: string, fam: number) => void,
      ) => cb(null, '192.0.2.10', 4),
    );
    expect(
      await runLookup(lookup!, 'proxy.corp.example', { family: 4 }),
    ).toEqual({
      address: '192.0.2.10',
      family: 4,
    });
    expect(dnsLookupCallbackMock).toHaveBeenCalledWith(
      'proxy.corp.example',
      { family: 4 },
      expect.any(Function),
    );
  });

  it('fails closed without caching when DNS returns a non-IP address string', async () => {
    dnsLookupPromiseMock.mockResolvedValueOnce([{ address: 'not-an-ip' }]);
    await expect(
      resolveVoiceBaseUrlNetworkAllowed({
        model: 'qwen3-asr-flash',
        baseUrl: 'https://bad-record.example/v1',
      }),
    ).rejects.toThrow(/DNS lookup failed for bad-record\.example/);

    dnsLookupPromiseMock.mockResolvedValueOnce([{ address: '8.8.8.8' }]);
    const retry = await resolveVoiceBaseUrlNetworkAllowed({
      model: 'qwen3-asr-flash',
      baseUrl: 'https://bad-record.example/v1',
    });
    expect(retry).toBeTypeOf('function');
    expect(dnsLookupPromiseMock).toHaveBeenCalledTimes(2);
  });

  it('wires pinned EnvHttpProxyAgent into default batch HTTP fetch, closes on success, destroys on redirect, and skips loading undici for silent WAVs', async () => {
    dnsLookupPromiseMock.mockResolvedValue([{ address: '93.184.216.34' }]);

    const closeMock = vi.fn(async () => undefined);
    const destroyMock = vi.fn(async () => undefined);
    let capturedAgentOpts:
      | {
          httpProxy?: string;
          httpsProxy?: string;
          connect?: {
            lookup?: VoicePinnedLookup;
            rejectUnauthorized?: boolean;
          };
          requestTls?: { rejectUnauthorized?: boolean };
          proxyTls?: { rejectUnauthorized?: boolean };
        }
      | undefined;
    let nextResponse: () => Response = () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'pinned ok' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    class FakeEnvHttpProxyAgent {
      constructor(opts?: typeof capturedAgentOpts) {
        capturedAgentOpts = opts;
      }
      close = closeMock;
      destroy = destroyMock;
    }

    const undiciFetchMock = vi.fn(async () => nextResponse());
    const loadUndiciSpy = vi
      .spyOn(loadUndiciModule, 'loadUndici')
      .mockResolvedValue({
        EnvHttpProxyAgent: FakeEnvHttpProxyAgent,
        fetch: undiciFetchMock,
      } as never);

    const args = {
      config: {
        getAllConfiguredModels: () => [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://asr-pin.example/v1',
            envKey: 'VOICE_KEY',
          },
        ],
      },
      settings: {
        isTrusted: true,
        merged: { env: { VOICE_KEY: 'sk-test' } },
      } as unknown as LoadedSettings,
      voiceModel: 'qwen3-asr-flash',
    };

    // Silent PCM16 WAV short-circuits before loading undici or opening a dispatcher.
    const silentText = await transcribeVoiceAudio(
      { data: makeSilentPcm16Wav(), mimeType: 'audio/wav' },
      args,
    );
    expect(silentText).toBe('');
    expect(loadUndiciSpy).not.toHaveBeenCalled();

    // Non-silent audio pins the validated IP on EnvHttpProxyAgent and closes cleanly.
    const savedInsecure = process.env['QWEN_TLS_INSECURE'];
    delete process.env['QWEN_TLS_INSECURE'];
    try {
      const text = await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        args,
      );
      expect(text).toBe('pinned ok');
      expect(loadUndiciSpy).toHaveBeenCalledTimes(1);
      expect(undiciFetchMock).toHaveBeenCalledTimes(1);
      expect(capturedAgentOpts?.connect?.lookup).toBeTypeOf('function');
      expect(capturedAgentOpts?.connect?.rejectUnauthorized).toBeUndefined();
      expect(capturedAgentOpts?.requestTls).toBeUndefined();
      expect(capturedAgentOpts?.proxyTls).toBeUndefined();
      expect(
        await runLookup(
          capturedAgentOpts!.connect!.lookup!,
          'asr-pin.example',
          {
            all: true,
          },
        ),
      ).toEqual({
        address: [{ address: '93.184.216.34', family: 4 }],
        family: undefined,
      });
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(destroyMock).not.toHaveBeenCalled();

      // QWEN_TLS_INSECURE=1 forwards rejectUnauthorized: false across TLS options.
      process.env['QWEN_TLS_INSECURE'] = '1';
      await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        args,
      );
      expect(capturedAgentOpts?.connect?.rejectUnauthorized).toBe(false);
      expect(capturedAgentOpts?.requestTls).toEqual({
        rejectUnauthorized: false,
      });
      expect(capturedAgentOpts?.proxyTls).toEqual({
        rejectUnauthorized: false,
      });
    } finally {
      if (savedInsecure === undefined) delete process.env['QWEN_TLS_INSECURE'];
      else process.env['QWEN_TLS_INSECURE'] = savedInsecure;
    }

    // Redirect aborts before consuming body and destroys the dispatcher instead of hanging close().
    closeMock.mockClear();
    destroyMock.mockClear();
    nextResponse = () =>
      new Response('redirect', {
        status: 302,
        headers: { location: 'http://127.0.0.1/evil' },
      });
    await expect(
      transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        args,
      ),
    ).rejects.toThrow('Voice transcription request redirected.');
    expect(destroyMock).toHaveBeenCalledTimes(1);
    expect(closeMock).not.toHaveBeenCalled();

    // When a test or host replaces `globalThis.fetch`, honor it instead of
    // switching to the pinned undici dispatcher.
    loadUndiciSpy.mockClear();
    const originalGlobalFetch = globalThis.fetch;
    const stubbedGlobalFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'stubbed global fetch ok' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;
    globalThis.fetch = stubbedGlobalFetch;
    try {
      const stubbedText = await transcribeVoiceAudio(
        { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/wav' },
        args,
      );
      expect(stubbedText).toBe('stubbed global fetch ok');
      expect(stubbedGlobalFetch).toHaveBeenCalledTimes(1);
      expect(loadUndiciSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalGlobalFetch;
    }
  });

  it('forwards pinned lookup into both streaming WebSocket transports', async () => {
    dnsLookupPromiseMock.mockResolvedValueOnce([{ address: '8.8.8.8' }]);
    const lookup = await resolveVoiceBaseUrlNetworkAllowed({
      model: 'paraformer-realtime-v2',
      baseUrl: 'https://stream-pin.example/v1',
    });
    expect(lookup).toBeDefined();

    const makeMockSocket = (): SocketLike => ({
      readyState: 1,
      OPEN: 1,
      send: vi.fn(),
      close: vi.fn(),
      on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
        if (event === 'open') {
          queueMicrotask(() => cb());
        }
      }),
    });

    let streamLookup: VoicePinnedLookup | undefined;
    const abortA = new AbortController();
    const p1 = openVoiceStream(
      {
        baseUrl: 'https://stream-pin.example/v1',
        model: 'paraformer-realtime-v2',
        apiKey: 'sk-test',
      },
      {},
      {
        lookup,
        abortSignal: abortA.signal,
        createWebSocket: (_url, opts) => {
          streamLookup = opts.lookup;
          queueMicrotask(() => abortA.abort());
          return makeMockSocket();
        },
      },
    );
    await expect(p1).rejects.toThrow(/aborted/i);
    expect(streamLookup).toBe(lookup);

    let realtimeLookup: VoicePinnedLookup | undefined;
    const abortB = new AbortController();
    const p2 = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://stream-pin.example/v1',
        model: 'qwen3-asr-flash-realtime',
        apiKey: 'sk-test',
      },
      {},
      {
        lookup,
        abortSignal: abortB.signal,
        createWebSocket: (_url, opts) => {
          realtimeLookup = opts.lookup;
          queueMicrotask(() => abortB.abort());
          return makeMockSocket();
        },
      },
    );
    await expect(p2).rejects.toThrow(/aborted/i);
    expect(realtimeLookup).toBe(lookup);
  });
});
