/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  acquireManagedChannelLock,
  validManagedReceipt,
} from '@qwen-code/channel-base';
import {
  GITLAB_API_TIMEOUT_MS,
  GITLAB_DEFINITIVE_NOTE_HTTP_STATUSES,
  isValidGitlabProjectPath,
  type GitlabTargetType,
  type GitlabTodo,
} from './gitlab-protocol.js';
import type {
  GitlabSendFailure,
  GitlabSettings,
  ListPendingTodosOptions,
  ManagedGitlabAdapterDeps,
  ManagedGitlabClient,
} from './managed-gitlab-adapter.js';
import { computeTodoScanSignature } from './managed-state.js';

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

const TODOS_PER_PAGE = 100;
const MAX_TODO_PAGE_RETRIES = 5;
const DEFAULT_TODO_RETRY_WAIT_MS = 1000;
const MAX_TODO_RETRY_WAIT_MS = 60_000;

export function resolveTodoRetryWaitMs(
  headers: Pick<Headers, 'get'>,
  now: number = Date.now(),
): number {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      return Math.min(MAX_TODO_RETRY_WAIT_MS, Number(retryAfter) * 1000);
    }
    const retryAt = Date.parse(retryAfter);
    if (!Number.isNaN(retryAt)) {
      return Math.min(MAX_TODO_RETRY_WAIT_MS, Math.max(0, retryAt - now));
    }
  }
  const rateLimitReset = headers.get('ratelimit-reset')?.trim();
  if (rateLimitReset && /^\d+$/.test(rateLimitReset)) {
    const resetValue = Number(rateLimitReset);
    const waitMs =
      resetValue > 1_000_000_000
        ? Math.max(0, resetValue * 1000 - now)
        : resetValue * 1000;
    return Math.min(MAX_TODO_RETRY_WAIT_MS, waitMs);
  }
  return DEFAULT_TODO_RETRY_WAIT_MS;
}

function todoRetryWaitMs(resp: Response): number {
  return resolveTodoRetryWaitMs(resp.headers);
}

function waitForGitlabRetry(
  waitMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      new Error('GitLab client disconnected during todo poll.'),
    );
  }
  if (waitMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error('GitLab client disconnected during todo poll.'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function nextTodoPage(
  resp: Response,
  page: number,
  itemCount: number,
): number | null {
  const nextHeader = resp.headers.get('x-next-page');
  if (nextHeader !== null) {
    const trimmed = nextHeader.trim();
    if (!trimmed) return null;
    const next = Number(trimmed);
    if (!Number.isSafeInteger(next) || next <= page) {
      throw new Error(
        `GitLab todo poll returned an invalid X-Next-Page header on page ${page}.`,
      );
    }
    return next;
  }
  const linkHeader = resp.headers.get('link');
  if (linkHeader !== null) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(linkHeader);
    if (!match) return null;
    let rawNext: string | null = null;
    try {
      rawNext = new URL(match[1]!, 'https://gitlab.invalid').searchParams.get(
        'page',
      );
    } catch {
      rawNext = null;
    }
    const next = rawNext === null ? NaN : Number(rawNext);
    if (!Number.isSafeInteger(next) || next <= page) {
      throw new Error(
        `GitLab todo poll returned an invalid Link next header on page ${page}.`,
      );
    }
    return next;
  }
  return itemCount === TODOS_PER_PAGE ? page + 1 : null;
}

function todoPageSignature(items: readonly unknown[]): string {
  return JSON.stringify(
    items.map((item) => {
      const id =
        item !== null && typeof item === 'object'
          ? (item as { id?: unknown }).id
          : undefined;
      return typeof id === 'number' || typeof id === 'string' ? id : null;
    }),
  );
}

function todoPageIdBounds(
  items: readonly unknown[],
): { readonly min: number; readonly max: number } | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let found = false;
  for (const item of items) {
    const id =
      item !== null && typeof item === 'object'
        ? (item as { id?: unknown }).id
        : undefined;
    if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 1) {
      found = true;
      if (id < min) min = id;
      if (id > max) max = id;
    }
  }
  return found ? { min, max } : undefined;
}

function validGitlabNoteId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 ? String(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const receiptValid = validManagedReceipt({
    outcome: 'accepted',
    ordinal: 0,
    providerMessageId: trimmed,
    acceptedAt: 0,
  });
  return receiptValid ? trimmed : null;
}

function isDefinitiveGitlabJsonFailure(
  status: number,
  parsed: Record<string, unknown> | undefined,
): boolean {
  return (
    parsed !== undefined &&
    Object.keys(parsed).length > 0 &&
    GITLAB_DEFINITIVE_NOTE_HTTP_STATUSES.has(status)
  );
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
  const lifecycle = new AbortController();

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    if (lifecycle.signal.aborted) {
      throw new Error('GitLab client is disconnected.');
    }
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
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        lifecycle.signal,
      ]),
      redirect: 'error',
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

    async listPendingTodos(
      listOptions?: ListPendingTodosOptions,
    ): Promise<GitlabTodo[]> {
      if (lifecycle.signal.aborted) {
        throw new Error('GitLab client disconnected during todo poll.');
      }

      const fetchPage = async (pageNumber: number) => {
        let retries = 0;
        while (true) {
          if (lifecycle.signal.aborted) {
            throw new Error('GitLab client disconnected during todo poll.');
          }
          let resp: Response;
          let rawText: string;
          try {
            resp = await request(
              'GET',
              `/todos?state=pending&per_page=${TODOS_PER_PAGE}&page=${pageNumber}`,
            );
            rawText = await resp.text();
          } catch (error) {
            throw new Error(
              redactSecret(
                `GitLab todo poll failed on page ${pageNumber}: ${String(error)}`,
                settings.token,
              ),
            );
          }
          if (resp.status === 429) {
            if (retries >= MAX_TODO_PAGE_RETRIES) {
              throw makeFailure(
                `GitLab todo poll answered HTTP 429 on page ${pageNumber}.`,
                false,
                settings.token,
                429,
              );
            }
            retries += 1;
            try {
              await waitForGitlabRetry(todoRetryWaitMs(resp), lifecycle.signal);
            } catch (error) {
              throw new Error(redactSecret(String(error), settings.token));
            }
            continue;
          }
          if (!resp.ok) {
            throw makeFailure(
              `GitLab todo poll answered HTTP ${resp.status} on page ${pageNumber}.`,
              false,
              settings.token,
              resp.status,
            );
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            throw new Error(
              `GitLab todo poll returned invalid JSON on page ${pageNumber}.`,
            );
          }
          if (!Array.isArray(parsed)) {
            throw new Error(
              `GitLab todo poll did not return an array on page ${pageNumber}.`,
            );
          }
          return { resp, items: parsed };
        }
      };

      const scan = async (): Promise<{
        todos: GitlabTodo[];
        signature: string;
        pages: number;
        totalObservedEverywhere: boolean;
      }> => {
        const todos: GitlabTodo[] = [];
        const seenIds = new Set<number>();
        const seenPageSignatures = new Set<string>();
        let page = 1;
        let pages = 0;
        let expectedTotal: number | undefined;
        let totalObservedEverywhere = true;
        let firstPageSignature: string | undefined;
        let previousPage:
          | {
              page: number;
              signature: string;
              bounds?: { readonly min: number; readonly max: number };
            }
          | undefined;

        const observeTotal = (resp: Response) => {
          const totalHeader = resp.headers.get('x-total');
          if (totalHeader === null || !totalHeader.trim()) {
            totalObservedEverywhere = false;
            return;
          }
          const total = Number(totalHeader.trim());
          if (!Number.isSafeInteger(total) || total < 0) {
            totalObservedEverywhere = false;
            return;
          }
          if (expectedTotal === undefined) {
            expectedTotal = total;
          } else if (total !== expectedTotal) {
            throw new Error(
              'GitLab todo poll observed a changing pending list during pagination; retrying next poll.',
            );
          }
        };

        while (true) {
          const { resp, items } = await fetchPage(page);
          pages += 1;
          observeTotal(resp);
          const signature = todoPageSignature(items);
          if (seenPageSignatures.has(signature)) {
            throw new Error(
              `GitLab todo poll repeated page content on page ${page}; retrying next poll.`,
            );
          }
          seenPageSignatures.add(signature);
          if (page === 1) firstPageSignature = signature;
          if (previousPage && items.length === 0) {
            throw new Error(
              `GitLab todo poll encountered an empty page ${page} after a successor page was advertised; retrying next poll.`,
            );
          }
          const bounds = todoPageIdBounds(items);
          if (
            previousPage?.bounds &&
            bounds &&
            bounds.max >= previousPage.bounds.min
          ) {
            throw new Error(
              `GitLab todo poll observed overlapping or out-of-order pages on page ${page}; retrying next poll.`,
            );
          }
          if (previousPage) {
            const { resp: verifyResp, items: verifyItems } = await fetchPage(
              previousPage.page,
            );
            observeTotal(verifyResp);
            if (todoPageSignature(verifyItems) !== previousPage.signature) {
              throw new Error(
                `GitLab todo poll observed a changing pending list on page ${previousPage.page} during pagination; retrying next poll.`,
              );
            }
          }
          let nextPage: number | null;
          try {
            nextPage = nextTodoPage(resp, page, items.length);
          } catch (error) {
            throw new Error(redactSecret(String(error), settings.token));
          }
          let added = 0;
          for (const item of items) {
            const todo = item as GitlabTodo;
            if (
              typeof todo?.id === 'number' &&
              Number.isSafeInteger(todo.id) &&
              todo.id >= 1
            ) {
              if (seenIds.has(todo.id)) continue;
              seenIds.add(todo.id);
            }
            todos.push(todo);
            added += 1;
          }
          if (nextPage !== null && added === 0) {
            throw new Error(
              `GitLab todo poll made no progress on page ${page}; retrying next poll.`,
            );
          }
          if (nextPage === null) break;
          previousPage = { page, signature, bounds };
          page = nextPage;
        }

        if (previousPage) {
          const { resp: verifyResp, items: verifyFirstItems } =
            await fetchPage(1);
          observeTotal(verifyResp);
          if (todoPageSignature(verifyFirstItems) !== firstPageSignature) {
            throw new Error(
              'GitLab todo poll observed a changing pending list on page 1 during pagination; retrying next poll.',
            );
          }
        }
        return {
          todos,
          signature: computeTodoScanSignature(todos),
          pages,
          totalObservedEverywhere,
        };
      };

      const firstScan = await scan();
      // With X-Total validated on every page and recheck, a constant total
      // means any real completion above a boundary is offset by a head
      // insertion (which changes the first page) rather than a net up-shift
      // into an already-read page. GitLab omits X-Total above 10,000 items,
      // so multi-page scans there require either an exact match against the
      // persisted last-committed scan signature (steady state, ~2N GETs) or
      // a second identical confirmation scan (~4N GETs) before committing.
      //
      // Remaining budget/starvation mode: when the pending list changes
      // without X-Total, confirmation still requires two matching scans and
      // aborts fail-safe on churn between scans. Sustained concurrent churn
      // can therefore starve admission while spending ~4N GETs per attempt.
      const needsConfirmation =
        firstScan.pages > 1 && !firstScan.totalObservedEverywhere;
      if (needsConfirmation) {
        if (
          listOptions?.lastScanSignature !== undefined &&
          firstScan.signature === listOptions.lastScanSignature
        ) {
          listOptions.onScanSignature?.(firstScan.signature);
          return firstScan.todos;
        }
        const confirmation = await scan();
        if (confirmation.signature !== firstScan.signature) {
          throw new Error(
            'GitLab todo poll observed a changing pending list across confirmation scans; retrying next poll.',
          );
        }
        listOptions?.onScanSignature?.(confirmation.signature);
        return confirmation.todos;
      }
      listOptions?.onScanSignature?.(undefined);
      return firstScan.todos;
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
        throw makeFailure(
          `GitLab target description answered HTTP ${resp.status}.`,
          isDefinitiveGitlabJsonFailure(resp.status, parsed),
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
        const validId = validGitlabNoteId(parsed?.['id']);
        if (validId !== null) {
          return { id: validId };
        }
        throw makeFailure(
          'GitLab createNote returned a 2xx response without a valid note id.',
          false,
          settings.token,
          resp.status,
        );
      }
      const definitive = isDefinitiveGitlabJsonFailure(resp.status, parsed);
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
      lifecycle.abort();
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
