/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { z } from 'zod';
import {
  aggregateChecks,
  parseGhPrList,
  resolveGhBinary,
  type GitHubCheckRollupEntry,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';

const exec = promisify(execFile);
export const previewScopeChanged = {
  protocolVersion: 1,
  kind: 'previewScopeChanged',
} as const;

const text = z.string().regex(/\S/);
const repoId = z.string().regex(/^\S{1,256}$/);
const repoName = z.string().regex(/^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/);
const number = z.int().positive().max(999_999_999);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const timestamp = z.iso.datetime({ offset: true });
const common = {
  protocolVersion: z.literal(1),
  auth: z.strictObject({
    mode: z.literal('token'),
    token: text,
    host: z.string().nullish(),
  }),
};
const requestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ ...common, operation: z.literal('preview') }),
  z.strictObject({ ...common, operation: z.literal('listVerified') }),
  z.strictObject({
    ...common,
    operation: z.literal('previewChecks'),
    number,
    headSha: sha,
    repositoryId: repoId,
    repositoryName: repoName,
  }),
]);
const statusState = z.enum([
  'SUCCESS',
  'ERROR',
  'FAILURE',
  'PENDING',
  'EXPECTED',
]);
const activeStatus = z.enum([
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'REQUESTED',
  'PENDING',
]);
const conclusion = z.enum([
  'SUCCESS',
  'FAILURE',
  'TIMED_OUT',
  'STARTUP_FAILURE',
  'ACTION_REQUIRED',
  'CANCELLED',
  'STALE',
  'SKIPPED',
  'NEUTRAL',
]);
const count = z.int().nonnegative();
const totals = z.object({
  totalCount: count,
  checkRunCountsByState: z.array(
    // CheckRunState includes COMPLETED, unlike REQUESTED in CheckStatusState.
    z.object({
      state: z.union([
        activeStatus.exclude(['REQUESTED']),
        z.literal('COMPLETED'),
        conclusion,
      ]),
      count,
    }),
  ),
  statusContextCountsByState: z.array(z.object({ state: statusState, count })),
});
const node = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('StatusContext'),
    id: text,
    context: text,
    createdAt: timestamp,
    state: statusState,
  }),
  z.object({
    __typename: z.literal('CheckRun'),
    id: text,
    name: text,
    status: z.union([z.literal('COMPLETED'), activeStatus]),
    conclusion: conclusion.nullable(),
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    detailsUrl: z.string().nullable(),
    checkSuite: z
      .object({
        workflowRun: z
          .object({ workflow: z.object({ name: text }).nullable() })
          .nullable(),
      })
      .nullable(),
  }),
]);
const page = totals.extend({
  nodes: z.array(node).max(100),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: text.nullable() }),
});
const pr = z.object({
  number,
  state: z.literal('OPEN'),
  headRefOid: sha,
  commits: z.object({
    nodes: z.tuple([
      z.object({
        commit: z.object({
          oid: sha,
          statusCheckRollup: z
            .object({ contexts: totals.passthrough() })
            .nullable(),
        }),
      }),
    ]),
  }),
});
const list = z.object({
  totalCount: z.int().nonnegative(),
  pageInfo: z.object({ hasNextPage: z.boolean() }),
  nodes: z
    .array(
      pr.extend({
        title: text,
        url: text,
        author: z.object({ login: text }).nullable(),
        isDraft: z.boolean(),
        updatedAt: timestamp,
      }),
    )
    .max(30),
});
const verifiedRow = list.shape.nodes.element.extend({
  headRefName: text,
  baseRefName: text,
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  reviewDecision: z
    .enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
    .nullable(),
});
const verifiedList = list.extend({ nodes: z.array(verifiedRow).max(30) });
const envelope = z.object({
  errors: z.array(z.never()).optional(),
  data: z.object({
    repository: z.object({
      id: repoId,
      nameWithOwner: repoName,
      visibility: z.enum(['PUBLIC', 'PRIVATE', 'INTERNAL']),
      pullRequests: z.unknown().optional(),
      pullRequest: z.unknown().optional(),
    }),
  }),
});

function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid preview');
}

function histogram(c: z.infer<typeof totals>) {
  let sum = 0;
  const result = [c.checkRunCountsByState, c.statusContextCountsByState].map(
    (group) => {
      const map = new Map<string, number>();
      for (const { state, count } of group) {
        requireValid(!map.has(state));
        map.set(state, count);
        sum += count;
      }
      for (const [state, count] of map) if (!count) map.delete(state);
      return map;
    },
  );
  requireValid(sum === c.totalCount);
  return result;
}

function rollup(row: z.infer<typeof pr>) {
  const { commit } = row.commits.nodes[0];
  requireValid(commit.oid === row.headRefOid);
  return commit.statusCheckRollup?.contexts;
}

function validateWindow(
  { nodes, pageInfo, totalCount }: z.infer<typeof list>,
  repositoryName: string,
) {
  requireValid(
    nodes.length === Math.min(30, totalCount) &&
      pageInfo.hasNextPage === totalCount > 30,
  );
  const seen = new Set<number>();
  for (const row of nodes) {
    requireValid(
      !seen.has(row.number) &&
        row.url === `https://github.com/${repositoryName}/pull/${row.number}`,
    );
    seen.add(row.number);
  }
}

function previewRows(raw: unknown, repositoryName: string) {
  const window = list.parse(raw);
  validateWindow(window, repositoryName);
  const { nodes, pageInfo } = window;
  const rows = nodes.map((row) => {
    const c = rollup(row);
    if (c) histogram(c);
    return {
      number: row.number,
      headSha: row.headRefOid,
      title: row.title,
      url: row.url,
      author: row.author?.login ?? null,
      isDraft: row.isDraft,
      updatedAt: Date.parse(row.updatedAt),
      ci:
        c?.totalCount === 0
          ? { state: 'confirmed', value: 'none' }
          : { state: 'unconfirmed' },
    };
  });
  rows.sort(
    (a, b) => Math.floor(b.updatedAt / 1000) - Math.floor(a.updatedAt / 1000),
  );
  return { rows, hasMore: pageInfo.hasNextPage };
}

const countFields = `totalCount checkRunCountsByState {state count} statusContextCountsByState {state count}`;
function fields(cursor?: string | null) {
  const contexts =
    cursor === undefined
      ? `contexts {${countFields}}`
      : `contexts(first:100, after:${JSON.stringify(cursor)}) {
    ${countFields} pageInfo {hasNextPage endCursor}
    nodes { __typename
      ... on StatusContext {id context createdAt state}
      ... on CheckRun {id name status conclusion startedAt completedAt detailsUrl checkSuite {workflowRun {workflow {name}}}}
    }
  }`;
  return `number state headRefOid commits(last:1) {nodes {commit {oid statusCheckRollup {${contexts}}}}}`;
}

class IncompleteChecks extends Error {}
class QueryTimeout extends Error {}
class ScopeChanged extends Error {}

function* checkPages(
  first: z.infer<typeof pr>,
): Generator<string, GitHubCheckRollupEntry[], z.infer<typeof pr>> {
  let row = first;
  const entries: GitHubCheckRollupEntry[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  const actual = [
    new Map<string, number>(),
    new Map<string, number>(),
  ] as const;
  let baseline: ReturnType<typeof histogram> | undefined;
  for (;;) {
    requireValid(
      row.number === first.number && row.headRefOid === first.headRefOid,
    );
    const contexts = rollup(row);
    if (!contexts) throw new IncompleteChecks();
    const c = page.parse(contexts);
    const expected = histogram(c);
    const { hasNextPage, endCursor } = c.pageInfo;
    for (const item of c.nodes) {
      requireValid(!ids.has(item.id));
      ids.add(item.id);
      const status = item.__typename === 'StatusContext';
      if (!status) {
        requireValid(
          (item.status === 'COMPLETED') === (item.conclusion !== null),
        );
      }
      const key = status ? item.state : (item.conclusion ?? item.status);
      const counts = actual[status ? 1 : 0];
      counts.set(key, (counts.get(key) ?? 0) + 1);
      entries.push(
        status
          ? item
          : {
              ...item,
              workflowName: item.checkSuite?.workflowRun?.workflow?.name,
            },
      );
    }
    requireValid(c.nodes.length <= c.totalCount);
    // Both histograms include every context, so equality also pins totalCount.
    baseline ??= expected;
    const consistent = isDeepStrictEqual(expected, baseline);
    if (!hasNextPage) {
      requireValid(ids.size === c.totalCount);
      if (!consistent || !isDeepStrictEqual(actual, baseline))
        throw new IncompleteChecks();
      return entries;
    }
    requireValid(
      c.nodes.length > 0 &&
        endCursor !== null &&
        !cursors.has(endCursor) &&
        ids.size < c.totalCount,
    );
    if (!consistent) throw new IncompleteChecks();
    cursors.add(endCursor);
    row = yield endCursor;
  }
}

export async function fetchManagedGitHubGraphQL(
  raw: unknown,
  repo: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const request = requestSchema.parse(raw);
  const [, owner, name] = repo.split('/');
  const slug = `${owner}/${name}`.toLowerCase();
  const verified = request.operation === 'listVerified';
  let observed: z.infer<typeof envelope>['data']['repository'] | undefined;
  const ghBinary = resolveGhBinary(env, cwd);
  const deadline = performance.now() + 10_000;
  async function query(selection: string) {
    const graphql = `query {repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) {id nameWithOwner visibility ${selection}}}`;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new IncompleteChecks();
    const signal = AbortSignal.timeout(remaining);
    let stdout: string;
    try {
      ({ stdout } = await exec(
        ghBinary,
        [
          'api',
          'graphql',
          '--hostname',
          'github.com',
          '-f',
          `query=${graphql}`,
        ],
        {
          cwd,
          env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
          signal,
          killSignal: 'SIGKILL',
          maxBuffer: 2 * 1024 * 1024,
        },
      ));
    } catch (error) {
      if (
        signal.aborted &&
        error instanceof Error &&
        error.name === 'AbortError'
      )
        throw new QueryTimeout();
      throw error;
    }
    const result = envelope.parse(JSON.parse(stdout)).data.repository;
    if (verified) {
      requireValid(result.nameWithOwner.toLowerCase() === slug);
      // A replacement or visibility change must survive rejection of the page.
      observed = result;
    }
    return result;
  }

  const detail = request.operation === 'previewChecks';
  if (detail && request.repositoryName.toLowerCase() !== slug)
    return previewScopeChanged;
  const single = (n: number, cursor: string | null) =>
    `pullRequest(number:${n}) {${fields(cursor)}}`;
  const selection = detail
    ? single(request.number, null)
    : `pullRequests(first:30,states:[OPEN],orderBy:{field:CREATED_AT,direction:DESC}) {
        totalCount pageInfo {hasNextPage} nodes {title url author {login} isDraft updatedAt
        ${verified ? 'headRefName baseRefName mergeable reviewDecision' : ''} ${fields(verified ? null : undefined)}}
      }`;
  try {
    const {
      id: repositoryId,
      nameWithOwner: repositoryName,
      visibility,
      pullRequests,
      pullRequest,
    } = await query(selection);
    const proof = {
      protocolVersion: 1,
      repositoryId,
      repositoryName,
      visibility,
    };
    function checks(row: z.infer<typeof pr>) {
      const pages = checkPages(row);
      let step = pages.next();
      return async () => {
        while (!step.done) {
          const page = await query(single(row.number, step.value));
          if (
            detail &&
            (page.id !== repositoryId ||
              page.nameWithOwner !== repositoryName ||
              page.visibility !== 'PUBLIC' ||
              page.nameWithOwner.toLowerCase() !== slug)
          ) {
            throw new ScopeChanged();
          }
          requireValid(
            page.id === repositoryId &&
              page.nameWithOwner === repositoryName &&
              page.visibility === visibility,
          );
          step = pages.next(pr.parse(page.pullRequest));
        }
        return step.value;
      };
    }
    if (!verified) {
      if (
        visibility !== 'PUBLIC' ||
        repositoryName.toLowerCase() !== slug ||
        (detail &&
          (repositoryId !== request.repositoryId ||
            repositoryName !== request.repositoryName))
      ) {
        return previewScopeChanged;
      }
    }
    if (detail) {
      const row = pr.parse(pullRequest);
      requireValid(
        row.number === request.number && row.headRefOid === request.headSha,
      );
      const finish = checks(row);
      const value = aggregateChecks(await finish());
      if (performance.now() >= deadline) throw new IncompleteChecks();
      return {
        ...proof,
        kind: 'previewChecks',
        number: row.number,
        headSha: row.headRefOid,
        ci: { state: 'confirmed', value },
      };
    }
    if (!verified) {
      const result = previewRows(pullRequests, repositoryName);
      requireValid(performance.now() < deadline);
      return { ...proof, kind: 'preview', ...result };
    }
    const window = verifiedList.parse(pullRequests);
    validateWindow(window, repositoryName);
    // Reject malformed first pages before a continuation timeout can mask them.
    const pending = window.nodes.map((row) => ({
      row,
      finish: rollup(row) ? checks(row) : undefined,
    }));
    const rows = [];
    for (const { row, finish } of pending) {
      const statusCheckRollup = finish ? await finish() : [];
      const { commits: _commits, ...columns } = row;
      rows.push({ ...columns, statusCheckRollup });
    }
    const mapped = parseGhPrList(JSON.stringify(rows));
    requireValid(mapped.length === rows.length && performance.now() < deadline);
    return {
      ...proof,
      kind: 'ok',
      pullRequests: mapped,
      limit: 30,
      truncated: mapped.length >= 30,
    };
  } catch (error) {
    if (detail && error instanceof ScopeChanged) return previewScopeChanged;
    if (
      detail &&
      (error instanceof IncompleteChecks || error instanceof QueryTimeout)
    )
      return { protocolVersion: 1, kind: 'previewIncomplete' };
    if (observed) {
      const {
        id: repositoryId,
        nameWithOwner: repositoryName,
        visibility,
      } = observed;
      return {
        protocolVersion: 1,
        kind:
          error instanceof QueryTimeout && visibility === 'PUBLIC'
            ? 'listTimeout'
            : 'listUnavailable',
        repositoryId,
        repositoryName,
        visibility,
      };
    }
    if (verified && error instanceof QueryTimeout)
      return { protocolVersion: 1, kind: 'listTimeout' };
    throw error;
  }
}
