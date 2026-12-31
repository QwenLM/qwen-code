/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getCronFilePath,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { selectWorktreeSnapshot } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { writeRuntimeStatus } from '@qwen-code/qwen-code-core/utils/runtimeStatus.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createWorkspaceRegistry } from '../../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../../workspace-runtime-storage.js';
import { SessionArchiveCoordinator } from '../session-archive.js';
import {
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
} from '../worktree-orphan-cleanup.js';
import {
  sweepWorktreeRetentionOnce,
  type RetentionFailureBackoff,
} from '../worktree-retention.js';
import {
  makeRetainedSession,
  type RetentionTestRuntime,
} from '../../support/test-utils/worktree-session-retention-fixtures.js';

export function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
    stdio: 'pipe',
  }).trim();
}

export function snapshotFiles(directory: string, sessionId: string): string[] {
  return fs
    .readdirSync(directory)
    .filter(
      (file) =>
        file.startsWith(`${sessionId}.`) &&
        file.includes('.worktree-snapshot.'),
    )
    .sort();
}

export async function writeOwnerRuntimeStatus(
  target: RetentionTestRuntime,
  sessionId: string,
  worktreePath: string,
  pid?: number,
): Promise<void> {
  await writeRuntimeStatus(
    path.join(
      target.runtime.sessionRuntimeBaseDir,
      'projects',
      'owner-probe',
      'chats',
      `${sessionId}.runtime.json`,
    ),
    {
      sessionId,
      workDir: worktreePath,
      qwenVersion: null,
      ...(pid === undefined ? {} : { pid }),
    },
  );
}

export function writeUnverifiableOwnerRecord(
  target: RetentionTestRuntime,
  sessionId: string,
  worktreePath: string,
  statusPath = new Storage(
    worktreePath,
    target.runtime.sessionRuntimeBaseDir,
  ).getRuntimeStatusPath(sessionId),
): void {
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  fs.writeFileSync(
    statusPath,
    JSON.stringify({
      schema_version: 1,
      pid: process.pid,
      proc_start: null,
      pid_ns: null,
      session_id: sessionId,
      work_dir: worktreePath,
      hostname: 'unverifiable-owner.invalid',
      started_at: Date.now() / 1000,
      qwen_version: null,
    }),
  );
}

export async function writeScheduledTaskFile(
  target: RetentionTestRuntime,
  contents: readonly DurableCronTask[] | string,
): Promise<string> {
  return runWithWorkspaceRuntimeStorage(target.runtime, () => {
    const filePath = getCronFilePath(target.repo);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      typeof contents === 'string' ? contents : JSON.stringify(contents),
    );
    return filePath;
  });
}

export function persistentTask(
  sessionId: string | undefined,
  enabled = true,
): DurableCronTask {
  return {
    id: `retention-${sessionId ?? 'unbound'}`,
    cron: '0 0 * * *',
    prompt: 'retention fixture; do not execute',
    recurring: true,
    createdAt: 0,
    lastFiredAt: null,
    enabled,
    sessionMode: 'persistent',
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

export async function historicalRemovalWithoutBinding(
  target: RetentionTestRuntime,
  slug: string,
) {
  const session = await makeRetainedSession(target, {
    slug,
    dirty: true,
    activity: '2026-01-01T00:00:00.000Z',
  });
  const plan = await preclassifyWorktreeCleanup(
    target.service,
    session.id,
    target.repo,
  );
  if (!plan) throw new Error('Missing historical fixture ownership');
  const outcome = await executeWorktreeCleanup(plan, {
    requireSnapshot: true,
  });
  if (!outcome.removed || !outcome.snapshot) {
    throw new Error('Historical fixture did not complete capture and removal');
  }
  const archiveKey = path.basename(outcome.snapshot.snapshotPath);
  expect(
    await selectWorktreeSnapshot({
      directory: path.dirname(session.sidecarPath),
      sessionId: session.id,
      slug: session.sidecar.slug,
      archiveKey,
    }),
  ).toBeDefined();
  return { session, archiveKey };
}

export function setupWorktreeRetentionFixture(options?: {
  onBeforeEach?: () => void;
  onState?: (state: {
    root: string;
    coordinator: SessionArchiveCoordinator;
  }) => void;
}) {
  let root = '';
  let coordinator!: SessionArchiveCoordinator;

  beforeEach(() => {
    options?.onBeforeEach?.();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-worktree-retention-'));
    coordinator = new SessionArchiveCoordinator();
    options?.onState?.({ root, coordinator });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function sweep(
    runtime: RetentionTestRuntime,
    registry = createWorkspaceRegistry([runtime.runtime]),
    failureBackoff?: Map<string, RetentionFailureBackoff>,
  ) {
    return runWithWorkspaceRuntimeStorage(runtime.runtime, () =>
      sweepWorktreeRetentionOnce(
        runtime.runtime,
        registry,
        coordinator,
        () => true,
        failureBackoff,
      ),
    );
  }

  return { sweep };
}
