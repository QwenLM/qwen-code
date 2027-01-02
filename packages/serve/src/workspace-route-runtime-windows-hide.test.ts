/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceRuntime } from './workspace-registry.js';
import { resolveSessionManagedGitCwd } from './workspace-route-runtime.js';
import { recordedExecFileCalls } from './__tests__/exec-file-recorder.js';
import {
  setupManagedWorktreeFixture,
  createManagedWorktreeSession,
} from './__tests__/managed-worktree-fixture.js';

// Record real Git probes across poll paths. Without windowsHide a detached
// daemon can open a console window for each probe on Windows (#17266).
vi.mock('node:child_process', () =>
  import('./__tests__/exec-file-recorder.js').then((m) =>
    m.createExecFileMockModule(),
  ),
);

describe('resolveSessionManagedGitCwd spawn options (worktree poll shape)', () => {
  let repo = '';
  let runtimeBase = '';
  const sessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    recordedExecFileCalls.length = 0;
    ({ repo, runtimeBase } = setupManagedWorktreeFixture());
  });

  afterEach(() => {
    // Skip teardown when the fixture failed: it cleans up after its own
    // failed setup, and these bindings were never assigned.
    if (repo === '' || runtimeBase === '') {
      return;
    }
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runtimeBase, { recursive: true, force: true });
  });

  it('hides the console window of every git spawn on the worktree-session poll path', async () => {
    const { worktree, runtime } = createManagedWorktreeSession(
      repo,
      runtimeBase,
      sessionId,
    );

    // The exact request shape the Web Shell sends for worktree sessions.
    const pollRequest = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(pollRequest, runtime)).toBe(
      fs.realpathSync(worktree),
    );

    // The prefixed --absolute-git-dir here comes from resolveGitOwnershipPath.
    const gitSpawns = recordedExecFileCalls.filter(
      (call) => call.file === 'git',
    );
    expect(gitSpawns.length).toBeGreaterThan(0);
    const argLists = gitSpawns
      .filter((call) => call.args[0] === '--no-optional-locks')
      .map((call) => call.args.slice(-2));
    expect(argLists).toContainEqual(['rev-parse', '--show-toplevel']);
    expect(argLists).toContainEqual(['rev-parse', '--git-common-dir']);
    expect(argLists).toContainEqual(['rev-parse', '--absolute-git-dir']);

    for (const call of gitSpawns) {
      expect(
        call.options['windowsHide'],
        `git ${call.args.join(' ')} must pass windowsHide: true`,
      ).toBe(true);
    }
  });

  it('hides both absolute Git directory probes for a subdirectory of a linked workspace', async () => {
    const { worktree, runtime } = createManagedWorktreeSession(
      repo,
      runtimeBase,
      sessionId,
    );
    const subdir = path.join(worktree, 'src');
    fs.mkdirSync(subdir);
    const pollRequest = { query: { cwd: subdir } } as unknown as Request;
    expect(
      await resolveSessionManagedGitCwd(pollRequest, {
        ...runtime,
        workspaceCwd: worktree,
      }),
    ).toBe(fs.realpathSync(subdir));

    // Only resolveAbsoluteGitDir uses this exact, unprefixed argument list.
    const probes = recordedExecFileCalls
      .filter((call) => call.file === 'git')
      .map(({ args, options }) => ({
        args,
        cwd: options['cwd'],
        windowsHide: options['windowsHide'],
      }));
    for (const cwd of [worktree, subdir]) {
      expect.soft(probes).toContainEqual({
        args: ['rev-parse', '--absolute-git-dir'],
        cwd: fs.realpathSync(cwd),
        windowsHide: true,
      });
    }
  });

  it('hides the console window of the linked-worktree probe on the contained-subdirectory poll path', async () => {
    const subdir = path.join(repo, 'packages', 'app');
    fs.mkdirSync(subdir, { recursive: true });
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
    } as unknown as WorkspaceRuntime;

    // A plain contained subdirectory (inside the workspace, outside the
    // managed `.qwen/worktrees` root) resolves through
    // `isLinkedWorktreeOrUnknown`, whose combined probe is one of the four
    // windowsHide sites under test.
    const pollRequest = {
      query: { cwd: subdir },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(pollRequest, runtime)).toBe(
      fs.realpathSync(subdir),
    );

    const gitSpawns = recordedExecFileCalls.filter(
      (call) => call.file === 'git',
    );
    expect(gitSpawns.length).toBeGreaterThan(0);
    const argLists = gitSpawns.map((call) => call.args);
    expect(argLists).toContainEqual([
      'rev-parse',
      '--git-common-dir',
      '--absolute-git-dir',
    ]);

    for (const call of gitSpawns) {
      expect(
        call.options['windowsHide'],
        `git ${call.args.join(' ')} must pass windowsHide: true`,
      ).toBe(true);
    }
  });
});
