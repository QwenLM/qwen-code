/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomRequest } from '../request/customRequest.js';
import { CustomResponse } from '../response/customResponse.js';
import { HttpTransport } from './httpTransport.js';
import {
  bindModelRequestPhysicalObservation,
  registerModelRequestPhysicalObservation,
} from './modelRequestPhysicalObservation.js';
import { onModelRequestObservation } from '../../model-request/request-scope.js';
import type { ModelRequestObserver } from '../../model-request/types.js';

const fetches = vi.hoisted(() => ({
  send: vi.fn(),
  withoutCertVerification: vi.fn(),
}));
vi.mock('../../utils/fetch.js', () => ({
  proxiedFetch: fetches.send,
  fetchWithResolvedIp: fetches.send,
  fetchWithoutCertVerification: fetches.withoutCertVerification,
  withFetchTimeouts: (init: RequestInit, timeouts: object) => ({
    ...init,
    timeouts,
  }),
}));

function request(
  options: Partial<ConstructorParameters<typeof CustomRequest>[0]> = {},
) {
  return new CustomRequest({
    url: 'https://example.test/resource',
    method: 'GET',
    headers: {},
    streamResponse: false,
    connectTimeoutMs: 3_000,
    responseHeadersTimeoutMs: 30_000,
    ...options,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  fetches.send.mockReset();
  fetches.withoutCertVerification.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('HttpTransport skipTlsVerify', () => {
  it.each(['https://192.0.2.1/ping', 'https://[2001:db8::1]:8443/ping'])(
    '%s 显式标记后走独立 TLS 校验路径',
    async (url) => {
      fetches.withoutCertVerification.mockResolvedValue(new Response('ok'));
      await new HttpTransport().invoke(
        request({ url, skipTlsVerify: true }),
        CustomResponse.initial(),
      );
      expect(fetches.withoutCertVerification).toHaveBeenCalledWith(
        url,
        expect.any(Object),
      );
      expect(fetches.send).not.toHaveBeenCalled();
    },
  );

  it('指定代理时走代理并保留默认校验', async () => {
    fetches.send.mockResolvedValue(new Response('ok'));
    await new HttpTransport().invoke(
      request({
        url: 'https://192.0.2.1/ping',
        skipTlsVerify: true,
        proxy: 'http://proxy.test:8080',
      }),
      CustomResponse.initial(),
    );
    expect(fetches.send).toHaveBeenCalledWith(
      'https://192.0.2.1/ping',
      expect.any(Object),
      { proxyUrl: 'http://proxy.test:8080' },
    );
    expect(fetches.withoutCertVerification).not.toHaveBeenCalled();
  });

  it.each(['https://192.0.2.1/ping', 'https://api.qoder.sh/ping'])(
    '%s 未标记时保持默认路径',
    async (url) => {
      fetches.send.mockResolvedValue(new Response('ok'));
      await new HttpTransport().invoke(
        request({ url }),
        CustomResponse.initial(),
      );
      expect(fetches.send).toHaveBeenCalled();
      expect(fetches.withoutCertVerification).not.toHaveBeenCalled();
    },
  );

  it('HTTPDNS IP 仍保留 URL 域名校验', async () => {
    fetches.send.mockResolvedValue(new Response('ok'));
    await new HttpTransport().invoke(
      request({ url: 'https://api.qoder.sh/ping', ip: '192.0.2.1' }),
      CustomResponse.initial(),
    );
    expect(fetches.send).toHaveBeenCalledWith(
      'https://api.qoder.sh/ping',
      expect.any(Object),
      { ip: '192.0.2.1', originalHostname: 'api.qoder.sh' },
    );
    expect(fetches.withoutCertVerification).not.toHaveBeenCalled();
  });
});

describe('HttpTransport caller cancellation', () => {
  it('调用方取消原因原样保留', async () => {
    const caller = new AbortController();
    fetches.send.mockImplementation(
      async (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener(
            'abort',
            () => reject(init.signal!.reason),
            { once: true },
          );
        }),
    );
    const pending = new HttpTransport()
      .invoke(request({ signal: caller.signal }), CustomResponse.initial())
      .catch((error: unknown) => error);
    const reason = new Error('caller cancelled');
    caller.abort(reason);
    expect(await pending).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('直接传递调用方信号，不新建定时器', async () => {
    fetches.send.mockResolvedValue(new Response('ok'));
    const caller = new AbortController();
    await new HttpTransport().invoke(
      request({ signal: caller.signal }),
      CustomResponse.initial(),
    );
    expect(fetches.send.mock.calls[0][1].signal).toBe(caller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('HttpTransport stream deadlines', () => {
  it('流式请求带上已结算的响应头期限，正文空闲交给读流层', async () => {
    fetches.send.mockResolvedValue(new Response('ok'));
    await new HttpTransport().invoke(
      request({
        method: 'POST',
        streamResponse: true,
        responseHeadersTimeoutMs: 3_600_000,
        bodyIdleTimeoutMs: 900_000,
      }),
      CustomResponse.initial(),
    );
    expect(fetches.send.mock.calls[0][1].timeouts).toEqual({
      connectTimeoutMs: 3_000,
      requestTimeoutMs: 3_600_000,
      bodyIdleTimeoutMs: 0,
    });
  });
});

describe('HttpTransport 不记录物理发送遥测', () => {
  it.each(['success', 'error'] as const)(
    '%s 时不发布物理事件，发送结果保持不变',
    async (outcome) => {
      const identity = {
        sessionId: 'physical-session',
        requestSetId: 'physical-task',
        requestId: 'request',
      };
      const observe = vi.fn<ModelRequestObserver>();
      const stop = onModelRequestObservation(identity, observe);
      const unregister = registerModelRequestPhysicalObservation(identity, {
        identity,
        model: 'test-model',
      });
      const input = request({ requestId: identity.requestId });
      bindModelRequestPhysicalObservation(input, identity);
      const response = new Response('ok');
      const failure = new Error('socket failed');
      if (outcome === 'success') fetches.send.mockResolvedValue(response);
      else fetches.send.mockRejectedValue(failure);

      try {
        const output = CustomResponse.initial();
        const pending = new HttpTransport().invoke(input, output);
        if (outcome === 'success') {
          await pending;
          expect(output.raw).toBe(response);
        } else {
          await expect(pending).rejects.toBe(failure);
        }
        expect(fetches.send).toHaveBeenCalledOnce();
        expect(observe).not.toHaveBeenCalled();
      } finally {
        stop();
        unregister();
      }
    },
  );
});
