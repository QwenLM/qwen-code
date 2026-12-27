/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  collectTrustedDeliveryMetadata,
  MAX_PERSISTED_SUB_SESSION_RESULTS,
  MAX_PERSISTED_SUB_SESSION_RESULT_BYTES,
  MAX_STORED_SUB_SESSION_RESULT_CHARS,
  readSubSessionResult,
  subSessionResultPath,
  writeSubSessionResult,
  type SubSessionDeliverySummary,
  type SubSessionResultIdentity,
} from './sub-session-results.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((dir) =>
        fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
  );
});

const baseIdentity: SubSessionResultIdentity = {
  workspaceId: 'workspace-a',
  parentSessionId: 'parent-1',
  targetSessionId: 'sub-1',
  targetWorkspaceCwd: '/tmp/ws-a',
  taskId: 'sub-1',
};

const delivery: SubSessionDeliverySummary = {
  resultAvailable: true,
  pr: {
    number: 7,
    url: 'https://github.com/example/repo/pull/7',
    state: 'open',
  },
  branch: 'feat/trusted',
  head: '0123456789abcdef0123456789abcdef01234567',
};

function input(overrides: Partial<{ result: string }> = {}) {
  return {
    status: 'completed' as const,
    endTime: 1_700_000_000_000,
    result: overrides.result ?? 'final answer',
    delivery,
  };
}

describe('sub-session result store', () => {
  it('isolates every identity component and verifies identity on read', async () => {
    const root = await makeTempDir('ss-results-identity-');
    await writeSubSessionResult(root, baseIdentity, input());
    const read = await readSubSessionResult(root, baseIdentity);
    expect(read).toMatchObject({
      status: 'ok',
      record: {
        version: 1,
        identity: baseIdentity,
        status: 'completed',
        result: 'final answer',
        delivery,
      },
    });

    const variants: Array<[string, SubSessionResultIdentity]> = [
      ['workspaceId', { ...baseIdentity, workspaceId: 'workspace-b' }],
      ['parentSessionId', { ...baseIdentity, parentSessionId: 'parent-2' }],
      ['targetSessionId', { ...baseIdentity, targetSessionId: 'sub-2' }],
      [
        'targetWorkspaceCwd',
        { ...baseIdentity, targetWorkspaceCwd: '/tmp/ws-b' },
      ],
      ['taskId', { ...baseIdentity, taskId: 'sub-1:round-2' }],
      ['daemonLink', { ...baseIdentity, daemonLink: 'devbox' }],
      ['targetWorkspaceId', { ...baseIdentity, targetWorkspaceId: 'ws-b' }],
    ];
    const paths = new Set([
      subSessionResultPath(root, baseIdentity),
      ...variants.map(([, identity]) => subSessionResultPath(root, identity)),
    ]);
    expect(paths.size).toBe(variants.length + 1);
    for (const [, identity] of variants) {
      await expect(readSubSessionResult(root, identity)).resolves.toEqual({
        status: 'missing',
      });
    }

    // A file copied under one key but carrying another identity is corrupt.
    const filePath = subSessionResultPath(root, baseIdentity);
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<
      string,
      unknown
    >;
    const tampered = { ...raw, identity: variants[1]![1] };
    await fs.writeFile(filePath, JSON.stringify(tampered), 'utf8');
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });
  });

  it('rejects unsafe, oversized, and malformed files', async () => {
    const root = await makeTempDir('ss-results-unsafe-');
    const filePath = subSessionResultPath(root, baseIdentity);
    await fs.mkdir(path.dirname(filePath), { recursive: true });

    await fs.writeFile(
      filePath,
      JSON.stringify({ version: 1, identity: baseIdentity }),
    );
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });

    await fs.writeFile(filePath, '{not json');
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });

    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        identity: baseIdentity,
        status: 'completed',
        endTime: 1,
        result: 'x'.repeat(MAX_STORED_SUB_SESSION_RESULT_CHARS + 1),
        delivery,
      }),
    );
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });

    await fs.writeFile(
      filePath,
      Buffer.alloc(MAX_PERSISTED_SUB_SESSION_RESULT_BYTES + 16, 'x'),
    );
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });

    const outside = path.join(root, 'outside.json');
    await writeSubSessionResult(root, baseIdentity, input({ result: 'ok' }));
    await fs.copyFile(filePath, outside);
    await fs.rm(filePath);
    await fs.symlink(outside, filePath);
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });
    await fs.rm(filePath);
    const linkPath = path.join(root, 'hardlink.json');
    await fs.link(outside, linkPath);
    await fs.link(linkPath, filePath);
    await expect(readSubSessionResult(root, baseIdentity)).resolves.toEqual({
      status: 'invalid',
    });
    await fs.rm(linkPath);
  });

  it('bounds per-file writes and rejects invalid input', async () => {
    const root = await makeTempDir('ss-results-write-');
    await expect(
      writeSubSessionResult(root, baseIdentity, {
        ...input(),
        result: 'x'.repeat(MAX_STORED_SUB_SESSION_RESULT_CHARS + 1),
      }),
    ).rejects.toThrow(/storage bound/);
    await expect(
      writeSubSessionResult(root, baseIdentity, {
        ...input(),
        delivery: {
          resultAvailable: true,
          pr: { number: 0, url: 'https://github.com/example/repo/pull/0' },
        },
      }),
    ).rejects.toThrow(/delivery summary/);
    await expect(
      writeSubSessionResult(
        root,
        { ...baseIdentity, workspaceId: '' },
        input(),
      ),
    ).rejects.toThrow(/identity/);
  });

  it('prunes oldest result files while keeping the just-written path', async () => {
    const root = await makeTempDir('ss-results-prune-');
    const ids = [1, 2, 3].map((n) => ({
      ...baseIdentity,
      taskId: `sub-${n}`,
      targetSessionId: `sub-${n}`,
    }));
    const paths = ids.map((identity) => subSessionResultPath(root, identity));
    await writeSubSessionResult(root, ids[0]!, input({ result: 'one' }), {
      maxEntries: 2,
      flush: false,
    });
    await fs.utimes(paths[0]!, 1_000, 1_000);
    await writeSubSessionResult(root, ids[1]!, input({ result: 'two' }), {
      maxEntries: 2,
      flush: false,
    });
    await fs.utimes(paths[1]!, 2_000, 2_000);
    await writeSubSessionResult(root, ids[2]!, input({ result: 'three' }), {
      maxEntries: 2,
      flush: false,
    });
    const dir = path.dirname(paths[0]!);
    expect((await fs.readdir(dir)).sort()).toEqual(
      [path.basename(paths[1]!), path.basename(paths[2]!)].sort(),
    );
    await expect(readSubSessionResult(root, ids[0]!)).resolves.toEqual({
      status: 'missing',
    });
    await expect(readSubSessionResult(root, ids[2]!)).resolves.toMatchObject({
      status: 'ok',
      record: { result: 'three' },
    });
    expect(MAX_PERSISTED_SUB_SESSION_RESULTS).toBe(256);
  });
});

describe('trusted delivery metadata collection', () => {
  const summary = {
    sessionId: 'sub-1',
    workspaceCwd: '/tmp/ws-a',
    createdAt: '2026-12-15T00:00:00.000Z',
    parentSessionId: 'parent-1',
    clientCount: 1,
    hasActivePrompt: false,
    worktree: {
      slug: 'trusted',
      path: '/nonexistent/trusted-worktree',
      branch: 'feat/trusted',
      baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    prs: [
      {
        number: 42,
        url: 'https://github.com/example/repo/pull/42',
        state: 'open' as const,
        source: 'create' as const,
        headRefName: 'feat/trusted',
        activity: {
          observedAt: '2026-12-15T00:00:00.000Z',
          headSha: 'abcdef0123456789abcdef0123456789abcdef01',
        },
      },
      {
        number: 99,
        url: 'https://github.com/example/repo/pull/99',
        state: 'open' as const,
        source: 'review' as const,
      },
    ],
  } as unknown as BridgeSessionSummary;
  const bridge = {
    getSessionSummary: () => summary,
    getSessionExecutionSnapshot: () => ({
      workspaceCwd: '/tmp/ws-a',
      effectiveCwd: '/tmp/ws-a',
      worktree: summary.worktree,
    }),
  } as unknown as AcpSessionBridge;

  it('uses the latest own PR and trusted branch/head, ignoring review bindings', async () => {
    await expect(
      collectTrustedDeliveryMetadata({
        bridge,
        sessionId: 'sub-1',
        parentSessionId: 'parent-1',
        workspaceCwd: '/tmp/ws-a',
      }),
    ).resolves.toEqual({
      pr: {
        number: 42,
        url: 'https://github.com/example/repo/pull/42',
        state: 'open',
      },
      branch: 'feat/trusted',
      head: 'abcdef0123456789abcdef0123456789abcdef01',
    });
  });

  it('rejects mismatched ownership/workspace summaries and linked records', async () => {
    const options = {
      bridge,
      sessionId: 'sub-1',
      parentSessionId: 'parent-1',
      workspaceCwd: '/tmp/ws-a',
    };
    await expect(
      collectTrustedDeliveryMetadata({
        ...options,
        parentSessionId: 'another-parent',
      }),
    ).resolves.toEqual({});
    await expect(
      collectTrustedDeliveryMetadata({
        ...options,
        workspaceCwd: '/tmp/ws-b',
      }),
    ).resolves.toEqual({});
    await expect(
      collectTrustedDeliveryMetadata({ ...options, linked: true }),
    ).resolves.toEqual({});
  });

  it('falls back to persisted worktree/PR sidecars and a trusted worktree head', async () => {
    const root = await makeTempDir('ss-results-sidecars-');
    const workspaceCwd = path.join(root, 'workspace');
    const runtimeBaseDir = path.join(root, 'runtime');
    const chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const worktreePath = path.join(root, 'worktree');
    await fs.mkdir(worktreePath, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, 'sub-1.worktree.json'),
      JSON.stringify({
        slug: 'sidecar',
        worktreePath,
        worktreeBranch: 'feat/sidecar',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: '',
      }),
    );
    await fs.writeFile(
      path.join(chatsDir, 'sub-1.pr.json'),
      JSON.stringify({
        prs: [
          {
            number: 7,
            url: 'https://github.com/example/repo/pull/7',
            createdAt: '2026-12-15T00:00:00.000Z',
            state: 'open',
            source: 'worktree',
            headRefName: 'feat/pr-sidecar',
            activity: {
              observedAt: '2026-12-15T00:00:00.000Z',
              headSha: '1234567890abcdef',
            },
          },
        ],
      }),
    );
    await expect(
      collectTrustedDeliveryMetadata({
        sessionId: 'sub-1',
        parentSessionId: 'parent-1',
        workspaceCwd,
        runtimeBaseDir,
        readWorktreeHead: async () => 'fedcba9876543210',
      }),
    ).resolves.toEqual({
      pr: {
        number: 7,
        url: 'https://github.com/example/repo/pull/7',
        state: 'open',
      },
      branch: 'feat/sidecar',
      head: 'fedcba9876543210',
    });
  });

  it('reads HEAD from a real worktree checkout when available', async () => {
    const root = await makeTempDir('ss-results-git-');
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    await fs.writeFile(path.join(repo, 'file.txt'), 'hello\n');
    git('add', 'file.txt');
    git('commit', '-q', '-m', 'init');
    const head = git('rev-parse', 'HEAD');
    const summaryWithWorktree = {
      ...summary,
      worktree: {
        slug: 'git',
        path: repo,
        branch: 'feat/git',
      },
      prs: [],
    } as unknown as BridgeSessionSummary;
    const metadata = await collectTrustedDeliveryMetadata({
      bridge: {
        getSessionSummary: () => summaryWithWorktree,
        getSessionExecutionSnapshot: () => {
          throw new Error('not needed');
        },
      } as unknown as AcpSessionBridge,
      sessionId: 'sub-1',
      parentSessionId: 'parent-1',
      workspaceCwd: '/tmp/ws-a',
    });
    expect(metadata).toMatchObject({ branch: 'feat/git', head });
  });
});
