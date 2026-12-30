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

const deliveryIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const supportedActions = new Set(['synchronize', 'closed', 'reopened']);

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

export type GitHubPrWebhookResult =
  | { kind: 'event'; event: GitHubPrObservation }
  | { kind: 'ignored' }
  | { kind: 'invalid' };

function decodeBody(body: Buffer): { value: unknown } | undefined {
  try {
    return {
      value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)),
    };
  } catch {
    return undefined;
  }
}

export function classifyGitHubPrWebhook(
  body: Buffer,
  deliveryId: string,
): GitHubPrWebhookResult {
  if (!deliveryIdPattern.test(deliveryId)) return { kind: 'invalid' };
  const decoded = decodeBody(body);
  if (!decoded) return { kind: 'invalid' };
  const value = decoded.value;
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { action?: unknown }).action === 'string' &&
    !supportedActions.has((value as { action: string }).action)
  ) {
    return { kind: 'ignored' };
  }
  const result = payload.safeParse(value);
  if (!result.success) return { kind: 'invalid' };
  const { action, number, repository: repo, pull_request: pr } = result.data;
  let url: URL;
  try {
    url = new URL(repo.html_url);
  } catch {
    return { kind: 'invalid' };
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return { kind: 'invalid' };
  }
  const key = repositoryKey.safeParse(
    `${url.hostname.replace(/^www\./, '')}${url.pathname}`,
  );
  if (
    !key.success ||
    key.data.split('/').slice(1).join('/') !== repo.full_name.toLowerCase() ||
    pr.base.repo.full_name !== repo.full_name ||
    pr.base.repo.html_url !== repo.html_url ||
    pr.number !== number ||
    (action === 'closed') !== (pr.state === 'closed') ||
    (pr.merged && action !== 'closed')
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'event',
    event: {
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
    },
  };
}

export function parseGitHubPrWebhook(
  body: Buffer,
  deliveryId: string,
): GitHubPrObservation | undefined {
  const result = classifyGitHubPrWebhook(body, deliveryId);
  return result.kind === 'event' ? result.event : undefined;
}
