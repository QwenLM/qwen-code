/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import {
  GITLAB_API_TIMEOUT_MS,
  GITLAB_DEFINITIVE_NOTE_HTTP_STATUSES,
  isDefinitiveGitlabHttpStatus,
  isValidGitlabProjectPath,
  type GitlabTargetType,
  type GitlabTodo,
} from './gitlab-protocol.js';
import type {
  GitlabSendFailure,
  GitlabSettings,
  ManagedGitlabAdapterDeps,
  ManagedGitlabClient,
} from './managed-gitlab-adapter.js';

export interface ManagedGitlabFetchHandle {
  readonly fetch: typeof fetch;
  readonly close?: () => void;
}

export interface ManagedGitlabDepsOptions {
  /** Direct fetch override (primarily for tests). */
  readonly fetch?: typeof fetch;
  /**
   * Lazy per-client fetch factory (e.g. a scoped proxy dispatcher created on
   * connect and torn down on disconnect).
   */
  readonly createFetch?: () => Promise<ManagedGitlabFetchHandle>;
  /** Per-request HTTP timeout override in milliseconds. */
  readonly timeoutMs?: number;
}

function redactSecret(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join('[REDACTED]');
}

function safeParseJsonObject(raw: string): Record<string, unknown> | undefined {
  if (!raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

function makeFailure(
  message: string,
  definitive: boolean,
  secret: string,
  status?: number,
): GitlabSendFailure {
  const err = new Error(redactSecret(message, secret)) as GitlabSendFailure;
  err.definitive = definitive;
  if (status !== undefined) err.status = status;
  return err;
}

function resourceSegment(targetType: GitlabTargetType): string {
  return targetType === 'mr' ? 'merge_requests' : 'issues';
}

/**
 * Native-fetch GitLab REST API v4 client for the managed adapter.
 */
export async function createManagedGitlabClient(
  settings: GitlabSettings,
  options: ManagedGitlabDepsOptions = {},
): Promise<ManagedGitlabClient> {
  let fetchImpl: typeof fetch;
  let closeFetch: (() => void) | undefined;
  if (options.createFetch) {
    const handle = await options.createFetch();
    fetchImpl = handle.fetch;
    closeFetch = handle.close;
  } else {
    fetchImpl = options.fetch ?? fetch;
  }
  const timeoutMs = options.timeoutMs ?? GITLAB_API_TIMEOUT_MS;
  const apiRoot = `${settings.baseUrl}/api/v4`;

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': settings.token,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    return fetchImpl(`${apiRoot}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return {
    async resolveIdentity(): Promise<string> {
      let resp: Response;
      let rawText: string;
      try {
        resp = await request('GET', '/user');
        rawText = await resp.text();
      } catch (error) {
        throw new Error(
          redactSecret(
            `GitLab identity check failed: ${String(error)}`,
            settings.token,
          ),
        );
      }
      if (!resp.ok) {
        throw makeFailure(
          `GitLab identity check answered HTTP ${resp.status}.`,
          false,
          settings.token,
          resp.status,
        );
      }
      const parsed = safeParseJsonObject(rawText);
      const username = parsed?.['username'];
      if (
        typeof username !== 'string' ||
        !username.trim() ||
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f\u007f]/.test(username)
      ) {
        throw new Error(
          'GitLab identity check returned no valid user username.',
        );
      }
      return username.trim();
    },

    async listPendingTodos(): Promise<GitlabTodo[]> {
      let resp: Response;
      let rawText: string;
      try {
        resp = await request('GET', '/todos?state=pending&per_page=100');
        rawText = await resp.text();
      } catch (error) {
        throw new Error(
          redactSecret(
            `GitLab todo poll failed: ${String(error)}`,
            settings.token,
          ),
        );
      }
      if (!resp.ok) {
        throw makeFailure(
          `GitLab todo poll answered HTTP ${resp.status}.`,
          false,
          settings.token,
          resp.status,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('GitLab todo poll returned invalid JSON.');
      }
      if (!Array.isArray(parsed)) {
        throw new Error('GitLab todo poll did not return an array.');
      }
      return parsed as GitlabTodo[];
    },

    async getTargetDescription(
      projectPath: string,
      targetType: GitlabTargetType,
      iid: number,
    ): Promise<string> {
      if (
        !isValidGitlabProjectPath(projectPath) ||
        !Number.isSafeInteger(iid) ||
        iid < 1
      ) {
        throw makeFailure(
          'GitLab target description requested with invalid projectPath or iid.',
          true,
          settings.token,
        );
      }
      const encodedProject = encodeURIComponent(projectPath);
      const path = `/projects/${encodedProject}/${resourceSegment(targetType)}/${iid}`;
      let resp: Response;
      let rawText: string;
      try {
        resp = await request('GET', path);
        rawText = await resp.text();
      } catch (error) {
        throw makeFailure(
          `GitLab target description request failed: ${String(error)}`,
          false,
          settings.token,
        );
      }
      const parsed = safeParseJsonObject(rawText);
      if (!resp.ok) {
        const hasJsonError =
          parsed !== undefined && Object.keys(parsed).length > 0;
        const definitive =
          hasJsonError && isDefinitiveGitlabHttpStatus(resp.status);
        throw makeFailure(
          `GitLab target description answered HTTP ${resp.status}.`,
          definitive,
          settings.token,
          resp.status,
        );
      }
      if (!parsed) {
        throw makeFailure(
          'GitLab target description returned a non-JSON 2xx response.',
          false,
          settings.token,
          resp.status,
        );
      }
      return typeof parsed['description'] === 'string'
        ? parsed['description']
        : '';
    },

    async createNote(
      projectPath: string,
      targetType: GitlabTargetType,
      iid: number,
      body: string,
    ): Promise<{ readonly id: string }> {
      if (
        !isValidGitlabProjectPath(projectPath) ||
        !Number.isSafeInteger(iid) ||
        iid < 1
      ) {
        throw makeFailure(
          'GitLab note target has an invalid projectPath or iid.',
          true,
          settings.token,
        );
      }
      const encodedProject = encodeURIComponent(projectPath);
      const path = `/projects/${encodedProject}/${resourceSegment(targetType)}/${iid}/notes`;
      let resp: Response;
      let rawText: string;
      try {
        resp = await request('POST', path, { body });
        rawText = await resp.text();
      } catch (error) {
        throw makeFailure(
          `GitLab createNote failed: ${String(error)}`,
          false,
          settings.token,
        );
      }
      const parsed = safeParseJsonObject(rawText);
      if (resp.ok) {
        const id = parsed?.['id'];
        if (
          (typeof id === 'number' && Number.isSafeInteger(id) && id >= 1) ||
          (typeof id === 'string' && id.trim().length > 0)
        ) {
          return { id: String(id).trim() };
        }
        throw makeFailure(
          'GitLab createNote returned a 2xx response without a valid note id.',
          false,
          settings.token,
          resp.status,
        );
      }
      const hasJsonError =
        parsed !== undefined && Object.keys(parsed).length > 0;
      const definitive =
        hasJsonError &&
        isDefinitiveGitlabHttpStatus(resp.status) &&
        GITLAB_DEFINITIVE_NOTE_HTTP_STATUSES.has(resp.status);
      throw makeFailure(
        `GitLab createNote answered HTTP ${resp.status}.`,
        definitive,
        settings.token,
        resp.status,
      );
    },

    async markTodoDone(todoId: number): Promise<void> {
      if (!Number.isSafeInteger(todoId) || todoId < 1) {
        throw new Error('GitLab markTodoDone requires a positive integer id.');
      }
      let resp: Response;
      try {
        resp = await request('POST', `/todos/${todoId}/mark_as_done`);
        await resp.text().catch(() => '');
      } catch (error) {
        throw new Error(
          redactSecret(
            `GitLab markTodoDone failed: ${String(error)}`,
            settings.token,
          ),
        );
      }
      if (!resp.ok) {
        throw makeFailure(
          `GitLab markTodoDone answered HTTP ${resp.status}.`,
          false,
          settings.token,
          resp.status,
        );
      }
    },

    disconnect(): void {
      const close = closeFetch;
      closeFetch = undefined;
      close?.();
    },
  };
}

/** The production dependencies of the managed GitLab adapter. */
export function createManagedGitlabDeps(
  options?: ManagedGitlabDepsOptions,
): ManagedGitlabAdapterDeps {
  return {
    createClient: (settings) => createManagedGitlabClient(settings, options),
    lock: acquireManagedChannelLock,
  };
}
