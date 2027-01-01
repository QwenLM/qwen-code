/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { pinPrGeneration } from './github-pr-generation.js';
import { prFailureCode, type GitHubPrRecord } from './github-pr-store.js';

const count = z.int().nonnegative();
const tokens = z.object({
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cachedTokens: count.nullable(),
  totalTokens: count.nullable(),
});
const record = z.object({
  request: tokens,
  usage: tokens.extend({ requests: count, unknownRequests: count }),
  maxRequests: z.int().positive().optional(),
  maxTokens: z.int().positive().optional(),
  elapsedMs: count.optional(),
});

function ownerOnly(stat: { uid: number; mode: number }) {
  return (
    process.platform === 'win32' ||
    (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0)
  );
}

async function readPrivate(dir: string, name: string, limit: number) {
  const parent = await lstat(dir);
  if (!parent.isDirectory() || !ownerOnly(parent)) return;
  const handle = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !ownerOnly(stat) || stat.size > limit) return;
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

export function createPrQuery(
  registry: Pick<WorkspaceRegistry, 'getEntryByWorkspaceId'>,
  service: {
    snapshot(): { tasks: readonly GitHubPrRecord[]; stopped: boolean };
    workspaceFor(repository: string): string | undefined;
  },
  dir: string,
  usageDir: string,
) {
  function active(id: string) {
    const entry = registry.getEntryByWorkspaceId(id);
    const generation = entry?.current;
    const runtime = generation?.runtime;
    if (
      !entry ||
      entry.internal ||
      entry.state !== 'active' ||
      entry.workspaceId !== id ||
      !generation ||
      generation.guard.closed ||
      runtime?.trusted !== true ||
      runtime.workspaceId !== id ||
      runtime.workspaceCwd !== entry.workspaceCwd ||
      runtime.routeFileSystemFactory?.sshWorkspace ||
      (runtime.provenance && runtime.provenance !== 'existing')
    )
      return;
    return generation;
  }
  function list(id: string) {
    if (!id || !active(id)) return;
    const { tasks, stopped } = service.snapshot();
    if (stopped) return;
    return tasks
      .filter(
        ({ payload: p }) =>
          p.action === 'review' &&
          p.workspaceId === id &&
          service.workspaceFor(p.repository) === id,
      )
      .map(
        ({
          payload: { repository, prNumber, headSha, action, workspaceId },
          taskId,
          modelServiceId,
          state,
          sessionId,
          failureCode,
        }) => ({
          failureCode:
            state === 'failed'
              ? prFailureCode.safeParse(failureCode).data
              : undefined,
          repository,
          prNumber,
          headSha,
          action,
          workspaceId,
          taskId,
          modelServiceId,
          state,
          sessionId,
        }),
      );
  }
  async function evidence(
    id: string,
    taskId: string,
    kind: 'report' | 'usage',
  ) {
    const generation = active(id);
    const lookup = () => list(id)?.find((t) => t.taskId === taskId);
    const task = lookup();
    if (
      !generation ||
      !task?.sessionId ||
      !z.uuid().safeParse(task.sessionId).success ||
      (kind === 'report' && task.state !== 'succeeded')
    )
      return;
    const sameGeneration = pinPrGeneration(generation);
    const data = await (
      kind === 'report'
        ? readPrivate(dir, `${task.sessionId}.json`, 8 * 1024 * 1024)
        : readPrivate(usageDir, `${task.sessionId}.jsonl`, 1024 * 1024)
    ).catch(() => undefined);
    if (!data || !sameGeneration(active(id))) return;
    const current = lookup();
    if (
      !current ||
      current.sessionId !== task.sessionId ||
      current.repository !== task.repository ||
      current.prNumber !== task.prNumber ||
      current.headSha !== task.headSha ||
      current.modelServiceId !== task.modelServiceId ||
      (kind === 'report' && current.state !== 'succeeded')
    )
      return;
    return { task, data };
  }
  async function report(id: string, taskId: string) {
    const result = await evidence(id, taskId, 'report');
    if (!result) return;
    const { task, data } = result;
    const receipt = z
      .object({
        checked: z.literal(true),
        sessionId: z.literal(task.sessionId!),
        repository: z.literal(task.repository),
        prNumber: z.literal(task.prNumber),
        action: z.literal('review'),
        headSha: z.literal(task.headSha),
        modelServiceId: z.literal(task.modelServiceId),
        baseSha: z.string().regex(/^[a-f0-9]{40}$/),
        report: z.string().max(1048576).regex(/\S/),
        reportSha256: z.string(),
      })
      .parse(JSON.parse(data));
    if (
      createHash('sha256').update(receipt.report).digest('hex') ===
      receipt.reportSha256
    )
      return receipt.report;
    return;
  }
  async function usage(id: string, taskId: string) {
    const data = (await evidence(id, taskId, 'usage'))?.data;
    if (!data?.endsWith('\n')) return;
    const records = data
      .trimEnd()
      .split('\n')
      .map((line) => record.parse(JSON.parse(line)));
    if (
      records.some(
        (r, i) => r.usage.requests !== i + 1 || r.usage.unknownRequests > i + 1,
      )
    )
      return;
    const {
      usage: summary,
      maxRequests,
      maxTokens,
      elapsedMs,
    } = records[records.length - 1]!;
    return {
      summary,
      maxRequests,
      maxTokens,
      elapsedMs,
      requests: records.map((r) => r.request),
    };
  }
  return { list, report, usage };
}
