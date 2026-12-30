/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { GitHubPrEventKind, GitHubPrEventPayload } from './events.js';

export type GitHubPrObservation = Pick<
  GitHubPrEventPayload,
  'deliveryId' | 'repository' | 'prNumber' | 'headSha'
> & { kind: GitHubPrEventKind };

export const headSha = z
  .string()
  .regex(/^[a-f0-9]{40}$/i)
  .toLowerCase();
export const repositoryKey = z
  .string()
  .max(394)
  .regex(/^[a-z0-9.-]+\/[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[\w.-]{1,100}$/i)
  .refine((key) =>
    key
      .split('/')[0]!
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)),
  )
  .toLowerCase();

const repository = z.object({
  full_name: z.string(),
  html_url: z.string().regex(/^https:\/\//i),
});
const payload = z.object({
  action: z.enum(['synchronize', 'closed', 'reopened']),
  number: z.int().positive(),
  repository,
  pull_request: z.object({
    number: z.int().positive(),
    state: z.enum(['open', 'closed']),
    merged: z.boolean(),
    head: z.object({ sha: headSha }),
    base: z.object({ repo: repository }),
  }),
});

export function parseGitHubPrWebhook(
  body: Buffer,
  deliveryId: string,
): GitHubPrObservation | undefined {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(deliveryId)) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
  const result = payload.safeParse(value);
  if (!result.success) return undefined;
  const { action, number, repository: repo, pull_request: pr } = result.data;
  const key = repositoryKey.safeParse(repo.html_url.slice(8));
  if (
    !key.success ||
    key.data.split('/').slice(1).join('/') !== repo.full_name.toLowerCase() ||
    pr.base.repo.full_name !== repo.full_name ||
    pr.base.repo.html_url !== repo.html_url ||
    pr.number !== number ||
    (action === 'closed') !== (pr.state === 'closed') ||
    (pr.merged && action !== 'closed')
  ) {
    return undefined;
  }
  return {
    kind:
      action === 'closed'
        ? 'pr_closed'
        : action === 'reopened'
          ? 'pr_reopened'
          : 'pr_push',
    deliveryId: deliveryId.toLowerCase(),
    repository: key.data,
    prNumber: number,
    headSha: pr.head.sha,
  };
}
