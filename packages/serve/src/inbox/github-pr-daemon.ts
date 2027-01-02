/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import type { GitHubPrExecutorDeps } from './github-pr-executor.js';
import { repositoryKey } from './github-pr-ingress.js';
import { dockerPrIsolation, commitOid } from './github-pr-isolation.js';
import { createPrQuery } from './github-pr-query.js';
import { checkReview } from './github-pr-review.js';
import { startGitHubPrService } from './github-pr-service.js';
import { PrTaskFailure } from './github-pr-store.js';

const operatorSchema = z.strictObject({
  secret: z.string().min(32).regex(/\S/),
  image: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  bundleDir: z.string().startsWith('/'),
  maxRequests: z.int().positive().default(32),
  maxTokens: z.int().positive().default(500_000),
  flashCatalog: z.record(
    z.string(),
    z.strictObject({
      model: z.string().min(1),
      upstream: z.string().url().startsWith('https://'),
      apiKey: z.string().min(1),
    }),
  ),
});

export async function readPrOperator(home: string) {
  const handle = await open(
    join(home, 'github-pr-operator.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      stat.size > 65536
    )
      throw new Error('Invalid operator permissions');
    return operatorSchema.parse(JSON.parse(await handle.readFile('utf8')));
  } catch {
    throw new Error('Invalid private GitHub PR operator file');
  } finally {
    await handle.close();
  }
}

const view = z.object({
  number: z.int(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  headRefOid: commitOid,
  url: z.string(),
  baseRefName: z.string(),
  baseRefOid: z.string(),
});
const exec = promisify(execFile);
export async function readPrState(
  { host, repo, number }: { host: string; repo: string; number: number },
  signal: AbortSignal,
  env: Readonly<NodeJS.ProcessEnv>,
) {
  if (
    host !== 'github.com' ||
    !repositoryKey.safeParse(`${host}/${repo}`).success ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    throw new Error('Invalid PR identity');
  const url = `https://github.com/${repo}/pull/${number}`;
  const { stdout } = await exec(
    'gh',
    [
      'pr',
      'view',
      url,
      '--json',
      'number,url,state,headRefOid,baseRefName,baseRefOid',
    ],
    {
      cwd: getGlobalQwenDirLite(env),
      env,
      signal,
      timeout: 10000,
      maxBuffer: 16384,
    },
  );
  const result = view.parse(JSON.parse(stdout));
  if (
    result.number !== number ||
    result.url.toLowerCase() !== url.toLowerCase()
  )
    throw new Error('PR identity mismatch');
  return {
    state: ({ OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const)[
      result.state
    ],
    headSha: result.headRefOid,
    baseRefName: result.baseRefName,
    baseRefOid: result.baseRefOid,
  };
}

type ActionRequest = Parameters<
  Parameters<typeof dockerPrIsolation>[0]['verifyAction']
>[0];
export async function saveReviewReceipt(
  request: ActionRequest,
  read: (
    identity: Parameters<typeof readPrState>[0],
  ) => ReturnType<typeof readPrState>,
  signal: AbortSignal,
  reportDir: string,
  ownsSession: (id: string) => boolean,
) {
  const { sessionId, repository, prNumber, review } = request;
  const receipt = checkReview(request, review.report, review.patch);
  if (review.patchSha256 !== receipt.patchSha256)
    throw new PrTaskFailure('invalid_report');
  const id = z.uuid().parse(sessionId);
  const current = await read({
    host: 'github.com',
    repo: repository.slice('github.com/'.length),
    number: prNumber,
  });
  if (
    current.state !== 'open' ||
    current.headSha !== request.headSha ||
    current.baseRefName !== request.baseRefName
  )
    throw new Error('Stale PR action evidence');
  await mkdir(reportDir, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  if (!ownsSession(id)) throw new Error('PR session no longer current');
  await writeFile(join(reportDir, `${id}.json`), JSON.stringify(receipt), {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
}

function enabledSettings(raw: unknown) {
  const settings = z
    .object({
      githubPrTasks: z
        .object({ enabled: z.boolean().optional() })
        .passthrough()
        .optional(),
    })
    .parse(raw).githubPrTasks as GitHubPrExecutorDeps['settings'] | undefined;
  if (!settings?.enabled) return;
  if (settings.actions?.['verify-pr']?.enabled === true)
    throw new Error('verify-pr is unavailable');
  return settings;
}

export async function readPrWebhookSecret(
  raw: unknown,
  env: Readonly<NodeJS.ProcessEnv>,
) {
  if (!enabledSettings(raw)) return;
  return (await readPrOperator(getGlobalQwenDirLite(env))).secret;
}

export async function startPrDaemon(
  raw: unknown,
  workspaceRegistry: GitHubPrExecutorDeps['workspaceRegistry'],
  env: Readonly<NodeJS.ProcessEnv>,
) {
  const settings = enabledSettings(raw);
  if (!settings) return;
  const home = getGlobalQwenDirLite(env);
  const operator = await readPrOperator(home);
  const flashCatalog = new Map(
    Object.entries(operator.flashCatalog).map(([id, route]) => [
      id,
      { ...route, upstream: new URL(route.upstream) },
    ]),
  );
  const reviewModel = settings.actions?.review?.modelServiceId;
  if (
    typeof reviewModel === 'string' &&
    reviewModel.length > 0 &&
    !flashCatalog.has(reviewModel)
  )
    throw new Error('Unavailable PR Flash route');
  const controller = new AbortController();
  const { signal } = controller;
  const read = (identity: Parameters<typeof readPrState>[0]) =>
    readPrState(identity, signal, env);
  const service = await startGitHubPrService({
    settings,
    workspaceRegistry,
    secret: operator.secret,
    file: join(home, 'github-pr-tasks.json'),
    read,
    ...dockerPrIsolation({
      readRevision: ({ repository, prNumber }, taskSignal) =>
        readPrState(
          {
            host: 'github.com',
            repo: repository.slice('github.com/'.length),
            number: prNumber,
          },
          AbortSignal.any([signal, taskSignal]),
          env,
        ),
      image: operator.image,
      bundleDir: operator.bundleDir,
      usageDir: join(home, 'github-pr-usage'),
      maxRequests: operator.maxRequests,
      maxTokens: operator.maxTokens,
      flashCatalog,
      budgetError: (code) => new PrTaskFailure(code),
      verifyAction: async (request) =>
        saveReviewReceipt(
          request,
          read,
          signal,
          join(home, 'github-pr-reports'),
          service!.ownsSession,
        ),
    }),
  });
  if (!service) return;
  let polling = false;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const seen = new Set<string>();
      for (const {
        state,
        reason,
        payload: { repository, prNumber },
      } of service.snapshot().tasks) {
        if (signal.aborted) return;
        const guardBlocked = state === 'blocked' && reason === 'guard';
        if (state !== 'queued' && state !== 'running' && !guardBlocked)
          continue;
        const key = `${repository}#${prNumber}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await service
          .poll({
            host: 'github.com',
            repo: repository.slice('github.com/'.length),
            number: prNumber,
          })
          .catch(() => undefined);
      }
    } finally {
      polling = false;
    }
  }, 60000);
  timer.unref();
  return {
    query: createPrQuery(
      workspaceRegistry,
      service,
      join(home, 'github-pr-reports'),
      join(home, 'github-pr-usage'),
    ),
    webhook: service.webhook,
    secret: service.secret,
    async dispose() {
      clearInterval(timer);
      controller.abort();
      await service.dispose();
    },
  };
}
