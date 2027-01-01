/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

const markerFault = vi.hoisted(() => ({ postCommit: false }));

vi.mock(
  '@qwen-code/qwen-code-core/services/gitWorktreeService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
      >();
    return {
      ...actual,
      createWorktreeSessionMarkerExclusive: async (
        worktreePath: string,
        sessionId: string,
      ) => {
        await actual.createWorktreeSessionMarkerExclusive(
          worktreePath,
          sessionId,
        );
        if (markerFault.postCommit) {
          markerFault.postCommit = false;
          throw new actual.WorktreeMarkerCommittedError(sessionId);
        }
      },
    };
  },
);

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
    expect(fake.spawns[1]).toMatchObject({
      startupConfig: {
        modelServiceId: 'parent(openai)',
        reasoningEffort: 'high',
      },
    });
    expect(fake.bridge.setSessionWorktree).toHaveBeenCalledWith(
      result.sessionId,
      expect.objectContaining({
        baseCommit: git('rev-parse', 'HEAD'),
        baseBranch: git('branch', '--show-current'),
      }),
    );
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
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('removes the worktree when prompt admission rejects synchronously', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-admission-')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const fake = makeFakeBridge();
  const execution = { workspaceCwd: root, effectiveCwd: root };
  fake.bridge.sendPrompt = vi.fn(() => {
    throw new Error('prompt admission failed');
  });
  fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
  fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
    Object.assign(execution, {
      effectiveCwd: realpathSync.native(worktree.path),
      worktree,
    });
  });
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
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
    ).rejects.toThrow(/prompt admission failed/);
    expect(fake.prompts).toHaveLength(0);
    expect(fake.bridge.sendPrompt).toHaveBeenCalledOnce();
    // Admission never happened, so the owned, still-prepared worktree is
    // removed only after the child has been closed.
    await vi.waitFor(() =>
      expect(git('worktree', 'list', '--porcelain')).toBe(before),
    );
  } finally {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('removes a worktree after the marker post-commit callback fails', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-marker-')),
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
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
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
    markerFault.postCommit = true;
    await expect(
      launcher.launch({
        prompt: 'edit',
        isolation: 'worktree',
        completion: 'first-turn',
        callerSessionId: 'parent',
      }),
    ).rejects.toThrow(/post-commit close failed/);
    const worktreePath = fake.relocations[0]?.path;
    expect(worktreePath).toBeDefined();
    await vi.waitFor(() =>
      expect(git('worktree', 'list', '--porcelain')).toBe(before),
    );
    await expect(lstat(worktreePath!)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(fake.closes).toContain('sub-1');
  } finally {
    markerFault.postCommit = false;
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('rejects isolation for standalone callers without spawning or relocating', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-standalone-')),
  );
  const fake = makeFakeBridge({
    callerSourceTypes: { 'caller-standalone': 'standalone' },
  });
  const createChildWithInitialPrompt = vi.fn();
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
    getStandaloneSessionService: () => ({
      createChildWithInitialPrompt,
      resume: vi.fn(),
      continueSession: vi.fn(),
    }),
  });
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const before = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    });
    await expect(
      launcher.launch({
        prompt: 'edit',
        isolation: 'worktree',
        completion: 'first-turn',
        callerSessionId: 'caller-standalone',
      }),
    ).rejects.toThrow(/new local Git session/);
    expect(createChildWithInitialPrompt).not.toHaveBeenCalled();
    expect(fake.spawns).toHaveLength(0);
    expect(fake.relocations).toHaveLength(0);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: root,
        encoding: 'utf8',
      }),
    ).toBe(before);
  } finally {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('rejects dispatch after the child moves out of its worktree', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-moved-')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const execution = { workspaceCwd: root, effectiveCwd: root };
  let admitted = false;
  const fake = makeFakeBridge({
    events: (id) => [turnComplete(id)],
    beforePromptDispatch: () => {
      execution.effectiveCwd = root;
    },
  });
  const originalSendPrompt = fake.bridge.sendPrompt;
  fake.bridge.sendPrompt = vi.fn((id, req, signal, ctx) => {
    const onAdmitted = ctx?.onPromptAdmitted;
    return originalSendPrompt(
      id,
      req,
      signal,
      ctx && {
        ...ctx,
        onPromptAdmitted: () => {
          admitted = true;
          onAdmitted?.();
        },
      },
    );
  });
  fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
  fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
    Object.assign(execution, {
      effectiveCwd: realpathSync.native(worktree.path),
      worktree,
    });
  });
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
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
    await expect(
      launcher.launch({
        prompt: 'edit',
        isolation: 'worktree',
        completion: 'first-turn',
        callerSessionId: 'parent',
      }),
    ).rejects.toThrow(/changed before dispatch/);
    expect(admitted).toBe(true);
    expect(fake.prompts).toHaveLength(0);
    expect(fake.closes).toContain('sub-1');
    // The point was admitted before dispatch, so the prepared checkout and
    // anything already written there stay owned by the child, not reset.
    const worktreePath = fake.relocations[0]?.path;
    expect((await lstat(worktreePath!)).isDirectory()).toBe(true);
    expect(
      await readFile(path.join(worktreePath!, '.qwen-session'), 'utf8'),
    ).toBe('sub-1');
  } finally {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it.each([
  ['', {}, []],
  [
    ' and tells the caller when asked',
    { notifyOnCompletion: true } as const,
    ['completed'],
  ],
])(
  'returns the workspace and clean checkout on a successful sent launch%s',
  async (_label, notify, statuses) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'sub-wt-sent-')),
    );
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const execution = { workspaceCwd: root, effectiveCwd: root };
    const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
    fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
      Object.assign(execution, {
        effectiveCwd: realpathSync.native(worktree.path),
        worktree,
      });
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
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
      await writeFile(path.join(root, 'tracked'), 'dirty');
      const result = await launcher.launch({
        prompt: 'edit',
        isolation: 'worktree',
        completion: 'sent',
        callerSessionId: 'parent',
        ...notify,
      });
      expect(result).toMatchObject({ workspaceCwd: root });
      expect(result.worktreePath).toBe(fake.relocations[0]?.path);
      expect(path.dirname(result.worktreePath!)).toBe(
        path.join(root, '.qwen/worktrees'),
      );
      expect(result.result).toBeUndefined();
      expect(result.stopReason).toBeUndefined();
      expect(fake.prompts[0]?.text).toBe('edit');
      expect(git('rev-parse', 'HEAD')).toBe(
        git('-C', result.worktreePath!, 'rev-parse', 'HEAD'),
      );
      expect(git('-C', result.worktreePath!, 'status', '--short')).toBe('');
      expect(git('status', '--short')).toBe('M tracked');
      await vi.waitFor(() =>
        expect(launcher.listOutgoing('parent')).toMatchObject([
          { status: 'completed' },
        ]),
      );
      await launcher.stop();
      expect(fake.notifications.map((n) => n.notification.status)).toEqual(
        statuses,
      );
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
