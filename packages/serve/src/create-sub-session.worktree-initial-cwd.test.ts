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
import { describe, expect, it, vi } from 'vitest';
import type { BridgeSpawnRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

async function initTempGitRepo(prefix: string): Promise<{
  root: string;
  git: (...args: string[]) => string;
  beforeWorktrees: string;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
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
  return { root, git, beforeWorktrees: git('worktree', 'list', '--porcelain') };
}

describe('create_sub_session worktree one-step initialCwd', () => {
  it('passes initialCwd on worktree spawn and skips changeSessionCwd when applied', async () => {
    const { root, git } = await initTempGitRepo('sub-wt-initial-cwd-');
    const worktreeRoot = '.trees';
    const runtimeBaseDir = path.join(root, 'runtime');
    const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
    const execution: {
      workspaceCwd: string;
      effectiveCwd: string;
      worktree?: BridgeSpawnRequest['worktree'];
    } = { workspaceCwd: root, effectiveCwd: root };
    const capturedSpawns: BridgeSpawnRequest[] = [];
    const baseSpawn = fake.bridge.spawnOrAttach;
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      capturedSpawns.push(req);
      const spawned = await baseSpawn(req);
      if (req.initialCwd) {
        const applied = realpathSync.native(req.initialCwd.path);
        execution.effectiveCwd = applied;
        return { ...spawned, currentCwd: applied };
      }
      return spawned;
    });
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
    fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
      execution.worktree = worktree;
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      runtimeBaseDir,
      getWorktreeRoot: () => worktreeRoot,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      const plain = await launcher.launch({
        prompt: 'plain',
        completion: 'first-turn',
        callerSessionId: 'parent',
      });
      expect(plain.worktreePath).toBeUndefined();
      expect(capturedSpawns[0]?.initialCwd).toBeUndefined();
      expect(capturedSpawns[0]?.onFailedSpawnTeardown).toBeUndefined();

      const result = await launcher.launch({
        prompt: 'edit in worktree',
        isolation: 'worktree',
        completion: 'first-turn',
        callerSessionId: 'parent',
      });
      const expectedRoot = realpathSync.native(path.join(root, worktreeRoot));
      expect(capturedSpawns[1]).toMatchObject({
        workspaceCwd: root,
        worktree: { path: result.worktreePath },
        initialCwd: {
          path: result.worktreePath,
          allowedRoots: [expectedRoot],
        },
      });
      expect(capturedSpawns[1]?.onFailedSpawnTeardown).toBeTypeOf('function');
      // One-step initialization skipped post-spawn changeSessionCwd completely.
      expect(fake.relocations).toHaveLength(0);
      expect(fake.prompts).toHaveLength(2);
      expect(
        await readFile(
          path.join(result.worktreePath!, '.qwen-session'),
          'utf8',
        ),
      ).toBe(result.sessionId);
      const service = new SessionService(root, {
        runtimeBaseDir,
        worktreeRoot,
      });
      const sidecar = JSON.parse(
        await readFile(
          service.getWorktreeSessionPath(result.sessionId),
          'utf8',
        ),
      );
      expect(sidecar).toMatchObject({
        worktreePath: result.worktreePath,
        workspaceCwd: root,
        worktreeBase: git('rev-parse', 'HEAD'),
      });
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('falls back to changeSessionCwd when an older agent omits the initialCwd receipt', async () => {
    const { root } = await initTempGitRepo('sub-wt-fallback-');
    const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
    const execution: {
      workspaceCwd: string;
      effectiveCwd: string;
      worktree?: BridgeSpawnRequest['worktree'];
    } = { workspaceCwd: root, effectiveCwd: root };
    const capturedSpawns: BridgeSpawnRequest[] = [];
    const baseSpawn = fake.bridge.spawnOrAttach;
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      capturedSpawns.push(req);
      const spawned = await baseSpawn(req);
      // Simulate an older ACP child that ignores initialCwd and stays at workspaceCwd.
      return { ...spawned, currentCwd: root };
    });
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
    fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
      execution.effectiveCwd = realpathSync.native(worktree.path);
      execution.worktree = worktree;
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      const result = await launcher.launch({
        prompt: 'edit fallback',
        isolation: 'worktree',
        completion: 'first-turn',
        callerSessionId: 'parent',
      });
      expect(capturedSpawns[0]?.initialCwd?.path).toBe(result.worktreePath);
      expect(fake.relocations).toHaveLength(1);
      expect(fake.relocations[0]).toMatchObject({
        sessionId: result.sessionId,
        path: result.worktreePath,
      });
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('fails closed without calling changeSessionCwd when spawn returns an unexpected currentCwd', async () => {
    const { root, git, beforeWorktrees } = await initTempGitRepo(
      'sub-wt-unexpected-cwd-',
    );
    const otherDir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'sub-wt-other-')),
    );
    const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => ({
      workspaceCwd: root,
      effectiveCwd: root,
    }));
    const baseSpawn = fake.bridge.spawnOrAttach;
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      const spawned = await baseSpawn(req);
      return { ...spawned, currentCwd: otherDir };
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'edit unexpected',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/relocation failed/);
      expect(fake.relocations).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
      expect(fake.closes).toContain('sub-1');
      expect(git('worktree', 'list', '--porcelain')).toBe(beforeWorktrees);
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
      await rm(otherDir, { recursive: true, force: true });
    }
  }, 30000);

  it('defers worktree removal until failed-spawn teardown definitively settles true', async () => {
    const { root, git, beforeWorktrees } = await initTempGitRepo(
      'sub-wt-teardown-true-',
    );
    const fake = makeFakeBridge();
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => ({
      workspaceCwd: root,
      effectiveCwd: root,
    }));
    let resolveTeardown!: (closed: boolean) => void;
    let createdPath: string | undefined;
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      createdPath = req.worktree?.path;
      req.onFailedSpawnTeardown?.(
        new Promise<boolean>((resolve) => {
          resolveTeardown = resolve;
        }),
      );
      throw new Error('newSession timed out');
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'edit timeout',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/newSession timed out/);
      expect(createdPath).toBeDefined();
      // Still preserved while teardown is in flight.
      expect((await lstat(createdPath!)).isDirectory()).toBe(true);

      resolveTeardown(true);
      await vi.waitFor(
        () =>
          expect(git('worktree', 'list', '--porcelain')).toBe(beforeWorktrees),
        { timeout: 10_000 },
      );
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('stop() waits for an unresolved failed-spawn teardown until it settles and removes the worktree', async () => {
    const { root, git, beforeWorktrees } =
      await initTempGitRepo('sub-wt-stop-drain-');
    const fake = makeFakeBridge();
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => ({
      workspaceCwd: root,
      effectiveCwd: root,
    }));
    let resolveTeardown!: (closed: boolean) => void;
    let createdPath: string | undefined;
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      createdPath = req.worktree?.path;
      req.onFailedSpawnTeardown?.(
        new Promise<boolean>((resolve) => {
          resolveTeardown = resolve;
        }),
      );
      throw new Error('newSession timed out');
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'edit stop drain',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/newSession timed out/);
      expect(createdPath).toBeDefined();
      let stopSettled = false;
      const stopPromise = Promise.resolve(launcher.stop()).then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stopSettled).toBe(false);
      expect((await lstat(createdPath!)).isDirectory()).toBe(true);

      resolveTeardown(true);
      await stopPromise;
      expect(stopSettled).toBe(true);
      expect(git('worktree', 'list', '--porcelain')).toBe(beforeWorktrees);
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('preserves the worktree when failed-spawn teardown settles inconclusive (false)', async () => {
    const { root } = await initTempGitRepo('sub-wt-teardown-false-');
    const fake = makeFakeBridge();
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => ({
      workspaceCwd: root,
      effectiveCwd: root,
    }));
    let createdPath: string | undefined;
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      createdPath = req.worktree?.path;
      req.onFailedSpawnTeardown?.(Promise.resolve(false));
      throw new Error('abandoned teardown failed');
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'edit inconclusive',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/abandoned teardown failed/);
      // Stop waits for tracked background teardown wait to complete.
      await launcher.stop();
      expect(createdPath).toBeDefined();
      expect((await lstat(createdPath!)).isDirectory()).toBe(true);
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('removes the worktree immediately when the agent rejects initialCwd pre-entry', async () => {
    const { root, git, beforeWorktrees } = await initTempGitRepo(
      'sub-wt-preentry-reject-',
    );
    const fake = makeFakeBridge();
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => ({
      workspaceCwd: root,
      effectiveCwd: root,
    }));
    fake.bridge.spawnOrAttach = vi.fn(async (req: BridgeSpawnRequest) => {
      // Even if an empty-channel kill settlement is also registered, a
      // pre-entry initialCwd rejection proves no session entered the checkout.
      req.onFailedSpawnTeardown?.(new Promise<boolean>(() => {}));
      const err = Object.assign(new Error('Path outside allowed roots'), {
        code: -32004,
        data: { errorKind: 'containment_violation' },
      });
      throw err;
    });
    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'edit containment',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/Path outside allowed roots/);
      expect(git('worktree', 'list', '--porcelain')).toBe(beforeWorktrees);
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('preserves the worktree if startup_config_rejected leaves the child registered, and removes it when closed', async () => {
    const { root, git, beforeWorktrees } = await initTempGitRepo(
      'sub-wt-startup-config-',
    );
    const fake = makeFakeBridge();
    fake.bridge.getSessionExecutionSnapshot = vi.fn(() => ({
      workspaceCwd: root,
      effectiveCwd: root,
    }));
    const stillRegisteredIds = new Set<string>(['sub-still-live']);
    const originalHas = fake.bridge.hasSessionOrPendingRegistration;
    fake.bridge.hasSessionOrPendingRegistration = (sessionId: string) =>
      stillRegisteredIds.has(sessionId) || originalHas(sessionId);

    let firstCreatedPath: string | undefined;
    fake.bridge.spawnOrAttach = vi
      .fn()
      .mockImplementationOnce(async (req: BridgeSpawnRequest) => {
        firstCreatedPath = req.worktree?.path;
        throw new SessionStartupConfigError(
          'startup_config_rejected',
          'model unavailable',
          'sub-still-live',
        );
      })
      .mockImplementationOnce(async () => {
        // Simulate bridge already closed this session before throwing.
        fake.closes.push('sub-already-closed');
        fake.bridge.hasSessionOrPendingRegistration = () => false;
        throw new SessionStartupConfigError(
          'startup_config_rejected',
          'model unavailable',
          'sub-already-closed',
        );
      });

    const launcher = createSubSessionLauncher({
      boundWorkspace: root,
      getBridge: () => fake.bridge,
      isTrusted: () => true,
    });
    try {
      await expect(
        launcher.launch({
          prompt: 'edit rejected live',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/model unavailable/);
      expect(firstCreatedPath).toBeDefined();
      // Preserved because sub-still-live is still registered.
      expect((await lstat(firstCreatedPath!)).isDirectory()).toBe(true);

      const afterFirst = git('worktree', 'list', '--porcelain');
      await expect(
        launcher.launch({
          prompt: 'edit rejected closed',
          isolation: 'worktree',
          completion: 'first-turn',
          callerSessionId: 'parent',
        }),
      ).rejects.toThrow(/model unavailable/);
      // Second checkout was removed because sub-already-closed was already closed.
      expect(git('worktree', 'list', '--porcelain')).toBe(afterFirst);
      expect(git('worktree', 'list', '--porcelain')).not.toBe(beforeWorktrees);
    } finally {
      await launcher.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
