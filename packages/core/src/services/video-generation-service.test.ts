/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { SUBSCRIPTION_VIDEO_BASE_URL } from '../qwen/subscription-request.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashScopeUploader } from '../omni/upload.js';
import {
  VideoHttpError,
  VideoQuotaError,
  VideoResponseError,
  getVideoTask,
  submitVideo,
  validateVideoParams,
  type VideoMedia,
  type VideoRoute,
  type VideoGenParams,
} from './video-generation-service.js';

const dash: VideoRoute = {
  baseUrl: 'https://api.example.org/prefix/api/v1',
  apiKeyEnv: 'VIDEO_KEY',
  apiKey: 'test-only',
  model: 'team/preview-v3',
  videoProtocol: 'dashscope-video',
};
const compatible: VideoRoute = {
  ...dash,
  videoProtocol: 'openai-videos',
  model: 'custom',
  baseUrl: 'https://api.example.org/proxy/v1',
};
const signal = new AbortController().signal;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('video service', () => {
  it.each([
    [402, {}],
    [403, { code: 'Arrearage' }],
    [429, { error: { code: 'insufficient_quota' } }],
    [200, { code: 'InsufficientBalance' }],
  ] as const)(
    'recognizes quota denial on create and poll (HTTP %i)',
    async (status, body) => {
      const send = vi.fn(async () =>
        Response.json({ ...body, message: 'secret' }, { status }),
      );
      vi.stubGlobal('fetch', send);
      await expect(
        submitVideo(dash, { operation: 'text', prompt: 'hi' }, [], signal),
      ).rejects.toThrow(VideoQuotaError);
      const poll = getVideoTask(dash, 'task', signal);
      await expect(poll).rejects.toThrow('quota');
      await expect(poll).rejects.not.toThrow('secret');
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
  function subscriptionRoute(): VideoRoute {
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'user',
    );
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getAccessToken',
    ).mockResolvedValue('token');
    return {
      subscriptionIdentity: 'user',
      model: 'video',
      videoProtocol: 'dashscope-video',
      baseUrl: SUBSCRIPTION_VIDEO_BASE_URL,
    };
  }

  it.each([
    [429, 'insufficient_quota', VideoQuotaError],
    [403, 'Arrearage', VideoQuotaError],
    [429, 'rate_limit_exceeded', VideoHttpError],
    [403, 'AccessDenied', VideoHttpError],
  ] as const)(
    'classifies subscription video HTTP %i with top-level %s on create and poll',
    async (status, code, expected) => {
      const route = subscriptionRoute();
      const send = vi.fn(async () =>
        Response.json({ code, message: 'secret' }, { status }),
      );
      vi.stubGlobal('fetch', send);
      await expect(
        submitVideo(route, { operation: 'text', prompt: 'hi' }, [], signal),
      ).rejects.toThrow(expected);
      const poll = getVideoTask(route, 'task', signal);
      await expect(poll).rejects.toThrow(expected);
      await expect(poll).rejects.not.toThrow('secret');
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['nested', 'top-level'])(
    'keeps the %s subscription reset estimate without exposing raw gateway text',
    async (shape) => {
      const detail = {
        code: 'insufficient_quota',
        message: 'secret',
        quota: {
          member_type: 'plus',
          reset_at: Math.floor(Date.now() / 1000) + 3600,
        },
      };
      const body = shape === 'nested' ? { error: detail } : detail;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body, { status: 402 })),
      );
      const poll = getVideoTask(subscriptionRoute(), 'task', signal);
      await expect(poll).rejects.toThrow(
        'weekly credits. Your credits are expected to reset in 1 hour',
      );
      await expect(poll).rejects.not.toThrow('secret');
    },
  );
  it.each([
    [dash, { output: { task_status: 'FAILED', code: 'Arrearage' } }],
    [compatible, { status: 'failed', error: { code: 'insufficient_quota' } }],
  ] as const)(
    'preserves quota when a provider terminates the job',
    async (route, body) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body)),
      );
      await expect(getVideoTask(route, 'job', signal)).resolves.toMatchObject({
        state: 'failed',
        error: expect.stringContaining('quota'),
      });
    },
  );
  it.each([
    '<html>secret</html>',
    '',
    'null',
    '{}',
    '{"output":{"task_status":"unexpected"}}',
  ])('rejects a malformed poll response %s', async (body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    );
    await expect(getVideoTask(dash, 'job', signal)).rejects.toThrow(
      VideoResponseError,
    );
  });
  it('uses subscription OAuth only on the fixed policy, creation and polling endpoints', async () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'login-a',
    );
    vi.spyOn(
      QwenSubscriptionSession.prototype,
      'getAccessToken',
    ).mockResolvedValue('fake-access');
    const subscription: VideoRoute = {
      model: 'sub-alias',
      baseUrl: 'https://untrusted.invalid/override',
      subscriptionIdentity: 'login-a',
      videoProtocol: 'dashscope-video',
    };
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: {
            policy: 'test',
            signature: 'test',
            upload_dir: 'tmp',
            upload_host: 'https://storage.example',
            oss_access_key_id: 'test',
            x_oss_object_acl: 'private',
            x_oss_forbid_overwrite: 'true',
          },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ output: { task_id: 'remote' } }))
      .mockResolvedValueOnce(
        Response.json({
          output: {
            task_status: 'SUCCEEDED',
            video_url: 'https://storage.example/output',
          },
        }),
      );
    vi.stubGlobal('fetch', mock);
    const dir = await mkdtemp(path.join(tmpdir(), 'video-policy-'));
    try {
      const filePath = path.join(dir, 'a.png');
      await writeFile(filePath, Buffer.from('89504e470d0a1a0a', 'hex'));
      const id = await submitVideo(
        subscription,
        { operation: 'frames', firstFrame: filePath },
        [{ type: 'first_frame', filePath, mimeType: 'image/png' }],
        signal,
      );
      expect(await getVideoTask(subscription, id, signal)).toMatchObject({
        state: 'ready',
      });
      expect(mock.mock.calls.map(([url]) => String(url))).toEqual([
        SUBSCRIPTION_VIDEO_BASE_URL +
          '/uploads?action=getPolicy&model=sub-alias',
        'https://storage.example',
        SUBSCRIPTION_VIDEO_BASE_URL +
          '/services/aigc/video-generation/video-synthesis',
        SUBSCRIPTION_VIDEO_BASE_URL + '/tasks/remote',
      ]);
      for (const [i, [, options]] of mock.mock.calls.entries()) {
        expect(options?.redirect).toBe('error');
        expect(new Headers(options?.headers).get('Authorization')).toBe(
          i === 1 ? null : 'Bearer fake-access',
        );
      }
      expect(mock.mock.calls[1]?.[1]?.body).toBeInstanceOf(FormData);
      expect(JSON.parse(String(mock.mock.calls[2]?.[1]?.body))).toMatchObject({
        model: 'sub-alias',
        input: {
          media: [{ type: 'first_frame', url: expect.stringMatching(/^oss:/) }],
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.each<[VideoGenParams, string]>([
    [
      {
        operation: 'text',
        prompt: 'test',
        duration: 5,
        sound: false,
        watermark: false,
        format: 'mov',
      },
      'auto',
    ],
    [{ operation: 'frames', firstFrame: 'a' }, 'auto'],
    [{ operation: 'frames', lastFrame: 'b' }, 'auto'],
    [
      {
        operation: 'frames',
        firstFrame: 'a',
        lastFrame: 'b',
        returnLastFrame: true,
      },
      'auto',
    ],
    [{ operation: 'reference', references: ['a', 'b'] }, 'reference'],
    [{ operation: 'edit', sourceVideo: 'c', prompt: 'change sky' }, 'edit'],
    [
      { operation: 'extend', sourceVideo: 'c', extendDirection: 'forward' },
      'extend',
    ],
    [
      { operation: 'extend', sourceVideo: 'c', extendDirection: 'backward' },
      'extend',
    ],
    [
      { operation: 'extend', sourceVideo: 'c', extendDirection: 'both' },
      'extend',
    ],
  ])('maps %j to DashScope', async (params, expected) => {
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ output: { task_id: 'job-1' } }));
    vi.stubGlobal('fetch', mock);
    const upload = vi
      .spyOn(DashScopeUploader.prototype, 'uploadFile')
      .mockResolvedValue('oss://example');
    const media: VideoMedia[] =
      params.operation === 'reference'
        ? [
            {
              type: 'reference_image' as const,
              filePath: 'a',
              mimeType: 'image/png',
            },
            {
              type: 'reference_audio' as const,
              filePath: 'b',
              mimeType: 'audio/wav',
            },
          ]
        : [];
    if (params.firstFrame)
      media.push({
        type: 'first_frame',
        filePath: params.firstFrame,
        mimeType: 'image/png',
      });
    if (params.lastFrame)
      media.push({
        type: 'last_frame',
        filePath: params.lastFrame,
        mimeType: 'image/jpeg',
      });
    if (params.sourceVideo)
      media.push({
        type: 'reference_video',
        filePath: params.sourceVideo,
        mimeType: 'video/mp4',
      });
    expect(await submitVideo(dash, params, media, signal)).toBe('job-1');
    const [url, opt] = mock.mock.calls[0]!;
    expect(url).toBe(
      dash.baseUrl + '/services/aigc/video-generation/video-synthesis',
    );
    expect(opt?.headers).toMatchObject({
      'X-DashScope-Async': 'enable',
      Authorization: 'Bearer test-only',
    });
    expect(opt?.redirect).toBe('error');
    const body = JSON.parse(String(opt?.body));
    expect(body.model).toBe(dash.model);
    expect(body.parameters).toEqual({
      reference_task_type: expected,
      ...(params.operation === 'text'
        ? { duration: 5, output_format: 'mov', audio: false, watermark: false }
        : {}),
      ...(params.returnLastFrame ? { return_last_frame: true } : {}),
    });
    if (params.extendDirection)
      expect(body.input.prompt).toContain(
        { forward: 'Append', backward: 'Prepend', both: 'both ends' }[
          params.extendDirection
        ],
      );
    if (media.length) {
      expect(upload).toHaveBeenCalledTimes(media.length);
      expect(upload.mock.calls.map(([input]) => input.model)).toEqual(
        media.map(() => dash.model),
      );
      expect(opt?.headers).toMatchObject({
        'X-DashScope-OssResourceResolve': 'enable',
      });
      expect(body.input.media).toEqual(
        media.map(({ type }) => ({ type, url: 'oss://example' })),
      );
    }
  });
  it.each<VideoGenParams>([
    { operation: 'text', prompt: '   ' },
    { operation: 'text', prompt: 'hi', duration: 0 },
    { operation: 'text', prompt: 'hi', duration: 1.2 },
    { operation: 'frames' },
    { operation: 'frames', firstFrame: 'a', references: ['b'] },
    { operation: 'reference', references: [] },
    { operation: 'edit', prompt: 'edit' },
    { operation: 'edit', sourceVideo: 's' },
    { operation: 'extend', extendDirection: 'both' },
    { operation: 'extend', sourceVideo: 's' },
  ])('rejects invalid combinations %j before network I/O', async (params) => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    await expect(submitVideo(dash, params, [], signal)).rejects.toThrow();
    expect(mock).not.toHaveBeenCalled();
  });
  it('scopes upload policies to the API prefix and stops before submission on upload failure', async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: {
            policy: 'test',
            signature: 'test',
            upload_dir: 'tmp',
            upload_host: 'https://storage.example',
            oss_access_key_id: 'test',
            x_oss_object_acl: 'private',
            x_oss_forbid_overwrite: 'true',
          },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', mock);
    await new DashScopeUploader({
      apiKey: dash.apiKey,
      baseUrl: dash.baseUrl,
    }).getPolicy(dash.model, signal);
    await expect(
      submitVideo(
        dash,
        { operation: 'frames', firstFrame: 'a' },
        [{ type: 'first_frame', mimeType: 'image/png', filePath: 'a' }],
        signal,
      ),
    ).rejects.toThrow('No video generation request was sent');
    expect(mock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.example.org/api/v1/uploads?action=getPolicy&model=team%2Fpreview-v3',
      dash.baseUrl + '/uploads?action=getPolicy&model=team%2Fpreview-v3',
    ]);
    expect(mock.mock.calls[1]?.[1]?.redirect).toBe('error');
  });
  it.each(['studio-alias', 'vendor/custom-2026.12'])(
    'forwards explicit options for %s without assuming model limits',
    async (model) => {
      const mock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ output: { task_id: 'remote' } }));
      vi.stubGlobal('fetch', mock);
      await submitVideo(
        { ...dash, model },
        {
          operation: 'text',
          prompt: 'hi',
          duration: 60,
          resolution: '4K',
          format: 'mov',
          dynamicRange: 'hdr',
          aspect: '16:9',
          sound: false,
          watermark: false,
          returnLastFrame: true,
        },
        [],
        signal,
      );
      expect(JSON.parse(String(mock.mock.calls[0]?.[1]?.body))).toEqual({
        model,
        input: { prompt: 'hi' },
        parameters: {
          reference_task_type: 'auto',
          duration: 60,
          resolution: '4K',
          output_format: 'mov',
          dynamic_range: 'hdr',
          ratio: '16:9',
          audio: false,
          watermark: false,
          return_last_frame: true,
        },
      });
    },
  );
  it('distinguishes explicit automatic and disabled options from provider defaults', async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        Response.json({ output: { task_id: 'remote' } }),
      );
    vi.stubGlobal('fetch', mock);
    const text = { operation: 'text', prompt: 'clouds' } as const;
    await submitVideo(dash, text, [], signal);
    await submitVideo(
      dash,
      {
        ...text,
        duration: 'auto',
        aspect: 'adaptive',
        sound: false,
        watermark: false,
        returnLastFrame: false,
      },
      [],
      signal,
    );
    expect(
      mock.mock.calls.map(
        ([, init]) => JSON.parse(String(init?.body)).parameters,
      ),
    ).toEqual([
      { reference_task_type: 'auto' },
      {
        reference_task_type: 'auto',
        duration: -1,
        ratio: 'adaptive',
        audio: false,
        watermark: false,
        return_last_frame: false,
      },
    ]);
  });
  it('uses the selected protocol for the same model ID and never silently drops inputs', async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: 'remote' }));
    vi.stubGlobal('fetch', mock);
    const route = { ...compatible, model: dash.model };
    await expect(
      submitVideo(route, { operation: 'frames', firstFrame: 'a' }, [], signal),
    ).rejects.toThrow(/text/);
    await expect(
      submitVideo(
        route,
        { operation: 'text', prompt: 'hi', sound: false },
        [],
        signal,
      ),
    ).rejects.toThrow();
    await submitVideo(
      route,
      { operation: 'text', prompt: 'hi', resolution: '4K', aspect: '9:16' },
      [],
      signal,
    );
    expect(mock).toHaveBeenCalledTimes(1);
    expect(
      Object.fromEntries(mock.mock.calls[0]![1]!.body as FormData),
    ).toEqual({ model: dash.model, prompt: 'hi', size: '2160x3840' });
  });
  it.each(['../uploads', 'a'.repeat(257), 123])(
    'rejects an invalid remote ID (%s)',
    async (id) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(Response.json({ output: { task_id: id } })),
      );
      await expect(
        submitVideo(dash, { operation: 'text', prompt: 'hi' }, [], signal),
      ).rejects.toThrow('Invalid remote task ID');
    },
  );
  it('rejects an unknown protocol before any upload or creation', async () => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    await expect(
      submitVideo(
        { ...dash, videoProtocol: 'unknown' } as unknown as VideoRoute,
        { operation: 'text', prompt: 'x' },
        [],
        signal,
      ),
    ).rejects.toThrow(/protocol/i);
    expect(mock).not.toHaveBeenCalled();
  });
  it.each([
    [400, { code: 'InvalidParameter' }, 'InvalidParameter'],
    [401, { error: { code: 'invalid_api_key' } }, 'invalid_api_key'],
    [403, { code: 'secret' }, 'permissions'],
  ] as const)(
    'only returns safe rejection details for HTTP %i',
    async (status, body, reason) => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ ...body, message: 'secret' }, { status }),
          ),
      );
      const submission = submitVideo(
        dash,
        { operation: 'text', prompt: 'hi' },
        [],
        signal,
      );
      await expect(submission).rejects.toThrow(reason);
      await expect(submission).rejects.not.toThrow('secret');
    },
  );
  it('reports a rejected combination without leaking the raw provider response or retrying', async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ message: 'sensitive prompt or key' }, { status: 422 }),
      );
    vi.stubGlobal('fetch', mock);
    await expect(
      submitVideo(
        dash,
        { operation: 'text', prompt: 'hi', duration: 60 },
        [],
        signal,
      ),
    ).rejects.toMatchObject({
      status: 422,
      message:
        'Video service rejected the request (HTTP 422). Check the configured model, input media and generation parameters.',
    });
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('keeps DashScope URLs in memory and returns only approved outputs to the manager', async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        output: {
          task_status: 'SUCCEEDED',
          video_url: 'https://media/v',
          last_frame_url: 'https://media/i',
        },
      }),
    );
    vi.stubGlobal('fetch', mock);
    expect(await getVideoTask(dash, 'abc', signal)).toEqual({
      state: 'ready',
      video: 'https://media/v',
      lastFrame: 'https://media/i',
    });
    expect(mock.mock.calls[0]?.[0]).toBe(dash.baseUrl + '/tasks/abc');
  });
  it('sends multipart to the configured Videos root and rejects unverified options', async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'v1' }))
      .mockResolvedValueOnce(Response.json({ status: 'completed' }));
    vi.stubGlobal('fetch', mock);
    const params: VideoGenParams = {
      operation: 'text',
      prompt: 'story',
      duration: 4,
      resolution: '720P',
      aspect: '16:9',
    };
    await submitVideo(compatible, params, [], signal);
    expect(mock.mock.calls[0]?.[0]).toBe(compatible.baseUrl + '/videos');
    expect(
      Object.fromEntries(mock.mock.calls[0]?.[1]?.body as FormData),
    ).toEqual({
      model: 'custom',
      prompt: 'story',
      seconds: '4',
      size: '1280x720',
    });
    expect(await getVideoTask(compatible, 'v1', signal)).toMatchObject({
      state: 'ready',
    });
    expect(mock.mock.calls[1]?.[0]).toBe(compatible.baseUrl + '/videos/v1');
    expect(() =>
      validateVideoParams(compatible, {
        ...params,
        returnLastFrame: true,
      }),
    ).toThrow();
    expect(() =>
      validateVideoParams(compatible, {
        operation: 'frames',
        firstFrame: 'a',
      }),
    ).toThrow();
  });
});
