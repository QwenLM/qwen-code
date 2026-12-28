/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  writeWorktreeSession,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  withWorkspaceSnapshotConsumerMutation,
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';

let root: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], HOME: os.homedir() },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

describe('detached snapshot anchor creation failures', () => {
  it.skipIf(process.platform === 'win32')(
    'does not destroy a checkout when its unreachable base cannot be anchored',
    async () => {
      root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-anchor-write-failure-'),
      );
      const target = makeRetentionRepo(root, 'primary');
      fs.writeFileSync(
        path.join(target.repo, 'unreachable-base.txt'),
        'base\n',
      );
      git(target.repo, 'add', '.');
      git(target.repo, 'commit', '-qm', 'unreachable base', '--no-verify');
      const id = randomUUID();
      const worktreePath = path.join(
        target.repo,
        '.qwen',
        'worktrees',
        'unreachable-anchor',
      );
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      git(target.repo, 'worktree', 'add', '--detach', worktreePath);
      await createWorktreeSessionMarkerExclusive(worktreePath, id);
      const baseCommit = git(worktreePath, 'rev-parse', 'HEAD');
      const sidecar: WorktreeSession = {
        slug: 'unreachable-anchor',
        worktreePath,
        worktreeBranch: '',
        originalCwd: target.repo,
        workspaceCwd: target.repo,
        originalBranch: 'main',
        originalHeadCommit: baseCommit,
        worktreeBase: baseCommit,
      };
      const sidecarPath = target.service.getWorktreeSessionPathForArchiveState(
        id,
        'active',
      );
      await writeWorktreeSession(sidecarPath, sidecar);
      fs.writeFileSync(
        path.join(worktreePath, 'tracked.txt'),
        'edited for snapshot\n',
      );
      fs.chmodSync(path.join(worktreePath, 'tracked.txt'), 0o755);
      fs.writeFileSync(
        path.join(worktreePath, 'untracked.bin'),
        Buffer.from([0, 1, 2, 255]),
      );
      fs.rmSync(path.join(worktreePath, 'delete-me.txt'));
      const activity = new Date().toISOString();
      fs.writeFileSync(
        path.join(path.dirname(sidecarPath), `${id}.jsonl`),
        `${JSON.stringify({
          version: 1,
          sessionId: id,
          uuid: randomUUID(),
          parentUuid: null,
          type: 'user',
          role: 'user',
          timestamp: activity,
          cwd: worktreePath,
          content: 'detached anchor failure fixture',
        })}\n`,
      );
      await target.service.setLastUserPromptAt(id, activity);
      const session = { id, worktreePath, sidecarPath };
      git(target.repo, 'reset', '--hard', 'HEAD~1');
      const registry = createWorkspaceRegistry([target.runtime]);
      const coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
        withWorkspaceSnapshotConsumers(registry, repoDir, operation),
      );
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        target.runtime,
        undefined,
        () => undefined,
      );
      const control = path.join(root, 'control');
      const bin = path.join(root, 'bin');
      fs.mkdirSync(control, { recursive: true });
      fs.mkdirSync(bin, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == "update-ref" ]]; then
    ref=false
    for candidate in "$@"; do
      [[ "$candidate" == refs/qwen-worktree-snapshots/* ]] && ref=true
    done
    if [[ "$ref" == true && ! -f ${JSON.stringify(path.join(control, 'attempted'))} ]]; then
      : > ${JSON.stringify(path.join(control, 'attempted'))}
      echo "forced detached anchor write failure" >&2
      exit 73
    fi
    break
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );
      const originalPath = process.env['PATH'];
      try {
        process.env['PATH'] = `${bin}${path.delimiter}${originalPath ?? ''}`;
        const pruneModule = await import(
          '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js'
        );
        const anchorSpy = vi.spyOn(pruneModule, 'anchorDetachedSnapshotCommit');
        const result = await runWithWorkspaceRuntimeStorage(
          target.runtime,
          () =>
            deleteDaemonSessions({
              sessionIds: [session.id],
              service: createWorkspaceRuntimeSessionService(target.runtime),
              bridge: {
                closeSession: async () => {},
                deleteSessionAttachments: async () => {},
                getSessionSummary: target.runtime.bridge.getSessionSummary,
              },
              coordinator,
              runtimeWorkspaceCwd: target.repo,
            }),
        );
        expect(result.errors).toEqual([]);
        expect(result.removed).toEqual([session.id]);

        expect(anchorSpy).toHaveBeenCalled();
        expect(fs.existsSync(path.join(control, 'attempted'))).toBe(true);
        expect(fs.existsSync(session.worktreePath)).toBe(true);
        expect(
          fs.readFileSync(
            path.join(session.worktreePath, 'tracked.txt'),
            'utf8',
          ),
        ).toContain('edited for snapshot');
        expect(
          fs
            .readdirSync(path.dirname(session.sidecarPath))
            .filter(
              (name) =>
                name.startsWith(`${session.id}.`) &&
                name.includes('.worktree-snapshot.'),
            ),
        ).toHaveLength(2);
      } finally {
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
      }
    },
  );
});
