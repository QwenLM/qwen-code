/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { BridgeSessionExecutionSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

/**
 * A real Git repository plus a bridge that keeps one execution snapshot per
 * session, so an upstream sub-session's own worktree is a real checkout the
 * stacked launch can read a committed HEAD from.
 */
async function makeStackHarness() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'sub-stack-')));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = (cwd: string, message: string) =>
    git(
      cwd,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      message,
    );
  const runtimeBaseDir = path.join(root, 'runtime');
  const executions: Record<string, BridgeSessionExecutionSnapshot> = {
    parent: { workspaceCwd: root, effectiveCwd: root },
  };
  const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
  fake.bridge.getSessionExecutionSnapshot = vi.fn((id: string) => {
    const snapshot = executions[id];
    if (!snapshot) throw new SessionNotFoundError(id);
    return snapshot;
  });
  fake.bridge.setSessionWorktree = vi.fn((id: string, worktree) => {
    executions[id] = {
      workspaceCwd: root,
      effectiveCwd: realpathSync.native(worktree.path),
      worktree,
    };
  });
  const originalSpawn = fake.bridge.spawnOrAttach;
  fake.bridge.spawnOrAttach = vi.fn(async (req) => {
    const spawned = await originalSpawn(req);
    executions[spawned.sessionId] = {
      workspaceCwd: root,
      effectiveCwd: root,
    };
    return spawned;
  });
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    runtimeBaseDir,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
  });
  const service = new SessionService(root, { runtimeBaseDir });
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(path.join(root, 'tracked'), 'base');
  git(root, 'add', 'tracked');
  commit(root, 'base');
  return {
    root,
    git,
    commit,
    fake,
    launcher,
    service,
    executions,
    sidecar: async (sessionId: string) =>
      JSON.parse(
        await readFile(service.getWorktreeSessionPath(sessionId), 'utf8'),
      ) as Record<string, unknown>,
    worktreeList: () => git(root, 'worktree', 'list', '--porcelain'),
    dispose: async () => {
      launcher.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const launch = (
  h: Awaited<ReturnType<typeof makeStackHarness>>,
  extra: Record<string, unknown> = {},
) =>
  h.launcher.launch({
    prompt: 'edit',
    isolation: 'worktree',
    completion: 'sent',
    callerSessionId: 'parent',
    ...extra,
  } as Parameters<typeof h.launcher.launch>[0]);

it('stacks a new worktree on the upstream session committed HEAD and branch', async () => {
  const h = await makeStackHarness();
  try {
    const upstream = await launch(h);
    const upstreamPath = upstream.worktreePath!;
    // The upstream works on a branch and commits; a dirty edit stays behind.
    h.git(upstreamPath, 'checkout', '-q', '-b', 'feat/upstream');
    await writeFile(path.join(upstreamPath, 'tracked'), 'upstream work');
    h.git(upstreamPath, 'add', 'tracked');
    h.commit(upstreamPath, 'upstream');
    await writeFile(path.join(upstreamPath, 'tracked'), 'uncommitted');
    const upstreamHead = h.git(upstreamPath, 'rev-parse', 'HEAD');
    expect(upstreamHead).not.toBe(h.git(h.root, 'rev-parse', 'HEAD'));

    const downstream = await launch(h, { baseSessionId: upstream.sessionId });
    const downstreamPath = downstream.worktreePath!;
    expect(downstreamPath).not.toBe(upstreamPath);
    expect(h.git(downstreamPath, 'rev-parse', 'HEAD')).toBe(upstreamHead);
    // Only the committed state crosses the boundary.
    expect(await readFile(path.join(downstreamPath, 'tracked'), 'utf8')).toBe(
      'upstream work',
    );
    expect(h.git(downstreamPath, 'status', '--short')).toBe('');
    expect(await h.sidecar(downstream.sessionId)).toMatchObject({
      worktreeBase: upstreamHead,
      originalBranch: 'feat/upstream',
      workspaceCwd: h.root,
      dependsOnSessionIds: [upstream.sessionId],
    });
    expect(h.fake.bridge.setSessionWorktree).toHaveBeenLastCalledWith(
      downstream.sessionId,
      expect.objectContaining({
        baseCommit: upstreamHead,
        baseBranch: 'feat/upstream',
        dependsOnSessionIds: [upstream.sessionId],
      }),
    );
    // The change overview window carries only this layer's own work.
    expect(
      h.git(downstreamPath, 'diff', '--name-only', 'feat/upstream..HEAD'),
    ).toBe('');
    await writeFile(path.join(downstreamPath, 'mine'), 'downstream');
    h.git(downstreamPath, 'add', 'mine');
    h.commit(downstreamPath, 'downstream');
    expect(
      h.git(downstreamPath, 'diff', '--name-only', 'feat/upstream..HEAD'),
    ).toBe('mine');
  } finally {
    await h.dispose();
  }
}, 30000);

it('resolves a reaped upstream session from its durable worktree sidecar', async () => {
  const h = await makeStackHarness();
  try {
    const upstream = await launch(h);
    const upstreamPath = upstream.worktreePath!;
    h.git(upstreamPath, 'checkout', '-q', '-b', 'feat/cold');
    await writeFile(path.join(upstreamPath, 'tracked'), 'cold work');
    h.git(upstreamPath, 'add', 'tracked');
    h.commit(upstreamPath, 'cold');
    const upstreamHead = h.git(upstreamPath, 'rev-parse', 'HEAD');
    // The idle reaper dropped it: no live snapshot, only the sidecar.
    delete h.executions[upstream.sessionId];

    const downstream = await launch(h, { baseSessionId: upstream.sessionId });
    expect(h.git(downstream.worktreePath!, 'rev-parse', 'HEAD')).toBe(
      upstreamHead,
    );
    expect(await h.sidecar(downstream.sessionId)).toMatchObject({
      worktreeBase: upstreamHead,
      originalBranch: 'feat/cold',
      dependsOnSessionIds: [upstream.sessionId],
    });
  } finally {
    await h.dispose();
  }
}, 30000);

it('persists the base dependency in lookup form, not the caller spelling', async () => {
  const h = await makeStackHarness();
  try {
    // Only a canonical UUID diverges from its lookup form; the fake's legacy
    // `sub-N` ids normalize to themselves and cannot expose the defect.
    const canonical = 'abcdef12-3456-4789-8abc-def012345678';
    const innerSpawn = h.fake.bridge.spawnOrAttach;
    let remapped = false;
    h.fake.bridge.spawnOrAttach = vi.fn(async (req) => {
      const spawned = await innerSpawn(req);
      if (remapped) return spawned;
      remapped = true;
      h.executions[canonical] = h.executions[spawned.sessionId]!;
      delete h.executions[spawned.sessionId];
      return { ...spawned, sessionId: canonical };
    });

    const upstream = await launch(h);
    expect(upstream.sessionId).toBe(canonical);
    const upstreamHead = h.git(upstream.worktreePath!, 'rev-parse', 'HEAD');

    const downstream = await launch(h, {
      baseSessionId: canonical.toUpperCase(),
    });

    expect(h.git(downstream.worktreePath!, 'rev-parse', 'HEAD')).toBe(
      upstreamHead,
    );
    expect(await h.sidecar(downstream.sessionId)).toMatchObject({
      dependsOnSessionIds: [canonical],
    });
  } finally {
    await h.dispose();
  }
}, 30000);

it('records no base branch for a detached upstream checkout', async () => {
  const h = await makeStackHarness();
  try {
    const upstream = await launch(h);
    const upstreamHead = h.git(upstream.worktreePath!, 'rev-parse', 'HEAD');
    const downstream = await launch(h, { baseSessionId: upstream.sessionId });
    expect(h.git(downstream.worktreePath!, 'rev-parse', 'HEAD')).toBe(
      upstreamHead,
    );
    // 'HEAD' would scope the overview to HEAD..HEAD and hide this layer.
    expect(await h.sidecar(downstream.sessionId)).toMatchObject({
      worktreeBase: upstreamHead,
      originalBranch: '',
    });
  } finally {
    await h.dispose();
  }
}, 30000);

it.each([
  ['an unknown session', 'no-such-session'],
  ['a session in another workspace', 'foreign'],
])(
  'refuses baseSessionId for %s without creating a worktree',
  async (_label, baseSessionId) => {
    const h = await makeStackHarness();
    try {
      if (baseSessionId === 'foreign') {
        h.executions['foreign'] = {
          workspaceCwd: '/other/workspace',
          effectiveCwd: '/other/workspace',
        };
      }
      const before = h.worktreeList();
      await expect(launch(h, { baseSessionId })).rejects.toThrow(
        /Cannot create a worktree from base session/,
      );
      expect(h.worktreeList()).toBe(before);
      expect(h.fake.spawns).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  },
  30000,
);

it('refuses a baseSessionId whose worktree directory is gone', async () => {
  const h = await makeStackHarness();
  try {
    const upstream = await launch(h);
    delete h.executions[upstream.sessionId];
    await rm(upstream.worktreePath!, { recursive: true, force: true });
    const before = h.worktreeList();
    await expect(
      launch(h, { baseSessionId: upstream.sessionId }),
    ).rejects.toThrow(/Cannot create a worktree from base session/);
    expect(h.worktreeList()).toBe(before);
  } finally {
    await h.dispose();
  }
}, 30000);

it('creates the worktree at an existing branch ref and records its short name', async () => {
  const h = await makeStackHarness();
  try {
    h.git(h.root, 'checkout', '-q', '-b', 'stack/base');
    await writeFile(path.join(h.root, 'tracked'), 'branch work');
    h.git(h.root, 'add', 'tracked');
    h.commit(h.root, 'branch');
    const baseHead = h.git(h.root, 'rev-parse', 'HEAD');
    h.git(h.root, 'checkout', '-q', 'main');

    const result = await launch(h, { baseRef: 'stack/base' });
    expect(h.git(result.worktreePath!, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(
      await readFile(path.join(result.worktreePath!, 'tracked'), 'utf8'),
    ).toBe('branch work');
    expect(await h.sidecar(result.sessionId)).toMatchObject({
      worktreeBase: baseHead,
      originalBranch: 'stack/base',
    });
    expect(await h.sidecar(result.sessionId)).not.toHaveProperty(
      'dependsOnSessionIds',
    );
  } finally {
    await h.dispose();
  }
}, 30000);

it.each([
  ['a tag', 'v1'],
  ['a raw commit SHA', 'sha'],
])(
  'records no base branch for %s',
  async (_label, kind) => {
    const h = await makeStackHarness();
    try {
      const baseHead = h.git(h.root, 'rev-parse', 'HEAD');
      h.git(h.root, 'tag', 'v1');
      const baseRef = kind === 'sha' ? baseHead : 'v1';
      const result = await launch(h, { baseRef });
      expect(h.git(result.worktreePath!, 'rev-parse', 'HEAD')).toBe(baseHead);
      expect(await h.sidecar(result.sessionId)).toMatchObject({
        worktreeBase: baseHead,
        originalBranch: '',
      });
    } finally {
      await h.dispose();
    }
  },
  30000,
);

it('peels an annotated tag to its commit for the recorded base', async () => {
  const h = await makeStackHarness();
  try {
    const baseHead = h.git(h.root, 'rev-parse', 'HEAD');
    h.git(
      h.root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'tag.gpgsign=false',
      'tag',
      '-a',
      'v2',
      '-m',
      'annotated release',
    );
    // The tag object is a distinct id: without `^{commit}` the sidecar would
    // record the tag, and the change overview would diff against a non-commit.
    const tagObject = h.git(h.root, 'rev-parse', 'v2');
    expect(tagObject).not.toBe(baseHead);

    const result = await launch(h, { baseRef: 'v2' });

    expect(h.git(result.worktreePath!, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(await h.sidecar(result.sessionId)).toMatchObject({
      worktreeBase: baseHead,
      originalBranch: '',
    });
  } finally {
    await h.dispose();
  }
}, 30000);

it('records the remote-qualified short name for a remote tracking ref', async () => {
  const h = await makeStackHarness();
  try {
    const baseHead = h.git(h.root, 'rev-parse', 'HEAD');
    h.git(h.root, 'update-ref', 'refs/remotes/origin/main', baseHead);
    const result = await launch(h, { baseRef: 'origin/main' });
    expect(h.git(result.worktreePath!, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(await h.sidecar(result.sessionId)).toMatchObject({
      worktreeBase: baseHead,
      originalBranch: 'origin/main',
    });
  } finally {
    await h.dispose();
  }
}, 30000);

it.each([
  'no-such-ref',
  '-flag',
  'a..b',
  'main@{1}',
  'main branch',
  'refs\\heads\\main',
])(
  'refuses the unsafe or unknown baseRef %j without creating a worktree',
  async (baseRef) => {
    const h = await makeStackHarness();
    try {
      const before = h.worktreeList();
      await expect(launch(h, { baseRef })).rejects.toThrow(
        /Cannot create a worktree from baseRef/,
      );
      expect(h.worktreeList()).toBe(before);
      expect(h.fake.spawns).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  },
  30000,
);

it('deduplicates dependencies, drops the self edge and persists them', async () => {
  const h = await makeStackHarness();
  try {
    const upstream = await launch(h);
    const result = await launch(h, {
      baseSessionId: upstream.sessionId,
      dependsOnSessionIds: [upstream.sessionId, 'sibling', 'sibling', 'parent'],
    });
    expect(await h.sidecar(result.sessionId)).toMatchObject({
      dependsOnSessionIds: [upstream.sessionId, 'sibling', 'parent'],
    });
    expect(h.fake.bridge.setSessionWorktree).toHaveBeenLastCalledWith(
      result.sessionId,
      expect.objectContaining({
        dependsOnSessionIds: [upstream.sessionId, 'sibling', 'parent'],
      }),
    );
  } finally {
    await h.dispose();
  }
}, 30000);

it('drops a dependency on the new session own id', async () => {
  const h = await makeStackHarness();
  try {
    // The bridge hands out `sub-N`; the second launch is `sub-2`.
    const first = await launch(h);
    expect(first.sessionId).toBe('sub-1');
    const second = await launch(h, {
      dependsOnSessionIds: ['sub-2', 'sibling'],
    });
    expect(second.sessionId).toBe('sub-2');
    expect(await h.sidecar(second.sessionId)).toMatchObject({
      dependsOnSessionIds: ['sibling'],
    });
  } finally {
    await h.dispose();
  }
}, 30000);

it('leaves no orphan worktree when a stacked launch fails admission', async () => {
  const h = await makeStackHarness();
  try {
    const upstream = await launch(h);
    const before = h.worktreeList();
    h.fake.bridge.sendPrompt = vi.fn(() => {
      throw new Error('prompt admission failed');
    });
    await expect(
      launch(h, { baseSessionId: upstream.sessionId }),
    ).rejects.toThrow(/prompt admission failed/);
    await vi.waitFor(() => expect(h.worktreeList()).toBe(before));
  } finally {
    await h.dispose();
  }
}, 30000);
