/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runGh } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { z } from 'zod';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { InboxPrSnapshot } from './case-result.js';

const query = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      url number state isDraft headRefOid mergeable mergeStateStatus reviewDecision
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        state contexts(first:100) { totalCount pageInfo { hasNextPage } nodes {
          __typename ... on CheckRun { id status conclusion } ... on StatusContext { id state }
        } }
      } } } }
      reviewThreads(first:100) { totalCount pageInfo { hasNextPage } nodes { id isResolved } }
    }
  }
}`;

const id = z.string().trim().min(1);
const context = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('CheckRun'),
    id,
    status: z.enum([
      'COMPLETED',
      'IN_PROGRESS',
      'QUEUED',
      'PENDING',
      'WAITING',
      'REQUESTED',
    ]),
    conclusion: z
      .enum([
        'SUCCESS',
        'FAILURE',
        'TIMED_OUT',
        'ACTION_REQUIRED',
        'NEUTRAL',
        'SKIPPED',
        'CANCELLED',
        'STALE',
        'STARTUP_FAILURE',
      ])
      .nullable(),
  }),
  z.object({
    __typename: z.literal('StatusContext'),
    id,
    state: z.enum(['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED']),
  }),
]);
function page<T extends z.ZodType<{ id: string }>>(node: T) {
  return z
    .object({
      totalCount: z.int().nonnegative().max(100),
      pageInfo: z.object({ hasNextPage: z.literal(false) }),
      nodes: z.array(node),
    })
    .refine(
      ({ nodes, totalCount }) =>
        nodes.length === totalCount &&
        new Set(nodes.map((n) => n.id)).size === totalCount,
    );
}
const commit = z.object({
  oid: id,
  statusCheckRollup: z.object({
    state: z.enum(['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED']),
    contexts: page(context),
  }),
});
const pullRequest = z.object({
  url: id,
  number: z.int().positive(),
  state: z.literal('OPEN'),
  isDraft: z.literal(false),
  headRefOid: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING']),
  mergeStateStatus: z.enum([
    'CLEAN',
    'HAS_HOOKS',
    'BLOCKED',
    'UNSTABLE',
    'BEHIND',
    'DIRTY',
  ]),
  reviewDecision: z
    .enum(['CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'APPROVED'])
    .nullable(),
  commits: z.object({ nodes: z.tuple([z.object({ commit })]) }),
  reviewThreads: page(z.object({ id, isResolved: z.boolean() })),
});
const response = z.object({
  errors: z.never().optional(),
  data: z.object({ repository: z.object({ pullRequest }) }),
});

const stateQuery = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) { url number state headRefOid }
  }
}`;
const stateResponse = z.object({
  errors: z.never().optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        url: id,
        number: z.int().positive(),
        state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
        headRefOid: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
      }),
    }),
  }),
});

export async function readInboxPullRequestState(
  runtime: WorkspaceRuntime,
  repository: string,
  number: number,
  signal: AbortSignal,
) {
  const [, owner, name] = repository.split('/');
  const raw = await runGh(
    [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '-f',
      `query=${stateQuery}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${number}`,
    ],
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
    15000,
    signal,
  );
  const pr = stateResponse.parse(JSON.parse(raw)).data.repository.pullRequest;
  if (
    pr.number !== number ||
    pr.url.toLowerCase() !== `https://${repository}/pull/${number}`
  )
    return;
  return {
    state: pr.state,
    url: pr.url,
    number: pr.number,
    head: pr.headRefOid,
  };
}

export async function readInboxPullRequest(
  runtime: WorkspaceRuntime,
  repository: string,
  number: number,
  signal: AbortSignal,
) {
  const [, owner, name] = repository.split('/');
  const raw = await runGh(
    [
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '-f',
      `query=${query}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${number}`,
    ],
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
    15000,
    signal,
  );
  const pr = response.parse(JSON.parse(raw)).data.repository.pullRequest;
  const { oid, statusCheckRollup: rollup } = pr.commits.nodes[0].commit;
  const nodes = rollup.contexts.nodes;
  if (
    pr.number !== number ||
    pr.url.toLowerCase() !== `https://${repository}/pull/${number}` ||
    oid !== pr.headRefOid ||
    !nodes.length ||
    (pr.mergeable === 'CONFLICTING') !== (pr.mergeStateStatus === 'DIRTY')
  )
    return;
  const states = nodes.map((n) =>
    n.__typename === 'StatusContext'
      ? n.state
      : n.status === 'COMPLETED'
        ? n.conclusion
        : 'PENDING',
  );
  if (states.includes(null)) return;
  const failed = states.some(
    (s) =>
      s === 'FAILURE' ||
      s === 'ERROR' ||
      s === 'TIMED_OUT' ||
      s === 'ACTION_REQUIRED' ||
      s === 'STARTUP_FAILURE',
  );
  const passed =
    rollup.state === 'SUCCESS' &&
    states.includes('SUCCESS') &&
    states.every(
      (s) => s === 'SUCCESS' || s === 'NEUTRAL' || s === 'SKIPPED',
    ) &&
    pr.reviewDecision !== 'REVIEW_REQUIRED' &&
    !['BLOCKED', 'UNSTABLE'].includes(pr.mergeStateStatus);
  const checks: InboxPrSnapshot['checks'] = failed
    ? 'failed'
    : passed
      ? 'passed'
      : 'pending';
  return {
    workspaceId: runtime.workspaceId,
    repository,
    number,
    head: pr.headRefOid,
    checksHead: oid,
    checks,
    conflict: pr.mergeable === 'CONFLICTING',
    behind: pr.mergeStateStatus === 'BEHIND',
    changesRequested: pr.reviewDecision === 'CHANGES_REQUESTED',
    threads: pr.reviewThreads.nodes.map(({ id, isResolved }) => ({
      id,
      resolved: isResolved,
    })),
    complete: true,
  };
}
