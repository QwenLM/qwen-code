/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionCwdSidecarPathForTranscript,
  writeSessionCwdSidecar,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import {
  resolveRefWorktreeBase,
  resolveSessionWorktreeBase,
} from './sub-session-worktree-base.js';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';

const roots: string[] = [];

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A real repository whose `feat/a` is reachable through two named remotes. */
async function makeRepo(remotes: readonly string[]): Promise<string> {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-stack-base-')),
  );
  roots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'Qwen Test']);
  git(root, ['config', 'user.email', 'qwen@example.invalid']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  const emptyHooks = path.join(root, '.git', 'empty-hooks');
  await fs.mkdir(emptyHooks, { recursive: true });
  git(root, ['config', 'core.hooksPath', emptyHooks]);
  git(root, ['commit', '--allow-empty', '-qm', 'initial']);
  git(root, ['checkout', '-q', '-b', 'feat/a']);
  git(root, ['commit', '--allow-empty', '-qm', 'a work']);
  for (const remote of remotes) {
    git(root, ['remote', 'add', remote, root]);
    git(root, ['fetch', '-q', remote]);
  }
  git(root, ['checkout', '-q', 'main']);
  return root;
}

afterEach(async () => {
  while (roots.length > 0) {
    await fs.rm(roots.pop()!, { recursive: true, force: true });
  }
});

describe('resolveRefWorktreeBase remote-qualified base', () => {
  it('records the branch tail for a remote other than origin', async () => {
    const root = await makeRepo(['origin', 'upstream']);
    const base = await resolveRefWorktreeBase({
      workspaceCwd: root,
      baseRef: 'upstream/feat/a',
    });
    // The stack consumer only strips `origin/`, so a recorded
    // `upstream/feat/a` would never match the upstream session's `feat/a`.
    expect(base?.branch).toBe('feat/a');
  });

  it('records the same branch for the origin spelling and the local branch', async () => {
    const root = await makeRepo(['origin', 'upstream']);
    await expect(
      resolveRefWorktreeBase({ workspaceCwd: root, baseRef: 'origin/feat/a' }),
    ).resolves.toMatchObject({ branch: 'feat/a' });
    await expect(
      resolveRefWorktreeBase({ workspaceCwd: root, baseRef: 'feat/a' }),
    ).resolves.toMatchObject({ branch: 'feat/a' });
  });

  it('keeps a local branch that contains a slash intact', async () => {
    const root = await makeRepo(['origin']);
    git(root, ['checkout', '-q', '-b', 'feat/nested/deep']);
    git(root, ['commit', '--allow-empty', '-qm', 'deep']);
    const base = await resolveRefWorktreeBase({
      workspaceCwd: root,
      baseRef: 'feat/nested/deep',
    });
    expect(base?.branch).toBe('feat/nested/deep');
  });

  it('records the branch tail for a remote-tracking ref with no configured remote', async () => {
    const root = await makeRepo([]);
    const sha = git(root, ['rev-parse', 'feat/a']);
    git(root, ['update-ref', 'refs/remotes/tmp/feat/a', sha]);
    const base = await resolveRefWorktreeBase({
      workspaceCwd: root,
      baseRef: 'tmp/feat/a',
    });
    expect(base?.branch).toBe('feat/a');
  });

  it('normalizes a remote HEAD ref to no branch', async () => {
    const root = await makeRepo(['origin']);
    const sha = git(root, ['rev-parse', 'feat/a']);
    git(root, ['update-ref', '--no-deref', 'refs/remotes/origin/HEAD', sha]);
    const base = await resolveRefWorktreeBase({
      workspaceCwd: root,
      baseRef: 'origin/HEAD',
    });
    expect(base).not.toBeNull();
    expect(base?.branch).toBe('');
  });
});

describe('resolveSessionWorktreeBase plain base determinism', () => {
  async function writeTranscript(
    root: string,
    cwds: readonly string[],
    markerCwd: string | null = cwds[cwds.length - 1] ?? null,
  ): Promise<string> {
    const chats = path.join(root, 'chats');
    await fs.mkdir(chats, { recursive: true });
    const filePath = path.join(chats, `${SESSION_ID}.jsonl`);
    await fs.writeFile(
      filePath,
      cwds
        .map((cwd) =>
          JSON.stringify({ sessionId: SESSION_ID, type: 'user', cwd }),
        )
        .join('\n') + '\n',
    );
    if (markerCwd !== null) {
      expect(
        writeSessionCwdSidecar(
          sessionCwdSidecarPathForTranscript(filePath),
          markerCwd,
        ),
      ).toBe(true);
    }
    return filePath;
  }

  function service(
    root: string,
    item: { cwd: string; filePath: string } | null,
  ) {
    return {
      getWorktreeSessionPath: (sessionId: string) =>
        path.join(root, 'chats', `${sessionId}.worktree.json`),
      readCatalogSessionItem: async (
        sessionId: string,
        archiveState: string,
      ) => {
        expect(sessionId).toBe(SESSION_ID);
        expect(archiveState).toBe('active');
        return item;
      },
    } as unknown as SessionService;
  }

  const coldBridge = {
    getSessionExecutionSnapshot(sessionId: string) {
      throw new SessionNotFoundError(sessionId);
    },
  } as unknown as AcpSessionBridge;

  function liveBridge(
    root: string,
    effectiveCwd: string = root,
  ): AcpSessionBridge {
    return {
      getSessionExecutionSnapshot: () => ({
        workspaceCwd: root,
        effectiveCwd,
      }),
    } as unknown as AcpSessionBridge;
  }

  it('resolves a worktree-less base identically while live and after a restart', async () => {
    const root = await makeRepo(['origin']);
    const filePath = await writeTranscript(root, [root]);
    const args = {
      workspaceCwd: root,
      baseSessionId: SESSION_ID,
      service: service(root, { cwd: root, filePath }),
    };
    const live = await resolveSessionWorktreeBase({
      ...args,
      bridge: liveBridge(root),
    });
    const cold = await resolveSessionWorktreeBase({
      ...args,
      bridge: coldBridge,
    });
    expect(live).not.toBeNull();
    expect(cold).toEqual(live);
  });

  it('refuses a cold base whose durable marker moved to another checkout', async () => {
    const root = await makeRepo(['origin']);
    const other = await makeRepo(['origin']);
    // The catalog row keeps the creation record's cwd (root); the durable
    // marker carries where /cd moved the session. The cold path must not
    // certify the creation directory as the current checkout.
    const filePath = await writeTranscript(root, [root, other]);
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, { cwd: root, filePath }),
      }),
    ).resolves.toBeNull();
  });

  it('refuses a cold base whose durable cwd marker moved without a later transcript record', async () => {
    const root = await makeRepo(['origin']);
    const other = await makeRepo(['origin']);
    // /cd updates the marker without appending a transcript record, so the
    // transcript still looks stationary at the creation directory.
    const filePath = await writeTranscript(root, [root], other);
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, { cwd: root, filePath }),
      }),
    ).resolves.toBeNull();
  });

  it('refuses a cold base with no durable cwd marker', async () => {
    const root = await makeRepo(['origin']);
    const filePath = await writeTranscript(root, [root], null);
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, { cwd: root, filePath }),
      }),
    ).resolves.toBeNull();
  });

  it('refuses a cold base whose durable cwd marker is unreadable or invalid', async () => {
    const root = await makeRepo(['origin']);
    const filePath = await writeTranscript(root, [root], null);
    await fs.writeFile(
      sessionCwdSidecarPathForTranscript(filePath),
      'not json',
    );
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, { cwd: root, filePath }),
      }),
    ).resolves.toBeNull();
  });

  it('resolves a stationary base whose marker points at a workspace subdirectory identically live and cold', async () => {
    const root = await makeRepo(['origin']);
    const subdir = path.join(root, 'packages');
    await fs.mkdir(subdir);
    const filePath = await writeTranscript(root, [root], subdir);
    const args = {
      workspaceCwd: root,
      baseSessionId: SESSION_ID,
      service: service(root, { cwd: root, filePath }),
    };
    const live = await resolveSessionWorktreeBase({
      ...args,
      bridge: liveBridge(root, subdir),
    });
    const cold = await resolveSessionWorktreeBase({
      ...args,
      bridge: coldBridge,
    });
    expect(live).not.toBeNull();
    expect(cold).toEqual(live);
  });

  it('resolves a sibling path inside a repository whose workspace is a subdirectory', async () => {
    const root = await makeRepo(['origin']);
    const workspaceDir = path.join(root, 'pkg', 'app');
    const siblingDir = path.join(root, 'pkg', 'lib');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });
    const filePath = await writeTranscript(
      workspaceDir,
      [workspaceDir],
      siblingDir,
    );
    const args = {
      workspaceCwd: workspaceDir,
      baseSessionId: SESSION_ID,
      service: service(workspaceDir, { cwd: workspaceDir, filePath }),
    };
    const live = await resolveSessionWorktreeBase({
      ...args,
      bridge: liveBridge(workspaceDir, siblingDir),
    });
    const cold = await resolveSessionWorktreeBase({
      ...args,
      bridge: coldBridge,
    });
    expect(live).not.toBeNull();
    expect(cold).toEqual(live);
  });

  it('refuses a cold base whose marker points at a nested repository', async () => {
    const root = await makeRepo(['origin']);
    const nested = path.join(root, 'nested');
    await fs.mkdir(nested);
    git(nested, ['init', '-q', '-b', 'main']);
    git(nested, ['config', 'user.name', 'Qwen Test']);
    git(nested, ['config', 'user.email', 'qwen@example.invalid']);
    git(nested, ['config', 'commit.gpgsign', 'false']);
    const emptyHooks = path.join(nested, '.git', 'empty-hooks');
    await fs.mkdir(emptyHooks, { recursive: true });
    git(nested, ['config', 'core.hooksPath', emptyHooks]);
    git(nested, ['commit', '--allow-empty', '-qm', 'nested']);
    const filePath = await writeTranscript(root, [root], nested);
    const args = {
      workspaceCwd: root,
      baseSessionId: SESSION_ID,
      service: service(root, { cwd: root, filePath }),
    };
    await expect(
      resolveSessionWorktreeBase({ ...args, bridge: coldBridge }),
    ).resolves.toBeNull();
    await expect(
      resolveSessionWorktreeBase({
        ...args,
        bridge: liveBridge(root, nested),
      }),
    ).resolves.toBeNull();
  });

  it('refuses a cold base whose durable marker names another checkout regardless of catalog cwd', async () => {
    const root = await makeRepo(['origin']);
    const other = await makeRepo(['origin']);
    const filePath = await writeTranscript(root, [other]);
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, { cwd: other, filePath }),
      }),
    ).resolves.toBeNull();
  });

  it('still refuses a cold base with no active transcript', async () => {
    const root = await makeRepo(['origin']);
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, null),
      }),
    ).resolves.toBeNull();
  });

  it('refuses a cold base whose readable worktree sidecar is invalid', async () => {
    const root = await makeRepo(['origin']);
    const filePath = await writeTranscript(root, [root]);
    await fs.writeFile(
      path.join(root, 'chats', `${SESSION_ID}.worktree.json`),
      'not json',
    );
    await expect(
      resolveSessionWorktreeBase({
        bridge: coldBridge,
        workspaceCwd: root,
        baseSessionId: SESSION_ID,
        service: service(root, { cwd: root, filePath }),
      }),
    ).resolves.toBeNull();
  });
});
