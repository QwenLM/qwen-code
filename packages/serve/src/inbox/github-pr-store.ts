/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { GITHUB_PR_TASK_ACTIONS, normalizeGitHubPrTask } from './events.js';

export const MAX_TASKS = 512;
export const MAX_CLOSED = 1024;
const MAX_BYTES = 8 * 1024 * 1024;
const id = z.string().trim().min(1).max(512);
export const prFailureCode = z.enum([
  'token_budget_exceeded',
  'request_budget_exceeded',
  'usage_unknown',
  'container_start_timeout',
  'model_unavailable',
  'invalid_report',
]);

export class PrTaskFailure extends Error {
  constructor(
    readonly code: z.infer<typeof prFailureCode>,
    message: string = code,
  ) {
    super(message);
  }
}

const record = z.object({
  failureCode: prFailureCode.optional(),
  kind: z.literal('pr_push'),
  payload: z.object({
    repository: id,
    prNumber: z.int().positive(),
    action: z.enum(GITHUB_PR_TASK_ACTIONS),
    headSha: id,
    deliveryId: id,
    workspaceId: id,
  }),
  taskKey: z.string(),
  taskId: z.uuid(),
  modelServiceId: id,
  sessionId: id.optional(),
  state: z.enum([
    'queued',
    'running',
    'cancel_requested',
    'succeeded',
    'failed',
    'blocked',
    'superseded',
    'canceled',
  ]),
  reason: z
    .enum(['closed', 'merged', 'new_head', 'restarted', 'guard', 'worker'])
    .optional(),
  previousOpen: z.boolean().optional(),
});
const ledger = z.object({
  version: z.literal(1),
  tasks: z.array(record).max(MAX_TASKS),
  closed: z
    .array(z.object({ key: z.string(), reason: z.enum(['closed', 'merged']) }))
    .max(MAX_CLOSED),
  deliveries: z.array(z.tuple([z.string(), id])).max(2048),
});
export type GitHubPrLedger = z.infer<typeof ledger>;
export type GitHubPrRecord = z.infer<typeof record>;

export async function loadGitHubPrLedger(
  file: string,
): Promise<GitHubPrLedger> {
  const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!handle) return { version: 1, tasks: [], closed: [], deliveries: [] };
  try {
    if ((await handle.stat()).size > MAX_BYTES)
      throw new Error('Oversized GitHub PR ledger');
    const parsed = ledger.safeParse(JSON.parse(await handle.readFile('utf8')));
    if (!parsed.success) throw new Error('Invalid GitHub PR ledger');
    const ids = new Set<string>();
    for (const task of parsed.data.tasks) {
      const normalized = normalizeGitHubPrTask({
        ...task.payload,
        kind: task.kind,
      });
      if (normalized.taskKey !== task.taskKey || ids.has(task.taskId))
        throw new Error('Invalid GitHub PR identity');
      ids.add(task.taskId);
      task.payload = normalized.payload;
    }
    return parsed.data;
  } finally {
    await handle.close();
  }
}

export async function saveGitHubPrLedger(
  file: string,
  data: string,
): Promise<void> {
  if (Buffer.byteLength(data) > MAX_BYTES)
    throw new Error('Oversized GitHub PR ledger');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
