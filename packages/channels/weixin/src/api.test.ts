import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getUpdatesOnce,
  getUploadUrl,
  sendMessage,
  sendMessageOnce,
  uploadToCdn,
} from './api.js';
import { WEIXIN_POLL_TIMED_OUT } from './weixin-protocol.js';
import { MessageItemType, MessageState, MessageType } from './types.js';

describe('uploadToCdn', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    'HTTPS://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=abc',
    'HtTpS://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=abc',
  ])('accepts %s CDN upload URLs', async (uploadUrl) => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: vi.fn((name: string) =>
          name.toLowerCase() === 'x-encrypted-param' ? 'cdn-param' : null,
        ),
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      uploadToCdn(uploadUrl, 'filekey-123', Buffer.from('encrypted')),
    ).resolves.toBe('cdn-param');

    expect(fetchMock).toHaveBeenCalledWith(
      uploadUrl,
      expect.objectContaining({
        method: 'POST',
        body: Buffer.from('encrypted'),
      }),
    );
  });

  it('rejects uppercase HTTP CDN upload URLs', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      uploadToCdn(
        'HTTP://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=abc',
        'filekey-123',
        Buffer.from('encrypted'),
      ),
    ).rejects.toThrow('CDN upload URL must use HTTPS');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('HTTP 200 body transport interruption retry semantics', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const sampleMsg = {
    to_user_id: 'wx_alice@im.wechat',
    from_user_id: '',
    client_id: 'cid-1',
    message_type: MessageType.BOT,
    message_state: MessageState.FINISH,
    context_token: 'ctx-1',
    item_list: [{ type: MessageItemType.TEXT, text_item: { text: 'hi' } }],
  };

  it('retries Legacy sendMessage when reading an HTTP 200 body throws a transport TypeError', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          text: vi.fn().mockRejectedValue(new TypeError('terminated')),
        };
      }
      return {
        ok: true,
        status: 200,
        text: vi.fn().mockResolvedValue(JSON.stringify({ ret: 0, errcode: 0 })),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = sendMessage('https://wx.invalid', 'tok', sampleMsg);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(promise).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('retries Legacy getUploadUrl when reading an HTTP 200 body throws a transport TypeError', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          text: vi.fn().mockRejectedValue(new TypeError('terminated')),
        };
      }
      return {
        ok: true,
        status: 200,
        text: vi
          .fn()
          .mockResolvedValue(
            JSON.stringify({ ret: 0, upload_param: 'param-ok' }),
          ),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = getUploadUrl(
      'https://wx.invalid',
      'tok',
      'wx_alice@im.wechat',
      'fk',
      10,
      'md5',
      16,
      '00'.repeat(16),
    );
    await vi.advanceTimersByTimeAsync(1500);
    await expect(promise).resolves.toBe('param-ok');
    expect(calls).toBe(2);
  });

  it('never retries managed sendMessageOnce on HTTP 200 body transport TypeError', async () => {
    let calls = 0;
    const fetchImpl = vi.fn().mockImplementation(async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        text: vi.fn().mockRejectedValue(new TypeError('terminated')),
      };
    }) as unknown as typeof fetch;

    await expect(
      sendMessageOnce('https://wx.invalid', 'tok', sampleMsg, { fetchImpl }),
    ).rejects.toThrow(TypeError);
    expect(calls).toBe(1);
  });
});

describe('getUpdatesOnce poll deadline ownership', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not arm an internal 40s timer when timeoutMs is above 40000', async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn().mockImplementation(
      (_input: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal as AbortSignal;
          capturedSignal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    ) as unknown as typeof fetch;

    const promise = getUpdatesOnce('https://wx.invalid', 'tok', 'buf-1', {
      timeoutMs: 45_000,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    const resp = await promise;
    expect(resp).toMatchObject({
      ret: 0,
      msgs: [],
      get_updates_buf: 'buf-1',
    });
    expect(
      (resp as unknown as Record<symbol, unknown>)[WEIXIN_POLL_TIMED_OUT],
    ).toBe(true);
  });
});
