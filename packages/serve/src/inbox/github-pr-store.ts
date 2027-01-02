/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { openNoFollowRegularFileForRead } from '../no-follow-open.js';
import { GITHUB_PR_TASK_ACTIONS, normalizeGitHubPrTask } from './events.js';

export const MAX_TASKS = 512;
export const MAX_CLOSED = 1024;
const MAX_BYTES = 8 * 1024 * 1024;
const TEMP_FILE_MIN_AGE_MS = 60_000;
const tempFileId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
  dispatched: z.boolean().optional(),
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

function assertPrivateLedgerFile(stat: Stats) {
  // An atomic replacement may unlink the already-opened inode (nlink 0).
  if (
    !stat.isFile() ||
    stat.nlink > 1 ||
    (process.platform !== 'win32' &&
      (Boolean(stat.mode & 0o077) || stat.uid !== process.getuid?.()))
  )
    throw new Error('Invalid GitHub PR ledger');
}

export async function sweepGitHubPrTempFiles(file: string): Promise<number> {
  const dir = dirname(file);
  const prefix = `${basename(file)}.`;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  const now = Date.now();
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.startsWith(prefix) ||
      !entry.name.endsWith('.tmp')
    )
      continue;
    const id = entry.name.slice(prefix.length, -'.tmp'.length);
    if (!tempFileId.test(id)) continue;
    const temp = join(dir, entry.name);
    try {
      const stats = await lstat(temp);
      if (!stats.isFile() || now - stats.mtimeMs < TEMP_FILE_MIN_AGE_MS)
        continue;
      await unlink(temp);
      removed++;
    } catch {
      // Best-effort cleanup can race with a temp file disappearing.
    }
  }
  return removed;
}

export async function loadGitHubPrLedger(
  file: string,
): Promise<GitHubPrLedger> {
  const opened = await openNoFollowRegularFileForRead(file);
  if (!opened.ok) {
    if (opened.kind === 'missing')
      return { version: 1, tasks: [], closed: [], deliveries: [] };
    throw new Error('Invalid GitHub PR ledger');
  }
  const { handle, stat } = opened;
  try {
    if (stat.size > MAX_BYTES) throw new Error('Oversized GitHub PR ledger');
    assertPrivateLedgerFile(stat);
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
