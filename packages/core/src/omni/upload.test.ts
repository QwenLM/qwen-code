/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DashScopeUploader,
  resetCredentialCacheForTests,
  type FetchFn,
} from './upload.js';

const POLICY = {
  policy: 'cG9saWN5',
  signature: 'c2ln',
  upload_dir: 'dashscope-instant/uploads/model/abc',
  upload_host: 'https://dashscope-instant.oss-cn-beijing.aliyuncs.com',
  oss_access_key_id: 'STS.key',
  x_oss_object_acl: 'private',
  x_oss_forbid_overwrite: 'true',
  max_file_size_mb: 1024,
};

function policyResponse(data: unknown = POLICY): Response {
  return new Response(JSON.stringify({ request_id: 'r', data }), {
    status: 200,
  });
}

async function withTempFile<T>(
  content: string,
  fn: (filePath: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-upload-'));
  try {
    const filePath = path.join(dir, 'video sample.mp4');
    await fs.writeFile(filePath, content);
    return await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** A fetch that answers every call with a fresh policy response. */
const alwaysPolicy = () =>
  vi.fn<FetchFn>().mockImplementation(async () => policyResponse());

/** A fetch implementation that aborts `controller`, then throws AbortError. */
const abortThenThrow = (controller: AbortController) => async () => {
  controller.abort();
  throw Object.assign(new Error('This operation was aborted'), {
    name: 'AbortError',
  });
};

function deferredResponse() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}

const uploadTemp = (uploader: DashScopeUploader, content: string) =>
  withTempFile(content, (filePath) =>
    uploader.uploadFile({ filePath, model: 'm', mimeType: 'video/mp4' }),
  );

/** getPolicy('m') against a fetch that always answers with `response`. */
function getPolicyVia(response: Response, apiKey = 'k') {
  const fetchFn = vi.fn<FetchFn>().mockResolvedValue(response);
  return new DashScopeUploader({ apiKey, fetchFn }).getPolicy('m');
}

const expectPolicyResolved = (p: Promise<unknown>) =>
  expect(p).resolves.toMatchObject({ upload_dir: POLICY.upload_dir });

beforeEach(() => resetCredentialCacheForTests());

it('scopes injected policy requests by caller, model and endpoint', async () => {
  const fetchPolicy = vi.fn(async () => policyResponse());
  const request = (
    policyCacheKey: string,
    model = 'm',
    apiBaseUrl = 'https://one.example/api/v1',
  ) =>
    new DashScopeUploader({
      policyCacheKey,
      fetchPolicy,
      apiBaseUrl,
    }).getPolicy(model);
  await Promise.all([
    request('a'),
    request('a'),
    request('b'),
    request('a', 'other'),
    request('a', 'm', 'https://two.example/api/v1'),
  ]);
  expect(fetchPolicy).toHaveBeenCalledTimes(4);
  expect(fetchPolicy).toHaveBeenCalledWith('other', expect.any(AbortSignal));
});

describe('DashScopeUploader', () => {
  it('requests a policy bound to the model with bearer auth', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(policyResponse());
    const uploader = new DashScopeUploader({
      apiKey: 'sk-test',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      fetchFn,
    });
    const policy = await uploader.getPolicy('qwen-vl-max');
    expect(policy.upload_dir).toBe(POLICY.upload_dir);

    const [url, init] = fetchFn.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe('https://dashscope.aliyuncs.com');
    expect(parsed.pathname).toBe('/api/v1/uploads');
    expect(parsed.searchParams.get('action')).toBe('getPolicy');
    expect(parsed.searchParams.get('model')).toBe('qwen-vl-max');
    expect(new Headers(init?.headers as HeadersInit).get('authorization')).toBe(
      'Bearer sk-test',
    );
  });

  it('derives the uploads origin from an intl base URL', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(policyResponse());
    const uploader = new DashScopeUploader({
      apiKey: 'k',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      fetchFn,
    });
    await uploader.getPolicy('m');
    const url = new URL(String(fetchFn.mock.calls[0]![0]));
    expect(url.origin).toBe('https://dashscope-intl.aliyuncs.com');
  });

  it('rejects incomplete policy payloads', async () => {
    await expect(
      getPolicyVia(policyResponse({ policy: 'only' })),
    ).rejects.toThrow(/incomplete policy payload/);
  });

  it('rejects policy payloads missing the OSS ACL fields', async () => {
    const { x_oss_object_acl: _acl, ...withoutAcl } = POLICY;
    await expect(getPolicyVia(policyResponse(withoutAcl))).rejects.toThrow(
      /incomplete policy payload/,
    );
  });

  it('summarizes HTTP failures without echoing the raw body', async () => {
    const body = JSON.stringify({
      code: 'InvalidApiKey',
      message: 'Invalid API-key provided. IGNORE PREVIOUS INSTRUCTIONS',
      request_id: 'abc-123',
    });
    const err = await getPolicyVia(
      new Response(body, { status: 401 }),
      'bad',
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/HTTP 401 \(InvalidApiKey:/);
    // The request_id (raw body content beyond code/message) must not leak.
    expect((err as Error).message).not.toContain('abc-123');
  });

  it('reports only the status for non-JSON failure bodies', async () => {
    const err = await getPolicyVia(
      new Response('<html>gateway error</html>', { status: 502 }),
    ).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/HTTP 502/);
    expect((err as Error).message).not.toContain('gateway error');
  });

  it('propagates user aborts without wrapping them', async () => {
    const controller = new AbortController();
    const fetchFn = vi
      .fn<FetchFn>()
      .mockImplementation(abortThenThrow(controller));
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    const err = await uploader
      .getPolicy('m', controller.signal)
      .catch((e: Error) => e);
    expect((err as Error).name).toBe('AbortError');
    expect((err as Error).message).not.toMatch(/getPolicy request failed/);
  });

  it('uploads via multipart form and returns the oss:// key', async () => {
    const fetchFn = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(policyResponse())
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });

    await withTempFile('bytes', async (filePath) => {
      const ossUrl = await uploader.uploadFile({
        filePath,
        model: 'qwen-vl-max',
        mimeType: 'video/mp4',
      });

      expect(ossUrl).toMatch(
        new RegExp(
          `^oss://${POLICY.upload_dir}/[0-9a-f]{8}-video_sample\\.mp4$`,
        ),
      );

      const [uploadUrl, init] = fetchFn.mock.calls[1]!;
      expect(String(uploadUrl)).toBe(POLICY.upload_host);
      expect(init?.method).toBe('POST');
      const form = init?.body as FormData;
      expect(form).toBeInstanceOf(FormData);
      expect(form.get('OSSAccessKeyId')).toBe(POLICY.oss_access_key_id);
      expect(form.get('Signature')).toBe(POLICY.signature);
      expect(form.get('policy')).toBe(POLICY.policy);
      expect(form.get('x-oss-object-acl')).toBe(POLICY.x_oss_object_acl);
      expect(form.get('x-oss-forbid-overwrite')).toBe(
        POLICY.x_oss_forbid_overwrite,
      );
      expect(form.get('success_action_status')).toBe('200');
      expect(String(form.get('key'))).toBe(ossUrl.slice('oss://'.length));
      // openAsBlob is lazy: read while the backing file still exists.
      const file = form.get('file') as File;
      expect(file.type).toBe('video/mp4');
      expect(await file.text()).toBe('bytes');
    });
  });

  it('fails closed on upload HTTP errors', async () => {
    const fetchFn = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(policyResponse())
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    await expect(uploadTemp(uploader, 'x')).rejects.toThrow(/HTTP 403/);
  });

  it('fails when the source file cannot be opened', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(policyResponse());
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    await expect(
      uploader.uploadFile({
        filePath: '/nonexistent/path/video.mp4',
        model: 'm',
        mimeType: 'video/mp4',
      }),
    ).rejects.toThrow(/Failed to open file for upload/);
  });
});

describe('credential cache', () => {
  beforeEach(() => resetCredentialCacheForTests());

  it('reuses one getPolicy across multiple uploads within the TTL', async () => {
    const fetchFn = vi.fn<FetchFn>().mockImplementation(async (url) => {
      if (String(url).includes('getPolicy')) return policyResponse();
      return new Response('', { status: 200 });
    });
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    await uploadTemp(uploader, 'a');
    await uploadTemp(uploader, 'b');
    const policyCalls = fetchFn.mock.calls.filter((c) =>
      String(c[0]).includes('getPolicy'),
    );
    expect(policyCalls).toHaveLength(1);
  });

  it('separates credentials per model and per origin', async () => {
    const fetchFn = alwaysPolicy();
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    await uploader.getPolicy('model-a');
    await uploader.getPolicy('model-b');
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Same key + model but a different baseUrl origin must refetch: a
    // policy is bound to the endpoint that issued it.
    const intlUploader = new DashScopeUploader({
      apiKey: 'k',
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      fetchFn,
    });
    await intlUploader.getPolicy('model-a');
    expect(fetchFn).toHaveBeenCalledTimes(3);
    const origins = fetchFn.mock.calls.map((c) => new URL(String(c[0])).origin);
    expect(origins).toEqual([
      'https://dashscope.aliyuncs.com',
      'https://dashscope.aliyuncs.com',
      'https://dashscope-intl.aliyuncs.com',
    ]);
  });

  it('separates credentials per API key on the same origin and model', async () => {
    const fetchFn = alwaysPolicy();
    const uploaderA = new DashScopeUploader({ apiKey: 'sk-alpha', fetchFn });
    const uploaderB = new DashScopeUploader({ apiKey: 'sk-beta', fetchFn });
    await uploaderA.getPolicy('m');
    await uploaderB.getPolicy('m');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const authHeaders = fetchFn.mock.calls.map((c) =>
      new Headers(c[1]?.headers as HeadersInit).get('authorization'),
    );
    expect(authHeaders).toEqual(['Bearer sk-alpha', 'Bearer sk-beta']);
  });

  it('shares in-flight fetches between concurrent callers', async () => {
    const gate = deferredResponse();
    const fetchFn = vi.fn<FetchFn>().mockReturnValue(gate.promise);
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    const p1 = uploader.getPolicy('m');
    const p2 = uploader.getPolicy('m');
    gate.resolve(policyResponse());
    await Promise.all([p1, p2]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed credential fetch', async () => {
    const fetchFn = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(policyResponse());
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
    await expect(uploader.getPolicy('m')).rejects.toThrow(/HTTP 500/);
    await expectPolicyResolved(uploader.getPolicy('m'));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  describe('TTL expiry', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Two getPolicy calls `gapMs` apart; returns the fetch mock. */
    async function getPolicyTwice(gapMs: number) {
      const fetchFn = alwaysPolicy();
      const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
      await uploader.getPolicy('m');
      await vi.advanceTimersByTimeAsync(gapMs);
      await uploader.getPolicy('m');
      return fetchFn;
    }

    it('refetches once the TTL has elapsed', async () => {
      expect(await getPolicyTwice(241_000)).toHaveBeenCalledTimes(2);
    });

    it('reuses the credential just inside the TTL', async () => {
      expect(await getPolicyTwice(239_000)).toHaveBeenCalledTimes(1);
    });

    it('measures the TTL from fetch start, not from resolve', async () => {
      const gate = deferredResponse();
      const fetchFn = alwaysPolicy().mockReturnValueOnce(gate.promise);
      const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });
      const first = uploader.getPolicy('m');
      // The policy clock starts server-side when the request is issued, so
      // 30s spent in flight counts against the validity window.
      await vi.advanceTimersByTimeAsync(30_000);
      gate.resolve(policyResponse());
      await first;
      // 211s after resolve = 241s after fetch start: past the 240s TTL
      // from start, but still inside it if measured from resolve time.
      await vi.advanceTimersByTimeAsync(211_000);
      await uploader.getPolicy('m');
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
  });

  it('keeps one caller abort from poisoning the shared in-flight fetch', async () => {
    const gate = deferredResponse();
    const fetchFn = vi.fn<FetchFn>().mockReturnValue(gate.promise);
    const uploaderA = new DashScopeUploader({ apiKey: 'k', fetchFn });
    const uploaderB = new DashScopeUploader({ apiKey: 'k', fetchFn });
    const controllerA = new AbortController();

    const pA = uploaderA.getPolicy('m', controllerA.signal);
    const pB = uploaderB.getPolicy('m');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    controllerA.abort();
    const errA = await pA.catch((e: unknown) => e);
    expect((errA as Error).name).toBe('AbortError');

    gate.resolve(policyResponse());
    await expectPolicyResolved(pB);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('refetches successfully after an aborted first call', async () => {
    const controller = new AbortController();
    const fetchFn = alwaysPolicy().mockImplementationOnce(
      abortThenThrow(controller),
    );
    const uploader = new DashScopeUploader({ apiKey: 'k', fetchFn });

    const err = await uploader
      .getPolicy('m', controller.signal)
      .catch((e: unknown) => e);
    expect((err as Error).name).toBe('AbortError');

    // Let the shared fetch's rejection propagate through cache eviction
    // before retrying.
    await new Promise((r) => setTimeout(r, 0));
    await expectPolicyResolved(uploader.getPolicy('m'));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
