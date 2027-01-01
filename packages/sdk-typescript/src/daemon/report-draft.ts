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
    options: Options & {
      method: string;
      body?: unknown;
      mode: 'rest';
      timeoutMs?: number;
    },
  ) => Promise<T>,
  hasExplicitFetchTimeout: () => boolean,
) {
  function request<T>(
    id: string,
    method: string,
    body: unknown,
    opts?: Options,
    action?: 'preview' | 'prepare' | 'publish',
  ) {
    const suffix = action ? `/report/${action}` : '/report';
    return send<T>(
      `/session/${encodeURIComponent(id)}${suffix}`,
      `${method} /session/:id${suffix}`,
      {
        ...opts,
        method,
        body,
        mode: 'rest',
        // Allow Serve's 60s OSS PUT plus preflight and registration.
        timeoutMs:
          action === 'publish' && !hasExplicitFetchTimeout()
            ? 90_000
            : undefined,
      },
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
        'preview',
      );
    },
    prepare(id: string, expectedRevision: number, opts?: Options) {
      return request<{
        publicationId: string;
        revision: number;
        expiresAt: number;
        html: string;
        contentDigest: string;
        destination:
          | { target: 'local'; id: string; visibility: 'local' }
          | {
              target: 'oss';
              id: string;
              visibility: 'private' | 'public-read';
              trustedHost: true;
            };
        checks: {
          sensitiveHeader: boolean;
          blocks: Array<{
            blockId: string;
            sampled: boolean;
            truncated: boolean;
            sensitiveText: boolean;
            sensitiveColumns: number[];
          }>;
        };
      }>(id, 'POST', { expectedRevision }, opts, 'prepare');
    },
    publish(
      id: string,
      confirmation: {
        publicationId: string;
        revision: number;
        confirmed: true;
      },
      opts?: Options,
    ) {
      return request<
        { publicationId: string } & (
          | { status: 'unknown' }
          | ({ status: 'published'; url: string } & (
              | { registration: 'failed' }
              | { registration: 'ephemeral'; artifactId: string }
            ))
        )
      >(id, 'POST', confirmation, opts, 'publish');
    },
  };
}
