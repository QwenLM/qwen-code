/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import { aoneWhoamiAccount, runA1Json } from './a1-client.js';
import type { AonePromptView } from './aone-protocol.js';

export interface AonePostCommentResponse {
  id?: unknown;
}

export type AonePostComment = (
  repo: string,
  mrId: number,
  body: string,
  messageId: string,
) => Promise<AonePostCommentResponse | undefined | void>;

export interface ManagedAoneAdapterDeps {
  readonly runA1Json: <T>(args: readonly string[]) => Promise<T>;
  readonly whoami: () => Promise<string>;
  /** Per-tick cached MR view reader (`%title%`/`%url%`), negative-cached. */
  readonly fetchAoneView: (
    repo: string,
    mrId: number,
  ) => Promise<AonePromptView>;
  readonly resetAoneViewCache: () => void;
  readonly postComment: AonePostComment;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface CreateManagedAoneDepsOptions {
  readonly runA1Json?: <T>(args: readonly string[]) => Promise<T>;
  readonly whoami?: () => Promise<string>;
  readonly lock?: ManagedAoneAdapterDeps['lock'];
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export function createManagedAoneDeps(
  options: CreateManagedAoneDepsOptions = {},
): ManagedAoneAdapterDeps {
  const runJson = options.runA1Json ?? runA1Json;
  const viewCache = new Map<string, AonePromptView>();

  const fetchAoneView = async (
    repo: string,
    mrId: number,
  ): Promise<AonePromptView> => {
    const key = `${repo.toLowerCase()}#${mrId}`;
    const cached = viewCache.get(key);
    if (cached) return cached;
    try {
      const raw = await runJson<{
        mergeRequest?: { title?: unknown; detailUrl?: unknown };
      } | null>(['repo', 'mr', 'view', String(mrId), '--repo', repo]);
      const mr = raw?.mergeRequest;
      // detailUrl is the ONLY sanctioned Aone CR URL source — never assembled.
      const view: AonePromptView = {
        title: typeof mr?.title === 'string' ? mr.title : '',
        url: typeof mr?.detailUrl === 'string' ? mr.detailUrl : '',
      };
      viewCache.set(key, view);
      return view;
    } catch (error) {
      // Negative cache: a failing view costs ONE call per MR per poll, not one
      // per event. resetAoneViewCache clears it at the start of each tick.
      viewCache.set(key, { title: '', url: '' });
      throw error;
    }
  };

  return {
    runA1Json: runJson,
    whoami: options.whoami ?? aoneWhoamiAccount,
    fetchAoneView,
    resetAoneViewCache: () => viewCache.clear(),
    postComment: async (repo, mrId, body) => {
      // Write-once: no retry/backoff around a comment create. A retried write
      // could double-post an MR comment.
      const raw = await runJson<AonePostCommentResponse | null>([
        'repo',
        'mr',
        'comment',
        'create',
        '--repo',
        repo,
        '--mr',
        String(mrId),
        '-m',
        body,
      ]);
      return raw && typeof raw === 'object' ? raw : undefined;
    },
    lock:
      options.lock ??
      ((directory, onCompromised) =>
        acquireManagedChannelLock(directory, onCompromised)),
    ...(options.now ? { now: options.now } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
}
