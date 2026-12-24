/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { open } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { VideoGenerationConfig } from '../models/video-generation-capability.js';
import {
  fetchSubscriptionInference,
  isVideoQuotaCode,
  isVideoRemoteId,
  VIDEO_CREATE_PATH,
} from '../qwen/subscription-request.js';
import { SubscriptionOAuthError } from '../qwen/subscription-oauth-client.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import {
  formatSubscriptionQuotaDisplay,
  subscriptionQuotaFromError,
} from '../utils/subscription-quota.js';
import { DashScopeUploader } from '../omni/upload.js';
import { downloadMediaUrl } from '../omni/download.js';
import type { VideoOutputRole } from './video-task-manager.js';

export const operations = [
  'text',
  'frames',
  'reference',
  'edit',
  'extend',
] as const;
export interface VideoGenParams {
  operation: (typeof operations)[number];
  prompt?: string;
  firstFrame?: string;
  lastFrame?: string;
  references?: string[];
  sourceVideo?: string;
  duration?: number | 'auto';
  aspect?: string;
  resolution?: string;
  sound?: boolean;
  extendDirection?: 'forward' | 'backward' | 'both';
  format?: 'mp4' | 'mov';
  dynamicRange?: 'sdr' | 'hdr';
  returnLastFrame?: boolean;
  watermark?: boolean;
}
export interface VideoMedia {
  filePath: string;
  mimeType: string;
  type:
    | 'first_frame'
    | 'last_frame'
    | 'reference_image'
    | 'reference_video'
    | 'reference_audio';
}
export type VideoStatus =
  | { state: 'running' | 'unavailable' }
  | { state: 'failed'; error?: string }
  | { state: 'ready'; video?: string; lastFrame?: string };
export type VideoRoute = VideoGenerationConfig &
  ({ apiKey: string } | { subscriptionIdentity: string; apiKey?: never });

export function authorizeVideoRoute(
  config: VideoGenerationConfig | undefined,
): VideoRoute | undefined {
  if (!config) return undefined;
  if (config.subscriptionIdentity !== undefined) return config;
  const apiKey = process.env[config.apiKeyEnv]?.trim();
  return apiKey ? { ...config, apiKey } : undefined;
}

const sizes: Record<string, Record<string, string>> = {
  '480P': {
    '16:9': '854x480',
    '9:16': '480x854',
  },
  '720P': {
    '16:9': '1280x720',
    '9:16': '720x1280',
  },
  '1080P': {
    '16:9': '1920x1080',
    '9:16': '1080x1920',
  },
  '4K': {
    '16:9': '3840x2160',
    '9:16': '2160x3840',
  },
};

export function videoOperations({
  videoProtocol,
  inputModalities,
}: VideoGenerationConfig): ReadonlyArray<VideoGenParams['operation']> {
  if (videoProtocol === 'openai-videos') return ['text'];
  if (videoProtocol !== 'dashscope-video')
    throw new Error('Unsupported video protocol.');
  if (!inputModalities) return operations;
  const image = inputModalities.includes('image');
  const video = inputModalities.includes('video');
  const supported = {
    text: true,
    frames: image,
    reference: image || video || inputModalities.includes('audio'),
    edit: video,
    extend: video,
  };
  return operations.filter((op) => supported[op]);
}

export function validateVideoParams(
  route: VideoGenerationConfig,
  p: VideoGenParams,
) {
  const allowed = videoOperations(route);
  if (!allowed.includes(p.operation))
    throw new Error('Available video operations: ' + allowed.join(', ') + '.');
  if (
    p.duration !== undefined &&
    p.duration !== 'auto' &&
    (!Number.isSafeInteger(p.duration) || p.duration < 1)
  )
    throw new Error('Use a positive whole number of seconds or auto.');
  if ((p.operation === 'text' || p.operation === 'edit') && !p.prompt?.trim())
    throw new Error('This operation requires a prompt.');
  if ((p.operation === 'frames') !== Boolean(p.firstFrame || p.lastFrame))
    throw new Error('Provide firstFrame or lastFrame only for frames.');
  if (
    (p.operation === 'edit' || p.operation === 'extend') !==
    Boolean(p.sourceVideo)
  )
    throw new Error('Provide sourceVideo only for edit or extend.');
  if ((p.operation === 'extend') !== Boolean(p.extendDirection))
    throw new Error('Specify extendDirection only for extend.');
  if (
    (p.operation === 'reference' && !p.references?.length) ||
    (p.references && !['reference', 'edit'].includes(p.operation))
  )
    throw new Error('Use references for reference or edit only.');
  if (route.videoProtocol === 'openai-videos') {
    if (
      p.sound !== undefined ||
      p.watermark !== undefined ||
      p.dynamicRange !== undefined ||
      p.returnLastFrame ||
      p.format === 'mov' ||
      p.duration === 'auto'
    )
      throw new Error(
        'This Videos route supports prompt, numeric duration and explicit video size only.',
      );
    if (
      Boolean(p.aspect) !== Boolean(p.resolution) ||
      (p.resolution &&
        (!Object.hasOwn(sizes, p.resolution) ||
          !Object.hasOwn(sizes[p.resolution]!, p.aspect!)))
    )
      throw new Error(
        'Specify a supported resolution and aspect together for Videos.',
      );
  }
}

export function dashScopeParameters(p: VideoGenParams) {
  return {
    reference_task_type: ['frames', 'text'].includes(p.operation)
      ? 'auto'
      : p.operation,
    duration: p.duration === 'auto' ? -1 : p.duration,
    ratio: p.aspect,
    resolution: p.resolution,
    audio: p.sound,
    watermark: p.watermark,
    output_format: p.format,
    dynamic_range: p.dynamicRange,
    return_last_frame: p.returnLastFrame,
  };
}

export function videoPrompt(p: VideoGenParams) {
  const directions = {
    forward: 'Append to the end of video 1.',
    backward: 'Prepend to the beginning of video 1.',
    both: 'Extend both ends of video 1.',
  };
  return [p.extendDirection && directions[p.extendDirection], p.prompt]
    .filter(Boolean)
    .join(' ');
}

export class VideoUploadError extends Error {
  constructor() {
    super('Media upload failed. No video generation request was sent.');
  }
}

export class VideoResponseError extends Error {}

export class VideoQuotaError extends Error {
  constructor(subscriptionError?: SubscriptionOAuthError) {
    super(
      formatSubscriptionQuotaDisplay(
        subscriptionQuotaFromError(subscriptionError),
      ) ??
        'Video service quota or balance exhausted. Check your credits and billing.',
    );
  }
}

export class VideoHttpError extends Error {
  constructor(
    readonly status: number,
    code?: unknown,
  ) {
    super(
      status === 400 || status === 422
        ? `Video service rejected the request (HTTP ${status}). Check the configured model, input media and generation parameters.`
        : status === 401
          ? 'Video service returned HTTP 401. Check the API key.'
          : status === 403
            ? 'Video service returned HTTP 403. Check workspace and model permissions.'
            : status === 404
              ? 'Video service returned HTTP 404. Check the Base URL and video protocol.'
              : `Video service returned HTTP ${status}.`,
    );
    // Provider messages can echo credentials, prompts or signed URLs.
    if (
      typeof code === 'string' &&
      [
        'InvalidParameter',
        'InvalidApiKey',
        'ModelNotFound',
        'AccessDenied',
        'DataInspectionFailed',
        'invalid_request_error',
        'model_not_found',
        'invalid_api_key',
      ].includes(code)
    ) {
      this.message += ` (${code})`;
    }
  }
}

async function request(
  route: VideoRoute,
  endpoint: string | { taskId: string },
  signal: AbortSignal,
  options: RequestInit = {},
  timeout = 60_000,
) {
  const timed = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  if (route.subscriptionIdentity !== undefined) {
    if (typeof endpoint === 'string' && endpoint !== VIDEO_CREATE_PATH)
      throw new Error('Invalid subscription endpoint.');
    const video = typeof endpoint === 'string' ? 'create' : endpoint;
    try {
      return await fetchSubscriptionInference(
        { identity: route.subscriptionIdentity, video },
        { ...options, signal: timed },
      );
    } catch (err) {
      if (err instanceof SubscriptionOAuthError) {
        if (!err.stage && (err.status === 402 || isVideoQuotaCode(err.code)))
          throw new VideoQuotaError(err);
        throw new VideoHttpError(err.stage || !err.status ? 401 : err.status);
      }
      throw err;
    }
  }
  const path =
    typeof endpoint === 'string'
      ? endpoint
      : (route.videoProtocol === 'openai-videos' ? 'videos/' : 'tasks/') +
        encodeURIComponent(endpoint.taskId);
  const response = await fetch(route.baseUrl + '/' + path, {
    ...options,
    headers: { ...options.headers, Authorization: 'Bearer ' + route.apiKey },
    redirect: 'error',
    signal: timed,
  });
  if (!response.ok) {
    if (response.status >= 400 && response.status < 500) {
      const body = (await response
        .json()
        .catch(() => null)) as VideoResponse | null;
      if (response.status === 402 || quotaExceeded(body))
        throw new VideoQuotaError();
      throw new VideoHttpError(
        response.status,
        body?.code ?? body?.error?.code,
      );
    }
    await response.body?.cancel().catch(() => {});
    throw new VideoHttpError(response.status);
  }
  return response;
}

interface VideoResponse {
  code?: unknown;
  error?: { code?: unknown };
  id?: string;
  status?: string;
  output?: {
    code?: unknown;
    task_id?: string;
    task_status?: string;
    video_url?: string;
    last_frame_url?: string;
  };
}

function quotaExceeded(data: VideoResponse | null) {
  return (
    isVideoQuotaCode(data?.code) ||
    isVideoQuotaCode(data?.error?.code) ||
    isVideoQuotaCode(data?.output?.code)
  );
}

export async function submitVideo(
  route: VideoRoute,
  p: VideoGenParams,
  media: VideoMedia[],
  signal: AbortSignal,
): Promise<string> {
  validateVideoParams(route, p);
  let data: VideoResponse | null;
  if (route.videoProtocol === 'openai-videos') {
    const form = new FormData();
    form.set('model', route.model);
    form.set('prompt', p.prompt!);
    if (p.duration !== undefined) form.set('seconds', String(p.duration));
    if (p.resolution && p.aspect)
      form.set('size', sizes[p.resolution]![p.aspect]!);
    const response = await request(route, 'videos', signal, {
      method: 'POST',
      body: form,
    });
    data = (await response.json()) as VideoResponse | null;
  } else {
    const uploader = new DashScopeUploader({
      ...(route.subscriptionIdentity === undefined
        ? { apiKey: route.apiKey }
        : {
            policyCacheKey: route.subscriptionIdentity,
            fetchPolicy: (model, signal) =>
              fetchSubscriptionInference(
                {
                  identity: route.subscriptionIdentity,
                  video: { uploadModel: model },
                },
                { method: 'GET', signal },
              ),
          }),
      apiBaseUrl: route.baseUrl,
      fetchFn: (url, init) => {
        const target = new URL(url instanceof Request ? url.url : String(url));
        if (target.protocol !== 'https:' || target.username || target.password)
          throw new Error('Unsafe video upload endpoint.');
        if (
          route.subscriptionIdentity !== undefined &&
          new QwenSubscriptionSession().getIdentity() !==
            route.subscriptionIdentity
        )
          throw new Error('Subscription account changed.');
        return fetch(url, { ...init, redirect: 'error' });
      },
    });
    const inputs = [];
    for (const { filePath, mimeType, type } of media) {
      signal.throwIfAborted();
      const url = await uploader
        .uploadFile({
          filePath,
          mimeType,
          model: route.model,
          signal,
        })
        .catch(() => {
          throw new VideoUploadError();
        });
      inputs.push({ type, url });
    }
    const response = await request(route, VIDEO_CREATE_PATH, signal, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable',
        ...(inputs.length
          ? { 'X-DashScope-OssResourceResolve': 'enable' }
          : {}),
      },
      body: JSON.stringify({
        model: route.model,
        input: {
          prompt: videoPrompt(p) || undefined,
          media: inputs.length ? inputs : undefined,
        },
        parameters: dashScopeParameters(p),
      }),
    });
    data = (await response.json()) as VideoResponse | null;
  }
  const id =
    route.videoProtocol === 'openai-videos' ? data?.id : data?.output?.task_id;
  if (!id && quotaExceeded(data)) throw new VideoQuotaError();
  if (!isVideoRemoteId(id))
    throw new VideoResponseError(
      'Invalid remote task ID. Check the video protocol and Base URL.',
    );
  return id;
}

export async function getVideoTask(
  route: VideoRoute,
  id: string,
  signal: AbortSignal,
): Promise<VideoStatus> {
  const compatible = route.videoProtocol === 'openai-videos';
  const response = await request(route, { taskId: id }, signal);
  const invalid = () =>
    new VideoResponseError(
      'Invalid video status response. Check the Base URL and video protocol, then reopen this session to resume.',
    );
  const data = (await response.json().catch((err: unknown) => {
    if (err instanceof SyntaxError) throw invalid();
    throw err;
  })) as VideoResponse | null;
  if (!data) throw invalid();
  const state = compatible ? data.status : data.output?.task_status;
  if (compatible ? state === 'completed' : state === 'SUCCEEDED')
    return {
      state: 'ready',
      video: data.output?.video_url,
      lastFrame: data.output?.last_frame_url,
    };
  if (state === 'UNKNOWN') return { state: 'unavailable' };
  if (
    [
      'queued',
      'in_progress',
      'pending',
      'running',
      'PENDING',
      'RUNNING',
    ].includes(state ?? '')
  )
    return { state: 'running' };
  if (
    [
      'failed',
      'canceled',
      'cancelled',
      'FAILED',
      'CANCELED',
      'CANCELLED',
    ].includes(state ?? '')
  )
    return quotaExceeded(data)
      ? { state: 'failed', error: new VideoQuotaError().message }
      : { state: 'failed' };
  if (quotaExceeded(data)) throw new VideoQuotaError();
  throw invalid();
}

export async function downloadVideoOutput(
  route: VideoRoute,
  id: string,
  status: Extract<VideoStatus, { state: 'ready' }>,
  role: VideoOutputRole,
  dir: string,
  signal: AbortSignal,
) {
  const maxBytes = role === 'video' ? 1024 * 1024 * 1024 : 32 * 1024 * 1024;
  const timeout = 15 * 60_000;
  if (route.videoProtocol === 'dashscope-video') {
    const url = status[role];
    if (typeof url !== 'string' || !url.startsWith('https://'))
      throw new Error('Missing video output URL.');
    return (
      await downloadMediaUrl({
        url,
        downloadsDir: dir,
        maxBytes,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
    ).partPath;
  }
  if (role !== 'video') throw new Error('Unexpected output.');
  const response = await request(
    route,
    'videos/' + encodeURIComponent(id) + '/content',
    signal,
    {},
    timeout,
  );
  if (!response.body) throw new Error('Empty video response.');
  const file = path.join(dir, randomUUID() + '.part');
  const handle = await open(file, 'wx', 0o600);
  try {
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error('Video exceeds download limit.');
      await handle.writeFile(chunk);
    }
    return file;
  } finally {
    await handle.close();
  }
}
