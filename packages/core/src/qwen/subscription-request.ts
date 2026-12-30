/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { QWEN_SUBSCRIPTION_BASE_URL } from './oauth-config.js';
import { QwenSubscriptionSession } from './subscription-session.js';
import {
  logSubscriptionGatewayResponse,
  subscriptionErrorMessage,
  subscriptionHttpError,
} from './subscription-errors.js';
import { SubscriptionOAuthError } from './subscription-oauth-client.js';

export const SUBSCRIPTION_IMAGE_URL = new URL(
  '/api/v1/services/aigc/multimodal-generation/generation',
  QWEN_SUBSCRIPTION_BASE_URL,
).href;

export const SUBSCRIPTION_VIDEO_BASE_URL = new URL(
  '/api/v1',
  QWEN_SUBSCRIPTION_BASE_URL,
).href;
export const VIDEO_CREATE_PATH =
  'services/aigc/video-generation/video-synthesis';

type VideoRequest = {
  identity: string;
  video: 'create' | { taskId: string } | { uploadModel: string };
};

export function isVideoRemoteId(id: unknown): id is string {
  return (
    typeof id === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,255}$/.test(id)
  );
}

export function isVideoQuotaCode(code: unknown) {
  return (
    code === 'insufficient_quota' ||
    code === 'Arrearage' ||
    code === 'InsufficientBalance' ||
    code === 'QuotaExceeded'
  );
}

function videoErrorBody(status: number, value: unknown) {
  if (status < 400 || status === 401 || status >= 500) return value;
  const body = value as {
    code?: unknown;
    quota?: unknown;
    error?: { code?: unknown };
  } | null;
  if (!body || body.error?.code || !isVideoQuotaCode(body.code)) return value;
  return { error: { code: body.code, quota: body.quota } };
}

function videoUrl({ video }: VideoRequest) {
  if (video === 'create')
    return SUBSCRIPTION_VIDEO_BASE_URL + '/' + VIDEO_CREATE_PATH;
  if ('uploadModel' in video) {
    const query = new URLSearchParams({
      action: 'getPolicy',
      model: video.uploadModel,
    });
    return SUBSCRIPTION_VIDEO_BASE_URL + '/uploads?' + query;
  }
  if (!isVideoRemoteId(video.taskId))
    throw new Error('Invalid remote task ID.');
  return (
    SUBSCRIPTION_VIDEO_BASE_URL + '/tasks/' + encodeURIComponent(video.taskId)
  );
}

export async function fetchSubscriptionInference(
  kind: 'chat' | 'image' | 'voice' | VideoRequest,
  init: RequestInit,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const session = new QwenSubscriptionSession();
  const identity =
    typeof kind === 'object' ? kind.identity : session.getIdentity();
  const url =
    typeof kind === 'object'
      ? videoUrl(kind)
      : kind === 'image'
        ? SUBSCRIPTION_IMAGE_URL
        : `${QWEN_SUBSCRIPTION_BASE_URL}/chat/completions`;
  const signal = init.signal ?? undefined;
  const getToken = async (rejected?: string) => {
    try {
      if (!identity || session.getIdentity() !== identity) {
        throw new SubscriptionOAuthError('session_changed');
      }
      const token = await session.getAccessToken(signal, rejected);
      if (session.getIdentity() !== identity) {
        throw new SubscriptionOAuthError('session_changed');
      }
      return token;
    } catch (error) {
      if (error instanceof SubscriptionOAuthError) {
        error.message = subscriptionErrorMessage(error);
      }
      throw error;
    }
  };
  const send = async (token: string) => {
    signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    const response = await fetchFn(url, {
      ...init,
      headers,
      redirect: 'error',
    });
    logSubscriptionGatewayResponse(response);
    return response;
  };
  const token = await getToken();
  let response = await send(token);
  if (
    response.status === 401 &&
    !(typeof kind === 'object' && kind.video === 'create')
  ) {
    await response.body?.cancel();
    response = await send(await getToken(token));
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    if (
      kind === 'voice' &&
      response.status === 400 &&
      body !== null &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === 0
    ) {
      const error = new SubscriptionOAuthError(
        'no_voice_detected',
        400,
        'No voice detected. Please start speaking',
      );
      error.message = subscriptionErrorMessage(error);
      throw error;
    }
    const error = subscriptionHttpError(
      response.status,
      typeof kind === 'object' ? videoErrorBody(response.status, body) : body,
      response.headers.get('retry-after'),
    );
    error.message = subscriptionErrorMessage(error);
    throw error;
  }
  return response;
}
