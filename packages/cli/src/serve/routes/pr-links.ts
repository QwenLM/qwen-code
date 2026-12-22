/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { fetchRemoteWebUrl } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  autofixPrPaths,
  readGateCursorAsync,
} from '@qwen-code/serve/support/commands/autofix-pr/state.js';
import {
  cloneWorktreesOf,
  listAutofixPrWatches,
} from './autofix-pr-watches.js';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { SessionPrBindingEntry } from './session-pr-bindings.js';
import { parseVerifyPrWatchGate, shellWords } from './session-pr-watches.js';

type PrLinkActivity = Omit<
  NonNullable<SessionPrBindingEntry['activity']>,
  'reviewDecision' | 'unresolvedReviewThreadsTruncated'
> & {
  reviewDecision?:
    | NonNullable<SessionPrBindingEntry['activity']>['reviewDecision']
    | null;
  unresolvedReviewThreadsTruncated?: boolean;
};

interface PrLink {
  url: string;
  sessionId: string;
  kind: 'binding' | 'verify';
  role?: SessionPrBindingEntry['role'];
  activity?: PrLinkActivity;
}

export function safePrLink(
  sessionId: string,
  pr: SessionPrBindingEntry,
): PrLink | undefined {
  const url = URL.parse(pr.url);
  if (!url || !['https:', 'http:'].includes(url.protocol)) return undefined;
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?=[/.]|$)/i.exec(
    url.pathname,
  );
  if (!match || Number(match[2]) !== pr.number) return undefined;
  const activity = pr.activity;
  const observedMs = activity ? Date.parse(activity.observedAt) : NaN;
  const commentsMs = activity?.commentsObservedAt
    ? Date.parse(activity.commentsObservedAt)
    : NaN;
  const commentsCurrent =
    activity?.commentsObservedAt !== undefined &&
    Number.isFinite(commentsMs) &&
    (!Number.isFinite(observedMs) || commentsMs >= observedMs);
  return {
    sessionId,
    kind: 'binding',
    role: pr.role,
    url: `${url.origin}/${match[1]}/pull/${pr.number}`,
    activity: activity && {
      observedAt: activity.observedAt,
      ...(activity.headSha ? { headSha: activity.headSha } : {}),
      ...(activity.isDraft !== undefined ? { isDraft: activity.isDraft } : {}),
      ...(activity.mergeStateStatus !== undefined
        ? { mergeStateStatus: activity.mergeStateStatus }
        : {}),
      // New responses always emit the key: an explicit null marks a cleared
      // approval, distinct from legacy slim responses that omitted the field.
      reviewDecision: activity.reviewDecision ?? null,
      checks: activity.checks,
      mergeable: activity.mergeable,
      ...(activity.verification ? { verification: activity.verification } : {}),
      ...(commentsCurrent
        ? {
            commentsObservedAt: activity.commentsObservedAt,
            ...(activity.latestComment !== undefined
              ? { latestComment: activity.latestComment }
              : {}),
            unresolvedReviewThreads: activity.unresolvedReviewThreads ?? 0,
            unresolvedReviewThreadsTruncated:
              activity.unresolvedReviewThreadsTruncated === true,
            ...(activity.unresolvedReviewThreadAuthors !== undefined
              ? {
                  unresolvedReviewThreadAuthors:
                    activity.unresolvedReviewThreadAuthors,
                }
              : {}),
            ...(activity.unresolvedReviewThreadAuthorsTotal !== undefined
              ? {
                  unresolvedReviewThreadAuthorsTotal:
                    activity.unresolvedReviewThreadAuthorsTotal,
                }
              : {}),
            ...(activity.approvedBy !== undefined
              ? { approvedBy: activity.approvedBy }
              : {}),
            ...(activity.approvedByTotal !== undefined
              ? { approvedByTotal: activity.approvedByTotal }
              : {}),
            ...(activity.changesRequestedBy !== undefined
              ? { changesRequestedBy: activity.changesRequestedBy }
              : {}),
            ...(activity.changesRequestedByTotal !== undefined
              ? { changesRequestedByTotal: activity.changesRequestedByTotal }
              : {}),
          }
        : {}),
    },
  };
}

async function sameRealPath(left: string, right: string): Promise<boolean> {
  if (left === right) return true;
  try {
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}

function normalizeHost(host: string): string {
  return host
    .replace(/\.(?=:)/, '')
    .toLowerCase()
    .replace(/:0*443$/, '')
    .replace(/\.$/, '')
    .replace(/^www\.github\.com$/, 'github.com');
}

export async function readVerifyLinks(runtime: WorkspaceRuntime) {
  const links: PrLink[] = [];
  let partial = false;
  let listing: Awaited<ReturnType<typeof listAutofixPrWatches>> | undefined;
  let worktrees: string[] | undefined;
  let remoteHost: string | undefined;
  let remoteResolved = false;
  const tasks = await Storage.runWithResolvedRuntimeBaseDir(
    runtime.sessionRuntimeBaseDir,
    () => readCronTasks(runtime.workspaceCwd),
  );
  for (const task of tasks) {
    if (task.enabled === false || !task.recurring || !task.sessionId) continue;
    const parsed = parseVerifyPrWatchGate(task.gate);
    if (parsed.kind === 'unknown') partial = true;
    if (parsed.kind !== 'watch') continue;
    if (
      !isValidSessionId(task.sessionId) ||
      !Number.isSafeInteger(parsed.pr) ||
      parsed.repo.split('/').some((part) => part === '.' || part === '..')
    ) {
      partial = true;
      continue;
    }
    const words = shellWords(task.gate!)!;
    const env = runtime.env.effectiveEnv;
    let host = env?.['GH_HOST']?.trim();
    for (const word of words) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) break;
      if (word.startsWith('GH_HOST=')) host = word.slice(8).trim();
    }
    if (host && !/^[\w.-]+(?::\d+)?$/.test(host)) {
      partial = true;
      continue;
    }
    listing ??= await listAutofixPrWatches(runtime.workspaceCwd, () =>
      runtime.generationGuard?.assertOpen(),
    );
    // Git reports a worktree root in its own spelling, which can differ from
    // the resolved path (junction, 8.3 name, drive-letter case). Every probe
    // below compares against resolved paths, so canonicalize the root once.
    const root = listing.root
      ? await realpath(listing.root).catch(() => undefined)
      : undefined;
    let stateRoot: string | undefined;
    for (let i = 0; i < words.length; i++) {
      if (words[i] === '--state-root') {
        stateRoot = words[++i];
      }
    }
    if (
      !root ||
      !listing.available ||
      listing.unreadable?.some((item) => item.pr === parsed.pr) ||
      (stateRoot !== undefined && !(await sameRealPath(stateRoot, root)))
    ) {
      partial = true;
      continue;
    }
    if (stateRoot === undefined) {
      const script = words.find(
        (word) =>
          !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) &&
          (word === 'verify-pr-watch-gate.mjs' ||
            word.replace(/\\/g, '/').endsWith('/verify-pr-watch-gate.mjs')),
      );
      const path =
        script &&
        (await realpath(resolve(runtime.workspaceCwd, script)).catch(
          () => undefined,
        ));
      const matches = (cwd: string) =>
        path === join(cwd, 'scripts', 'verify-pr-watch-gate.mjs');
      if (path && !matches(root)) {
        worktrees ??= await cloneWorktreesOf(runtime.workspaceCwd)
          .catch(() => [])
          .then((roots) =>
            Promise.all(roots.map((r) => realpath(r).catch(() => r))),
          );
      }
      if (!path || (!matches(root) && !worktrees?.some(matches))) {
        partial = true;
        continue;
      }
    }
    const repo = parsed.repo.toLowerCase();
    const watches = listing.watches.filter(
      (item) => item.pr === parsed.pr && item.repo.toLowerCase() === repo,
    );
    const tmp = join(root, '.qwen', 'tmp');
    if ((await realpath(tmp).catch(() => undefined)) !== tmp) {
      partial = true;
      continue;
    }
    const cursor = await readGateCursorAsync(
      autofixPrPaths(root, parsed.pr).gatePath,
    ).catch(() => undefined);
    const hosts = [
      host || undefined,
      cursor?.host,
      ...watches.map((item) => item.host),
    ].filter((value) => value !== undefined);
    if (hosts.length === 0) {
      if (!remoteResolved) {
        const remoteUrl = await fetchRemoteWebUrl(
          runtime.workspaceCwd,
          env,
        ).catch(() => undefined);
        remoteHost =
          remoteUrl === undefined
            ? undefined
            : URL.parse(remoteUrl)?.host || undefined;
        remoteResolved = true;
      }
      if (!remoteHost) {
        partial = true;
        continue;
      }
      hosts.push(remoteHost);
    }
    if (
      cursor === undefined ||
      (cursor &&
        (cursor.prNumber !== parsed.pr ||
          `${cursor.owner}/${cursor.repo}`.toLowerCase() !== repo ||
          !cursor.host)) ||
      hosts.some(
        (value) =>
          typeof value !== 'string' || !/^[\w.-]+(?::\d+)?$/.test(value),
      )
    ) {
      partial = true;
      continue;
    }
    const distinct = new Set(hosts.map(normalizeHost));
    const origin =
      distinct.size === 1 &&
      URL.parse(`https://${distinct.values().next().value}`)?.origin;
    if (!origin) {
      partial = true;
      continue;
    }
    links.push({
      kind: 'verify',
      sessionId: task.sessionId,
      url: `${origin}/${parsed.repo}/pull/${parsed.pr}`,
    });
  }
  return { links, partial };
}
