/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchError } from '../../utils/fetch.js';
import {
  discoverProviderModels,
  isProbeableLocalBaseUrl,
  probeServerContextWindow,
} from '../model-discovery.js';

const { fetchWithPolicyMock } = vi.hoisted(() => ({
  fetchWithPolicyMock: vi.fn(),
}));

vi.mock('../../utils/fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/fetch.js')>();
  return {
    ...actual,
    fetchWithPolicy: fetchWithPolicyMock,
  };
});

function response(body: unknown, status = 200) {
  return {
    kind: 'response' as const,
    status,
    statusText: '',
    contentType: 'application/json',
    contentDisposition: '',
    body: Buffer.from(JSON.stringify(body)),
    finalUrl: 'https://example.com/v1/models',
  };
}

const options = {
  baseUrl: ' https://example.com/v1/ ',
  apiKey: ' secret-key ',
  staticModels: [
    { id: 'known-a', contextWindowSize: 1000 },
    { id: 'known-b', enableThinking: true },
    { id: 'retired' },
  ],
};

/** `{ id }` entries, one per id. */
const ids = (...values: string[]) => values.map((id) => ({ id }));

/** Serves `{ data }` from the catalog endpoint and runs discovery. */
function discoverFrom(data: unknown[]) {
  fetchWithPolicyMock.mockResolvedValue(response({ data }));
  return discoverProviderModels(options);
}

describe('discoverProviderModels', () => {
  beforeEach(() => {
    fetchWithPolicyMock.mockReset();
  });

  it.each([
    ['openai', 'https://example.com/prefix/models', 'Authorization'],
    [
      'openai-responses',
      'https://example.com/prefix/v1/models',
      'Authorization',
    ],
    [
      'anthropic',
      'https://example.com/prefix/v1/models?limit=1000',
      'Authorization',
    ],
  ] as const)(
    'uses %s listing conventions and accepts gateway maps',
    async (protocol, url, authHeader) => {
      fetchWithPolicyMock.mockResolvedValue(
        response({ models: { 'gateway-model': {} } }),
      );
      await expect(
        discoverProviderModels({
          ...options,
          baseUrl: 'https://example.com/prefix',
          protocol,
        }),
      ).resolves.toEqual([{ id: 'gateway-model' }]);
      expect(fetchWithPolicyMock).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          headers: expect.objectContaining({
            [authHeader]: 'Bearer secret-key',
          }),
        }),
      );
    },
  );

  it.each([
    ['https://api.anthropic.com', true],
    ['https://sandbox.anthropic.com/prefix', true],
    ['https://API.ANTHROPIC.COM:443/v1/', true],
    ['https://proxy.example.com/prefix', false],
    ['https://api.anthropic.com.evil.example/v1', false],
    ['https://api.anthropic.com@proxy.example.com/v1', false],
  ])('matches runtime Anthropic auth for %s', async (baseUrl, native) => {
    fetchWithPolicyMock.mockResolvedValue(response({ data: ids('model') }));
    await discoverProviderModels({
      ...options,
      baseUrl,
      protocol: 'anthropic',
    });
    const headers = fetchWithPolicyMock.mock.calls[0][1].headers;
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['x-api-key']).toBe(native ? 'secret-key' : undefined);
    expect(headers.Authorization).toBe(
      native ? undefined : 'Bearer secret-key',
    );
  });

  it('ignores malformed gateway map entries instead of offering their keys', async () => {
    fetchWithPolicyMock.mockResolvedValue(
      response({
        models: { valid: {}, nil: null, list: [], scalar: 'invalid' },
      }),
    );
    await expect(discoverProviderModels(options)).resolves.toEqual([
      { id: 'valid' },
    ]);
    fetchWithPolicyMock.mockResolvedValue(
      response({ models: { nil: null, scalar: true } }),
    );
    await expect(discoverProviderModels(options)).resolves.toBeNull();
  });

  it('can disable redirects without changing the preset default', async () => {
    fetchWithPolicyMock.mockResolvedValue(response({ data: ids('model') }));
    await discoverProviderModels({ ...options, maxRedirects: 0 });
    expect(fetchWithPolicyMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ maxRedirects: 0 }),
    );
    await discoverProviderModels(options);
    expect(fetchWithPolicyMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ maxRedirects: 2 }),
    );
  });

  it('returns every served id uncurated and preserves provider order without dates', async () => {
    await expect(
      discoverFrom([
        { id: 'known-b' },
        { id: 'new-model' },
        { id: 'known-a' },
        { id: 'new-model' },
        { id: ' padded-model ' },
        { id: 'qwen2-audio-instruct' },
        { id: 'qwen-vl-ocr-latest' },
        { id: 'wan2.7-t2v-plus' },
      ]),
    ).resolves.toEqual([
      { id: 'known-b', enableThinking: true },
      { id: 'new-model' },
      { id: 'known-a', contextWindowSize: 1000 },
      { id: 'padded-model' },
      { id: 'qwen2-audio-instruct' },
      { id: 'qwen-vl-ocr-latest' },
      { id: 'wan2.7-t2v-plus' },
    ]);
    expect(fetchWithPolicyMock).toHaveBeenCalledWith(
      'https://example.com/v1/models',
      expect.objectContaining({
        timeoutMs: 5000,
        maxBytes: 1024 * 1024,
        maxRedirects: 2,
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer secret-key',
        },
      }),
    );
  });

  it('sorts served models by creation time with newest first', async () => {
    await expect(
      discoverFrom([
        { id: 'older-model', created: 100 },
        { id: 'newest-model', created: 300 },
        { id: 'same-age-model', created: 200 },
        { id: 'known-a', created: 200 },
      ]),
    ).resolves.toEqual([
      { id: 'newest-model' },
      { id: 'same-age-model' },
      { id: 'known-a', contextWindowSize: 1000 },
      { id: 'older-model' },
    ]);
  });

  it('preserves provider order when creation dates are incomplete', async () => {
    await expect(
      discoverFrom([
        { id: 'older-model', created: 100 },
        { id: 'undated-model' },
        { id: 'newer-model', created: 200 },
      ]),
    ).resolves.toEqual(ids('older-model', 'undated-model', 'newer-model'));
  });

  it('preserves provider order when creation dates are invalid', async () => {
    await expect(
      discoverFrom([
        { id: 'string-dated', created: '100' },
        { id: 'newest-model', created: 300 },
        { id: 'null-dated', created: null },
        { id: 'negative-dated', created: -1 },
      ]),
    ).resolves.toEqual([
      { id: 'string-dated' },
      { id: 'newest-model' },
      { id: 'null-dated' },
      { id: 'negative-dated' },
    ]);
  });

  it.each([
    [{ id: 'model-a' }],
    { data: ['model-a'] },
    { data: [{ id: '' }] },
    { data: [] },
    { data: [{ id: 'model-a' }, null] },
    { models: [{ id: 'model-a' }] },
  ])('rejects a non-standard or empty listing: %j', async (body) => {
    fetchWithPolicyMock.mockResolvedValue(response(body));

    await expect(discoverProviderModels(options)).resolves.toBeNull();
  });

  it.each([
    [
      'keeps valid ids and skips ones with structural or control bytes',
      ids('a, b', 'bad\u001b[31mid', 'del\u007fete', 'good-model'),
      ids('good-model'),
    ],
    [
      'skips ids with invisible or formatting characters',
      ids(
        'qwen3.7-plus',
        'qwen3.7\u200b-plus',
        '\u200bqwen-lookalike',
        'qwen\u202e3.7',
        'soft\u00adhyphen',
        'a\ufeffb',
        'qwen\u20663',
        'line\u2028sep',
        'para\u2029sep',
        'arabic\u061cmark',
        'mongolian\u180evs',
      ),
      ids('qwen3.7-plus'),
    ],
    [
      'skips ids with unassigned, private-use, or surrogate code points',
      ids(
        'unassigned\u2065point',
        'private\ue000use',
        'surrogate\ud800point',
        'good-model',
      ),
      ids('good-model'),
    ],
    [
      'skips ids with C1 control bytes',
      ids(
        'csi\u009b31m',
        'nel\u0085line',
        'dcs\u0090string',
        'st\u009cterm',
        'good-model',
      ),
      ids('good-model'),
    ],
    [
      'skips ids longer than a plausible model name',
      ids('a'.repeat(257), 'b'.repeat(256), 'good-model'),
      ids('b'.repeat(256), 'good-model'),
    ],
  ])('%s', async (_title, data, expected) => {
    await expect(discoverFrom(data)).resolves.toEqual(expected);
  });

  it('falls back when every served id is unsafe', async () => {
    await expect(discoverFrom(ids('a, b', '\u0007bell'))).resolves.toBeNull();
  });

  it.each([
    response({ data: [{ id: 'model-a' }] }, 401),
    {
      kind: 'cross-host-redirect' as const,
      originalUrl: 'https://example.com/v1/models',
      redirectUrl: 'https://other.example/models',
      status: 302,
    },
  ])('falls back for an unsuccessful response', async (result) => {
    fetchWithPolicyMock.mockResolvedValue(result);

    await expect(discoverProviderModels(options)).resolves.toBeNull();
  });

  it('falls back when the request or JSON parsing fails', async () => {
    fetchWithPolicyMock.mockRejectedValueOnce(new Error('offline'));
    await expect(discoverProviderModels(options)).resolves.toBeNull();

    fetchWithPolicyMock.mockResolvedValueOnce({
      ...response({}),
      body: Buffer.from('{'),
    });
    await expect(discoverProviderModels(options)).resolves.toBeNull();
  });

  it('does not request a catalog without both endpoint and key', async () => {
    await expect(
      discoverProviderModels({ ...options, apiKey: '' }),
    ).resolves.toBeNull();
    await expect(
      discoverProviderModels({ ...options, baseUrl: '' }),
    ).resolves.toBeNull();

    expect(fetchWithPolicyMock).not.toHaveBeenCalled();
  });

  it('passes caller cancellation to the bounded request', async () => {
    fetchWithPolicyMock.mockResolvedValue(response({ data: [{ id: 'new' }] }));
    const controller = new AbortController();

    await discoverProviderModels({ ...options, signal: controller.signal });

    expect(fetchWithPolicyMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it('extracts served context window metadata without overriding static presets or persisting n_ctx_train', async () => {
    await expect(
      discoverFrom([
        { id: 'vllm-model', max_model_len: 131_072 },
        { id: 'openrouter-model', context_length: 65_536 },
        { id: 'gateway-model', max_context_length: 32_768 },
        { id: 'groq-model', context_window: 16_384 },
        { id: 'direct-nctx', n_ctx: 8_192 },
        { id: 'llama-train-only', meta: { n_ctx_train: 262_144 } },
        { id: 'known-a', max_model_len: 999_999 },
        { id: 'known-b', max_model_len: 131_072 },
        { id: 'invalid-ctx', max_model_len: 100 },
      ]),
    ).resolves.toEqual([
      { id: 'vllm-model', contextWindowSize: 131_072 },
      { id: 'openrouter-model', contextWindowSize: 65_536 },
      { id: 'gateway-model', contextWindowSize: 32_768 },
      { id: 'groq-model', contextWindowSize: 16_384 },
      { id: 'direct-nctx', contextWindowSize: 8_192 },
      { id: 'llama-train-only' },
      { id: 'known-a', contextWindowSize: 1000 },
      { id: 'known-b', enableThinking: true, contextWindowSize: 131_072 },
      { id: 'invalid-ctx' },
    ]);
  });
});

describe('isProbeableLocalBaseUrl', () => {
  it.each([
    ['http://127.0.0.1:8080/v1', true],
    ['http://localhost:11434/v1', true],
    ['http://[::1]:8080/v1', true],
    ['http://192.168.1.42:8000/v1', true],
    ['http://10.0.0.5:8000/v1', true],
    ['http://host.docker.internal:8080/v1', true],
    ['https://api.openai.com/v1', false],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', false],
    ['https://idealab.alibaba-inc.com/api/openai/v1', false],
    ['http://169.254.169.254/v1', false],
    ['http://[::ffff:169.254.169.254]/v1', false],
    ['http://[fd00:ec2::254]/v1', false],
    ['http://metadata.google.internal/v1', false],
    ['http://metadata/v1', false],
    ['http://instance-data/v1', false],
    ['http://0.0.0.0:8080/v1', false],
    ['http://user:pass@127.0.0.1:8080/v1', false],
    ['ftp://127.0.0.1/v1', false],
  ])('classifies %s as probeable=%s', (url, expected) => {
    expect(isProbeableLocalBaseUrl(url)).toBe(expected);
  });
});

describe('probeServerContextWindow', () => {
  beforeEach(() => {
    fetchWithPolicyMock.mockReset();
  });

  it('returns served max_model_len from /v1/models without querying /props', async () => {
    fetchWithPolicyMock.mockResolvedValueOnce(
      response({
        data: [{ id: 'Qwen/Qwen3.6-35B-A3B', max_model_len: 131_072 }],
      }),
    );

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8000/v1',
        modelId: 'Qwen/Qwen3.6-35B-A3B',
      }),
    ).resolves.toBe(131_072);

    expect(fetchWithPolicyMock).toHaveBeenCalledTimes(1);
    expect(fetchWithPolicyMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/v1/models',
      expect.objectContaining({ maxRedirects: 0, retryTransient: false }),
    );
  });

  it('prefers llama.cpp /props default_generation_settings.n_ctx over /v1/models meta.n_ctx_train', async () => {
    fetchWithPolicyMock
      .mockResolvedValueOnce(
        response({
          data: [
            {
              id: 'Qwen3.6-35B-A3B-Q4_K_M.gguf',
              meta: { n_ctx_train: 262_144 },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        response({
          default_generation_settings: { n_ctx: 65_536 },
        }),
      );

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: 'local-token',
        modelId: 'Qwen/Qwen3.6-35B-A3B',
      }),
    ).resolves.toBe(65_536);

    expect(fetchWithPolicyMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:8080/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer local-token',
        }),
      }),
    );
    expect(fetchWithPolicyMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:8080/props',
      expect.objectContaining({
        maxRedirects: 0,
        retryTransient: false,
      }),
    );
  });

  it('falls back to /v1/models meta.n_ctx_train when /props is unavailable', async () => {
    fetchWithPolicyMock
      .mockResolvedValueOnce(
        response({
          data: [
            {
              id: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
              meta: { n_ctx_train: 262_144 },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(response({}, 404));

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
      }),
    ).resolves.toBe(262_144);
  });

  it('inherits no window when distinct served ids normalize to the same key', async () => {
    fetchWithPolicyMock
      .mockResolvedValueOnce(
        response({
          data: [
            { id: 'team-a/Qwen3.6-35B-A3B', max_model_len: 262_144 },
            { id: 'team-b/Qwen3.6-35B-A3B', max_model_len: 32_768 },
          ],
        }),
      )
      .mockResolvedValueOnce(response({}, 404));

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'Qwen3.6-35B-A3B',
      }),
    ).resolves.toBeUndefined();
  });

  it('inherits no window from a differently prefixed qualified served id', async () => {
    fetchWithPolicyMock
      .mockResolvedValueOnce(
        response({
          data: [{ id: 'team-b/Qwen3.6-35B-A3B', max_model_len: 1_000_000 }],
        }),
      )
      .mockResolvedValueOnce(response({}, 404));

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'team-a/Qwen3.6-35B-A3B',
      }),
    ).resolves.toBeUndefined();

    expect(fetchWithPolicyMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:8080/props',
      expect.anything(),
    );
  });

  it('inherits no window from an unrelated sole served model', async () => {
    fetchWithPolicyMock
      .mockResolvedValueOnce(
        response({
          data: [{ id: 'gateway-proxy-model', max_model_len: 1_000_000 }],
        }),
      )
      .mockResolvedValueOnce(response({}, 404));

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'Qwen/Qwen3.6-35B-A3B',
      }),
    ).resolves.toBeUndefined();

    expect(fetchWithPolicyMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:8080/props',
      expect.anything(),
    );
  });

  it('uses the sole served window when the request carries no model id', async () => {
    fetchWithPolicyMock.mockResolvedValueOnce(
      response({
        data: [{ id: 'gateway-proxy-model', max_model_len: 131_072 }],
      }),
    );

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: '',
      }),
    ).resolves.toBe(131_072);

    expect(fetchWithPolicyMock).toHaveBeenCalledTimes(1);
  });

  it('matches a served id whose provider prefix the request omits when unambiguous', async () => {
    fetchWithPolicyMock.mockResolvedValueOnce(
      response({
        data: [
          { id: 'team-a/Qwen3.6-35B-A3B', max_model_len: 262_144 },
          { id: 'team-b/Qwen3.5-9B', max_model_len: 32_768 },
        ],
      }),
    );

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'Qwen3.6-35B-A3B',
      }),
    ).resolves.toBe(262_144);

    expect(fetchWithPolicyMock).toHaveBeenCalledTimes(1);
  });

  it('matches an unqualified served id when the request carries the prefix', async () => {
    fetchWithPolicyMock.mockResolvedValueOnce(
      response({
        data: [
          { id: 'Qwen3.6-35B-A3B', max_model_len: 262_144 },
          { id: 'team-b/Qwen3.5-9B', max_model_len: 32_768 },
        ],
      }),
    );

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'Qwen/Qwen3.6-35B-A3B',
      }),
    ).resolves.toBe(262_144);

    expect(fetchWithPolicyMock).toHaveBeenCalledTimes(1);
  });

  it('short-circuits without querying /props when /v1/models fails at connection level', async () => {
    fetchWithPolicyMock.mockRejectedValueOnce(
      new FetchError('connect ECONNREFUSED', 'ECONNREFUSED'),
    );

    await expect(
      probeServerContextWindow({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'Qwen/Qwen3.6-35B-A3B',
      }),
    ).resolves.toBeUndefined();

    expect(fetchWithPolicyMock).toHaveBeenCalledTimes(1);
  });

  it('skips probing for non-local public URLs', async () => {
    await expect(
      probeServerContextWindow({
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'qwen/qwen3.6-plus',
      }),
    ).resolves.toBeUndefined();

    expect(fetchWithPolicyMock).not.toHaveBeenCalled();
  });
});
