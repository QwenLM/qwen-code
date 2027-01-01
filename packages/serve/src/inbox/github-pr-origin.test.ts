/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WorkspaceEntry } from '../workspace-registry.js';
import { normalizeGitHubPrTask } from './events.js';
import { createGitHubPrExecutor } from './github-pr-executor.js';

const repository = 'github.com/team/repo';
const modelServiceId = 'fixture(openai)';

it.skipIf(process.platform === 'win32')(
  'reads the configured origin instead of an insteadOf rewrite',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-origin-'));
    try {
      const repo = join(root, 'repo');
      const runtimeDir = join(root, 'runtime');
      await mkdir(repo);
      await mkdir(runtimeDir);
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: repo,
          encoding: 'utf8',
          env: { ...process.env, HOME: root },
        }).trim();
      git('init', '--template=', '-q');
      git('config', 'remote.origin.url', 'https://mirror.example/team/repo');
      git(
        'config',
        'url.https://github.com/team/repo.insteadOf',
        'https://mirror.example/team/repo',
      );
      expect(git('remote', 'get-url', '--all', 'origin')).toBe(
        'https://github.com/team/repo',
      );
      const task = {
        ...normalizeGitHubPrTask({
          kind: 'pr_push',
          repository,
          prNumber: 7,
          headSha: 'b'.repeat(40),
          action: 'review',
          deliveryId: 'delivery',
          workspaceId: 'secondary',
        }),
        taskId: 'task-1',
        modelServiceId,
      };
      const runtime = {
        workspaceId: 'secondary',
        workspaceCwd: repo,
        primary: false,
        trusted: true,
        sessionRuntimeBaseDir: runtimeDir,
        env: {
          mode: 'runtime-overlay',
          overlayKeys: [],
          effectiveEnv: { PATH: process.env['PATH'], HOME: root },
        },
        bridge: {},
      };
      const entry = {
        workspaceId: 'secondary',
        workspaceCwd: repo,
        state: 'active',
        internal: false,
        current: {
          generationId: 1,
          policyRevision: 'boot',
          runtime,
          guard: { closed: false },
        },
      };
      let reached = false;
      const executor = createGitHubPrExecutor({
        workspaceRegistry: {
          getEntryByWorkspaceId: (id: string) =>
            id === 'secondary'
              ? (entry as unknown as WorkspaceEntry)
              : undefined,
        },
        settings: {
          enabled: true,
          actions: { review: { enabled: true, modelServiceId } },
          repositories: { [repository]: 'secondary' },
        },
        isEnabledFlash: () => true,
        prepareIsolation: async () => {
          reached = true;
          throw new Error('REACHED_ISOLATION');
        },
      });
      await expect(
        executor.run(task, new AbortController().signal, async () => {}),
      ).rejects.toThrow('PR workspace origin mismatch');
      expect(reached).toBe(false);

      for (const origin of [
        'git@github.com:team/repo.git',
        'ssh://git@github.com:22/team/repo.git',
        'git@github.com:/team/repo.git',
      ]) {
        git('config', 'remote.origin.url', origin);
        reached = false;
        await expect(
          executor.run(task, new AbortController().signal, async () => {}),
        ).rejects.toThrow('REACHED_ISOLATION');
        expect(reached).toBe(true);
      }

      git('config', 'remote.origin.url', 'git@github.com:team/repo.git');
      git(
        'config',
        '--global',
        'remote.origin.url',
        'https://github.com/other/repo.git',
      );
      reached = false;
      await expect(
        executor.run(task, new AbortController().signal, async () => {}),
      ).rejects.toThrow('REACHED_ISOLATION');
      expect(reached).toBe(true);

      git('config', '--local', '--unset-all', 'remote.origin.url');
      git(
        'config',
        '--global',
        'remote.origin.url',
        'git@github.com:team/repo.git',
      );
      reached = false;
      await expect(
        executor.run(task, new AbortController().signal, async () => {}),
      ).rejects.toThrow('Cannot confirm PR workspace origin');
      expect(reached).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
