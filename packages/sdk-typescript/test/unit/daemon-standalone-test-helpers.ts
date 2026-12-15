/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';

export const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
export const UPPER_SESSION_ID = SESSION_ID.toUpperCase();

export interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function capabilityResponse(
  enabled = true,
  optionsEnabled = enabled,
): Response {
  return jsonResponse(200, {
    v: 1,
    mode: 'serve',
    features: [
      ...(enabled ? ['standalone_sessions_v1'] : []),
      ...(optionsEnabled ? ['standalone_session_options_v1'] : []),
    ],
  });
}

export function standaloneOptions() {
  return {
    v: 1,
    initialized: true,
    current: { authType: 'openai', modelId: 'qwen-test' },
    approvalMode: 'default',
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'qwen-test',
            baseModelId: 'qwen-test',
            name: 'Qwen Test',
            contextLimit: 131072,
            modalities: { image: true },
            isCurrent: true,
            isRuntime: false,
            configOptions: [],
          },
        ],
      },
    ],
  };
}

export function standaloneSummary(sessionId = SESSION_ID) {
  return {
    sessionId,
    workspaceCwd: '/conversations',
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    displayName: 'Standalone',
  };
}

export function standaloneSession(sessionId = SESSION_ID) {
  return {
    ...standaloneSummary(sessionId),
    attached: false,
    clientId: 'client-1',
    projectlessOutputDirectory: '/conversations/conversation-hash',
    workingDirectory: { state: 'ready' },
  };
}

export function restoredStandaloneSession(sessionId = SESSION_ID) {
  return {
    ...standaloneSession(sessionId),
    attached: true,
    state: {},
    lastEventId: 4,
  };
}

export function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const request = {
        url,
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : null,
        ...(init?.signal ? { signal: init.signal } : {}),
      };
      calls.push(request);
      return reply(request);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}
