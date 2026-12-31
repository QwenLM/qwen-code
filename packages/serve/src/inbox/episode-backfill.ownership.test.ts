/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  type InboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInboxEpisodeBackfill,
  type BackfillTrustedRuntime,
  type BackfillWorkspaceDirectory,
} from './episode-backfill.js';
import { createInboxEpisodeStore } from './episode-store.js';
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  sessionRuntimeBaseDir: string,
): BackfillTrustedRuntime {
  return { workspaceId, workspaceCwd, trusted: true, sessionRuntimeBaseDir };
}
function enabledLearning(
  overrides: Partial<InboxAgentLearningSettings> = {},
): InboxAgentLearningSettings {
  return { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true, ...overrides };
}
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
function writePrSidecar(
  runtime: BackfillTrustedRuntime,
  sessionId: string,
  archiveState: 'active' | 'archived',
  content: unknown,
  mtimeMs?: number,
): string {
  const service = new SessionService(runtime.workspaceCwd, {
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
  const prPath = service.getPrSessionPathForArchiveState(
    sessionId,
    archiveState,
  );
  mkdirSync(dirname(prPath), { recursive: true });
  writeFileSync(prPath, JSON.stringify(content), { mode: 0o600 });
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    utimesSync(prPath, sec, sec);
  }
  return prPath;
}
function createOwnershipFixture(
  storeFile: string,
  learning: InboxAgentLearningSettings,
  nowMs: number,
  runtimeA: BackfillTrustedRuntime,
  runtimeB: BackfillTrustedRuntime,
  registry: true | false | BackfillWorkspaceDirectory[] = true,
) {
  const store = createInboxEpisodeStore({
    file: storeFile,
    visible: (ws) => ws === 'ws-a' || ws === 'ws-b',
    learning: () => learning,
    now: () => nowMs,
  });
  const backfill = createInboxEpisodeBackfill({
    store,
    learning: () => learning,
    isWorkspaceAuthorized: (ws) => ws === 'ws-a' || ws === 'ws-b',
    resolveTrustedRuntime: (ws) =>
      ws === 'ws-a' ? runtimeA : ws === 'ws-b' ? runtimeB : undefined,
    resolveWorkspaceRepoUrl: () => 'https://github.com/org/repo-a',
    ...(registry === false
      ? {}
      : {
          listWorkspaceDirectories: () =>
            registry === true ? [runtimeA, runtimeB] : registry,
        }),
    now: () => nowMs,
  });
  return { store, backfill };
}
const ZERO = counts(0, 0, 0);
const ONE = counts(1, 1, 0);
function counts(
  scannedSessions: number,
  addedEpisodes: number,
  skippedDuplicates: number,
) {
  return { scannedSessions, addedEpisodes, skippedDuplicates };
}
describe('episode-backfill ownership', () => {
  it('attributes shared-chatsDir sidecars by recorded cwd and skips ambiguous conflicts', async () => {
    const dir = makeTempDir('backfill-owner-');
    const nowMs = Date.now();
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    const projectB = join(dir, 'project_a');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const runtimeB = makeRuntime('ws-b', projectB, runtimeBaseDir);
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const prPath = writePrSidecar(
      runtimeB,
      sessionId,
      'active',
      [
        {
          number: 201,
          url: 'https://github.com/org/repo-a/pull/201',
          createdAt: new Date(nowMs - 3600_000).toISOString(),
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );
    const cwdPath = join(dirname(prPath), `${sessionId}.cwd.json`);
    writeFileSync(cwdPath, JSON.stringify({ version: 1, cwd: projectB }), {
      mode: 0o600,
    });
    const learning = enabledLearning();
    const createFixture = (
      storeFile: string,
      registry: true | false | BackfillWorkspaceDirectory[] = true,
    ) =>
      createOwnershipFixture(
        storeFile,
        learning,
        nowMs,
        runtimeA,
        runtimeB,
        registry,
      );
    const request = {
      workspaceIds: ['ws-a', 'ws-b'],
      sinceDays: 7,
      maxSessions: 10,
    };
    const owned = createFixture(join(dir, 'episodes-owned.json'));
    expect(await owned.backfill(request)).toEqual(ONE);
    expect(owned.store.list().items).toHaveLength(1);
    expect(owned.store.list().items[0]!.workspaceId).toBe('ws-b');
    writeFileSync(
      cwdPath,
      JSON.stringify({
        version: 1,
        cwd: join(projectB, '.qwen', 'worktrees', 'wt-1'),
      }),
      { mode: 0o600 },
    );
    const worktree = createFixture(join(dir, 'episodes-worktree.json'));
    expect(await worktree.backfill(request)).toEqual(ONE);
    expect(worktree.store.list().items[0]!.workspaceId).toBe('ws-b');
    writeFileSync(
      cwdPath,
      JSON.stringify({
        version: 1,
        cwd: join(projectB, 'sessions', sessionId),
        projectRoot: projectB,
      }),
      { mode: 0o600 },
    );
    const subdirAnchored = createFixture(join(dir, 'episodes-subdir.json'));
    expect(await subdirAnchored.backfill(request)).toEqual(ONE);
    expect(subdirAnchored.store.list().items[0]!.workspaceId).toBe('ws-b');
    writeFileSync(
      cwdPath,
      JSON.stringify({
        version: 1,
        cwd: join(projectB, 'sessions', sessionId),
      }),
      { mode: 0o600 },
    );
    const subdirUnanchored = createFixture(
      join(dir, 'episodes-subdir-unanchored.json'),
    );
    expect(await subdirUnanchored.backfill(request)).toEqual(ZERO);
    expect(subdirUnanchored.store.list().items).toEqual([]);
    rmSync(cwdPath);
    const ambiguous = createFixture(join(dir, 'episodes-ambiguous.json'));
    expect(await ambiguous.backfill(request)).toEqual(ZERO);
    expect(ambiguous.store.list().items).toEqual([]);
    for (const workspaceId of ['ws-a', 'ws-b']) {
      const split = createFixture(
        join(dir, `episodes-split-${workspaceId}.json`),
      );
      expect(
        await split.backfill({ ...request, workspaceIds: [workspaceId] }),
      ).toEqual(ZERO);
      expect(split.store.list().items).toEqual([]);
    }
    const noRegistry = createFixture(
      join(dir, 'episodes-no-registry.json'),
      false,
    );
    expect(
      await noRegistry.backfill({ ...request, workspaceIds: ['ws-a'] }),
    ).toEqual(ZERO);
    expect(noRegistry.store.list().items).toEqual([]);
    const emptyRegistry: BackfillWorkspaceDirectory[] = [];
    const incompleteRegistry: BackfillWorkspaceDirectory[] = [
      { workspaceId: 'ws-a', workspaceCwd: projectA },
      { workspaceId: 'ws-b', workspaceCwd: projectB },
    ];
    const partialIncompleteRegistry: BackfillWorkspaceDirectory[] = [
      {
        workspaceId: 'ws-a',
        workspaceCwd: projectA,
        sessionRuntimeBaseDir: runtimeBaseDir,
      },
      { workspaceId: 'ws-b', workspaceCwd: projectB },
    ];
    for (const [label, registry] of [
      ['empty', emptyRegistry],
      ['incomplete', incompleteRegistry],
      ['partial', partialIncompleteRegistry],
    ] as const) {
      for (const workspaceId of ['ws-a', 'ws-b']) {
        const fixture = createFixture(
          join(dir, `episodes-${label}-${workspaceId}.json`),
          registry,
        );
        expect(
          await fixture.backfill({ ...request, workspaceIds: [workspaceId] }),
        ).toEqual(ZERO);
        expect(fixture.store.list().items).toEqual([]);
      }
    }
  });
  it('skips unowned sidecars when chats directories alias by filesystem identity', async () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('backfill-case-alias-');
    const nowMs = Date.now();
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    const projectB = join(dir, 'project_A');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const runtimeB = makeRuntime('ws-b', projectB, runtimeBaseDir);
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const prPath = writePrSidecar(
      runtimeB,
      sessionId,
      'active',
      [
        {
          number: 202,
          url: 'https://github.com/org/repo-a/pull/202',
          createdAt: new Date(nowMs - 3600_000).toISOString(),
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );
    const serviceA = new SessionService(projectA, { runtimeBaseDir });
    const serviceB = new SessionService(projectB, { runtimeBaseDir });
    const chatsDirA = serviceA.getChatsDirForArchiveState('active');
    const chatsDirB = serviceB.getChatsDirForArchiveState('active');
    if (!existsSync(chatsDirA)) {
      const projectDirA = dirname(chatsDirA);
      const projectDirB = dirname(chatsDirB);
      mkdirSync(dirname(projectDirA), { recursive: true });
      renameSync(projectDirB, projectDirA);
      symlinkSync(projectDirA, projectDirB, 'dir');
    }
    const learning = enabledLearning();
    const createFixture = (
      storeFile: string,
      registry: true | false | BackfillWorkspaceDirectory[] = true,
    ) =>
      createOwnershipFixture(
        storeFile,
        learning,
        nowMs,
        runtimeA,
        runtimeB,
        registry,
      );
    const request = {
      workspaceIds: ['ws-a', 'ws-b'],
      sinceDays: 7,
      maxSessions: 10,
    };
    const zeros = ZERO;
    for (const workspaceIds of [['ws-a'], ['ws-b'], ['ws-a', 'ws-b']]) {
      const fixture = createFixture(
        join(dir, `episodes-${workspaceIds.join('-')}.json`),
      );
      expect(await fixture.backfill({ ...request, workspaceIds })).toEqual(
        zeros,
      );
      expect(fixture.store.list().items).toEqual([]);
    }
    writeFileSync(
      join(dirname(prPath), `${sessionId}.cwd.json`),
      JSON.stringify({ version: 1, cwd: projectB }),
      { mode: 0o600 },
    );
    const ownedB = createFixture(join(dir, 'episodes-owned-b.json'));
    expect(
      await ownedB.backfill({ ...request, workspaceIds: ['ws-b'] }),
    ).toEqual(ONE);
    expect(ownedB.store.list().items[0]!.workspaceId).toBe('ws-b');
    const ownedCombined = createFixture(join(dir, 'episodes-owned-all.json'));
    expect(await ownedCombined.backfill(request)).toEqual(ONE);
    expect(ownedCombined.store.list().items[0]!.workspaceId).toBe('ws-b');
  });
  it('treats a symlinked archive chats directory as shared across workspaces', async () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('backfill-archive-alias-');
    const nowMs = Date.now();
    const runtimeBaseDir = join(dir, 'runtime');
    const projectA = join(dir, 'project-a');
    const projectB = join(dir, 'project-b');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const runtimeA = makeRuntime('ws-a', projectA, runtimeBaseDir);
    const runtimeB = makeRuntime('ws-b', projectB, runtimeBaseDir);
    const sessionId = '44444444-4444-4444-8444-444444444444';
    const prPath = writePrSidecar(
      runtimeB,
      sessionId,
      'archived',
      [
        {
          number: 204,
          url: 'https://github.com/org/repo-a/pull/204',
          createdAt: new Date(nowMs - 3600_000).toISOString(),
          state: 'merged',
          source: 'create',
        },
      ],
      nowMs - 1000,
    );
    const serviceA = new SessionService(projectA, { runtimeBaseDir });
    const serviceB = new SessionService(projectB, { runtimeBaseDir });
    const activeA = serviceA.getChatsDirForArchiveState('active');
    mkdirSync(activeA, { recursive: true });
    symlinkSync(
      serviceB.getChatsDirForArchiveState('archived'),
      serviceA.getChatsDirForArchiveState('archived'),
      'dir',
    );
    const learning = enabledLearning();
    const createFixture = (
      storeFile: string,
      registry: true | false | BackfillWorkspaceDirectory[] = true,
    ) =>
      createOwnershipFixture(
        storeFile,
        learning,
        nowMs,
        runtimeA,
        runtimeB,
        registry,
      );
    const zeros = ZERO;
    for (const workspaceIds of [['ws-a'], ['ws-b'], ['ws-a', 'ws-b']]) {
      const fixture = createFixture(
        join(dir, `episodes-${workspaceIds.join('-')}.json`),
      );
      expect(
        await fixture.backfill({
          workspaceIds,
          sinceDays: 7,
          maxSessions: 10,
        }),
      ).toEqual(zeros);
      expect(fixture.store.list().items).toEqual([]);
    }
    rmSync(serviceA.getChatsDirForArchiveState('archived'));
    mkdirSync(serviceA.getChatsDirForArchiveState('archived'), {
      recursive: true,
    });
    for (const [workspaceIds, expected] of [
      [['ws-a'], zeros],
      [['ws-b'], ONE],
    ] as const) {
      const fixture = createFixture(
        join(dir, `episodes-independent-${workspaceIds.join('-')}.json`),
      );
      expect(
        await fixture.backfill({
          workspaceIds: [...workspaceIds],
          sinceDays: 7,
          maxSessions: 10,
        }),
      ).toEqual(expected);
    }
    writeFileSync(
      join(dirname(prPath), `${sessionId}.cwd.json`),
      JSON.stringify({ version: 1, cwd: projectB }),
      { mode: 0o600 },
    );
    for (const [workspaceIds, expected, workspaceId] of [
      [['ws-a'], zeros, undefined],
      [['ws-b'], counts(1, 1, 0), 'ws-b'],
      [['ws-a', 'ws-b'], counts(1, 1, 0), 'ws-b'],
    ] as const) {
      const fixture = createFixture(
        join(dir, `episodes-owned-${workspaceIds.join('-')}.json`),
      );
      expect(
        await fixture.backfill({
          workspaceIds: [...workspaceIds],
          sinceDays: 7,
          maxSessions: 10,
        }),
      ).toEqual(expected);
      if (workspaceId) {
        expect(fixture.store.list().items[0]!.workspaceId).toBe(workspaceId);
      } else {
        expect(fixture.store.list().items).toEqual([]);
      }
    }
  });
});
