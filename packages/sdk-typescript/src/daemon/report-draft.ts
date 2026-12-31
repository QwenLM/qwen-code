/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type Options = { signal?: AbortSignal; clientId?: string };

// web-templates depends on the SDK. Consumers supply its ReportDocumentV1 type.
export function makeSessionReport(
  send: <T>(
    path: string,
    label: string,
    options: Options & { method: string; body?: unknown; mode: 'rest' },
  ) => Promise<T>,
) {
  function request<T>(
    id: string,
    method: string,
    body: unknown,
    opts?: Options,
  ) {
    const suffix = method === 'POST' ? '/report/preview' : '/report';
    return send<T>(
      `/session/${encodeURIComponent(id)}${suffix}`,
      `${method} /session/:id${suffix}`,
      { ...opts, method, body, mode: 'rest' },
    );
  }
  return {
    get<T = unknown>(id: string, opts?: Options) {
      return request<{ revision: number; document: T | null }>(
        id,
        'GET',
        undefined,
        opts,
      );
    },
    put<T>(
      id: string,
      body: { expectedRevision: number; document: T },
      opts?: Options,
    ) {
      return request<{ revision: number; document: T }>(id, 'PUT', body, opts);
    },
    delete(id: string, expectedRevision: number, opts?: Options) {
      return request<{ revision: number; document: null }>(
        id,
        'DELETE',
        { expectedRevision },
        opts,
      );
    },
    discard(id: string, opts?: Options) {
      return request<{ revision: number; document: null }>(
        id,
        'DELETE',
        { discard: true },
        opts,
      );
    },
    preview(id: string, expectedRevision: number, opts?: Options) {
      return request<{ revision: number; html: string }>(
        id,
        'POST',
        { expectedRevision },
        opts,
      );
    },
  };
}
