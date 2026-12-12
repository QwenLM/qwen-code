/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

it('isolates edits in the configured root and rolls back a rejected relocation before dispatch', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-worktree-')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const fake = makeFakeBridge({
    rejectRelocationForSessionId: 'sub-1',
    events: (id) => [turnComplete(id)],
  });
  const worktreeRoot = '.trees';
  const runtimeBaseDir = path.join(root, 'runtime');
  const execution = { workspaceCwd: root, effectiveCwd: root };
  fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
  // The real bridge reports a canonical (realpath'd) cwd after relocation.
  fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
    Object.assign(execution, {
      effectiveCwd: realpathSync.native(worktree.path),
      worktree,
    });
  });
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    runtimeBaseDir,
    getWorktreeRoot: () => worktreeRoot,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
  });
  const args = {
    prompt: 'edit',
    isolation: 'worktree',
    completion: 'first-turn',
    callerSessionId: 'parent',
  } as const;
  try {
    await expect(launcher.launch(args)).rejects.toThrow(/parent checkout/);
    expect(fake.spawns).toHaveLength(0);
    git('init', '-q');
    await writeFile(path.join(root, 'tracked'), 'base');
    git('add', 'tracked');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'base',
    );
    await writeFile(path.join(root, 'tracked'), 'dirty');
    const before = git('worktree', 'list', '--porcelain');
    await expect(launcher.launch(args)).rejects.toThrow(/relocation failed/);
    expect(fake.prompts).toHaveLength(0);
    expect(git('worktree', 'list', '--porcelain')).toBe(before);
    const result = await launcher.launch(args);
    expect(result.workspaceCwd).toBe(root);
    expect(result.worktreePath).toBe(fake.relocations[1]?.path);
    expect(path.dirname(result.worktreePath!)).toBe(
      path.join(root, worktreeRoot),
    );
    expect(
      await readFile(path.join(result.worktreePath!, 'tracked'), 'utf8'),
    ).toBe('base');
    expect(await readFile(path.join(root, 'tracked'), 'utf8')).toBe('dirty');
    const service = new SessionService(root, { runtimeBaseDir, worktreeRoot });
    const sidecar = service.getWorktreeSessionPath(result.sessionId);
    expect(JSON.parse(await readFile(sidecar, 'utf8'))).toMatchObject({
      worktreePath: result.worktreePath,
      workspaceCwd: root,
      worktreeBase: git('rev-parse', 'HEAD'),
    });
  } finally {
    launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('removes the worktree after a timed-out sent dispatch whose admission never landed', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-timeout-')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
  const execution = { workspaceCwd: root, effectiveCwd: root };
  fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
  fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
    Object.assign(execution, {
      effectiveCwd: realpathSync.native(worktree.path),
      worktree,
    });
  });
  // Admission stalls past the dispatch deadline: onPromptAdmitted never fires,
  // and the queued turn settles only when the deadline aborts the dispatch.
  fake.bridge.sendPrompt = vi.fn(
    (_id, _req, _signal, ctx) =>
      new Promise<never>((_resolve, reject) => {
        ctx?.dispatchSignal?.addEventListener('abort', () =>
          reject(new Error('dispatch aborted')),
        );
      }),
  );
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
    sentModeDispatchTimeoutMs: 25,
  });
  try {
    git('init', '-q');
    await writeFile(path.join(root, 'tracked'), 'base');
    git('add', 'tracked');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'base',
    );
    const before = git('worktree', 'list', '--porcelain');
    await expect(
      launcher.launch({
        prompt: 'edit',
        isolation: 'worktree',
        completion: 'sent',
        callerSessionId: 'parent',
      }),
    ).rejects.toThrow(/dispatch timed out/);
    // The deferred rollback closes the child, then removes the prepared
    // worktree; without chaining the cleanup the checkout would be orphaned.
    await vi.waitFor(() =>
      expect(git('worktree', 'list', '--porcelain')).toBe(before),
    );
  } finally {
    launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
