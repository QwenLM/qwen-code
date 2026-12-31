/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { writeRuntimeStatus } from '../utils/runtimeStatus.js';
import {
  clearRuntimeBaseCacheForTesting,
  createSessionRuntimeBaseIndex,
  inspectSessionRuntimeLiveness,
  setRuntimeBaseCacheBoundsForTesting,
} from './worktreeSessionService.js';

const fsObserver = vi.hoisted(() => ({
  enabled: false,
  readdirPaths: [] as string[],
  readFilePaths: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (fsObserver.enabled) {
        fsObserver.readdirPaths.push(path.resolve(String(args[0])));
      }
      return (actual.readdir as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdir,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      if (fsObserver.enabled) {
        fsObserver.readFilePaths.push(path.resolve(String(args[0])));
      }
      return (actual.readFile as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readFile,
  };
});

async function realOrResolved(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  try {
    return await run();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

describe('SessionRuntimeBaseIndex and incremental runtime base cache', () => {
  let tmpRoot: string;
  let runtimeBase: string;
  let repoRoot: string;
  let worktreeRoot: string;

  beforeEach(async () => {
    clearRuntimeBaseCacheForTesting();
    fsObserver.enabled = false;
    fsObserver.readdirPaths = [];
    fsObserver.readFilePaths = [];

    tmpRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-runtime-base-index-'),
    );
    runtimeBase = path.join(tmpRoot, 'runtime-base');
    repoRoot = path.join(tmpRoot, 'repo');
    worktreeRoot = path.join(tmpRoot, 'worktree');
    await fs.mkdir(path.join(runtimeBase, 'projects'), { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.mkdir(worktreeRoot, { recursive: true });
  });

  afterEach(async () => {
    fsObserver.enabled = false;
    vi.restoreAllMocks();
    clearRuntimeBaseCacheForTesting();
    setRuntimeBaseCacheBoundsForTesting();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('eliminates O(W x P) projects scanning when sharing one SessionRuntimeBaseIndex across W lookups', async () => {
    const projectsDir = path.join(runtimeBase, 'projects');
    const projectCount = 60;
    for (let i = 0; i < projectCount; i++) {
      const projDir = path.join(projectsDir, `-tmp-empty-proj-${i}`);
      if (i % 2 === 0) {
        await fs.mkdir(path.join(projDir, 'chats'), { recursive: true });
      } else {
        await fs.mkdir(projDir, { recursive: true });
      }
    }

    // Plant one live record and one dead record in unrelated project dirs
    // outside `roots` to verify accurate detection alongside O(1) misses.
    const liveProjChats = path.join(projectsDir, '-tmp-live-owner', 'chats');
    await fs.mkdir(liveProjChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(liveProjChats, 'session-live.runtime.json'),
      { sessionId: 'session-live', pid: process.pid, workDir: worktreeRoot },
    );
    const deadProjChats = path.join(projectsDir, '-tmp-dead-owner', 'chats');
    await fs.mkdir(deadProjChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(deadProjChats, 'session-dead.runtime.json'),
      { sessionId: 'session-dead', pid: 999_999_999, workDir: worktreeRoot },
    );

    const sessionIds = [
      'session-live',
      'session-dead',
      ...Array.from({ length: 18 }, (_, idx) => `daemon-session-${idx}`),
    ];

    fsObserver.enabled = true;
    const results = await Storage.runWithRuntimeBaseDir(
      runtimeBase,
      repoRoot,
      async () => {
        const index = createSessionRuntimeBaseIndex();
        const out = new Map<string, string>();
        for (const id of sessionIds) {
          out.set(
            id,
            await inspectSessionRuntimeLiveness(id, [repoRoot, worktreeRoot], {
              scanProjectRoots: false,
              runtimeBaseIndex: index,
            }),
          );
        }
        return out;
      },
    );
    fsObserver.enabled = false;

    expect(results.get('session-live')).toBe('active');
    expect(results.get('session-dead')).toBe('inactive');
    for (let i = 0; i < 18; i++) {
      expect(results.get(`daemon-session-${i}`)).toBe('missing');
    }

    const resolvedProjectsDir = await realOrResolved(projectsDir);
    const projectsReaddirs = fsObserver.readdirPaths.filter(
      (p) => p === resolvedProjectsDir || p === path.resolve(projectsDir),
    );
    expect(projectsReaddirs).toHaveLength(1);

    // Every project chats/ directory is read at most once across all 20
    // lookups, not 20 times (would be >= 600 under O(W x P)).
    const chatsReaddirs = fsObserver.readdirPaths.filter((p) =>
      p.endsWith(`${path.sep}chats`),
    );
    expect(chatsReaddirs.length).toBe(projectCount / 2 + 2);
    expect(new Set(chatsReaddirs).size).toBe(chatsReaddirs.length);

    // Only the two genuinely existing `.runtime.json` files are opened and
    // read; the 18 missing daemon sessions trigger zero `.runtime.json` reads.
    const runtimeReadFiles = fsObserver.readFilePaths.filter((p) =>
      p.endsWith('.runtime.json'),
    );
    expect(runtimeReadFiles).toHaveLength(2);
  });

  it('re-reads matched runtime files live on every query instead of caching stale liveness', async () => {
    const liveProjChats = path.join(
      runtimeBase,
      'projects',
      '-tmp-mutating-owner',
      'chats',
    );
    const statusPath = path.join(liveProjChats, 'session-mut.runtime.json');
    await fs.mkdir(liveProjChats, { recursive: true });
    await writeRuntimeStatus(statusPath, {
      sessionId: 'session-mut',
      pid: process.pid,
      workDir: worktreeRoot,
    });

    await Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () => {
      const index = createSessionRuntimeBaseIndex();
      await expect(
        inspectSessionRuntimeLiveness('session-mut', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: index,
        }),
      ).resolves.toBe('active');

      // Corrupt the record in place (without changing directory entries):
      // the same index must still read the file live and fail closed.
      await fs.writeFile(statusPath, '{corrupt', 'utf8');
      await expect(
        inspectSessionRuntimeLiveness('session-mut', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: index,
        }),
      ).resolves.toBe('unknown');
    });
  });

  it('guards against same-tick racy writes before settling, skips readdir once settled, and invalidates on new files', async () => {
    const projectsDir = path.join(runtimeBase, 'projects');
    const emptyChats = path.join(projectsDir, '-tmp-settle-chats', 'chats');
    const noChatsProj = path.join(projectsDir, '-tmp-settle-no-chats');
    await fs.mkdir(emptyChats, { recursive: true });
    await fs.mkdir(noChatsProj, { recursive: true });

    let fakeMonoNs = 10_000_000_000n;
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => fakeMonoNs);

    await Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () => {
      // 1. First scan populates cache (unsettled).
      await expect(
        inspectSessionRuntimeLiveness('racy-owner', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: createSessionRuntimeBaseIndex(),
        }),
      ).resolves.toBe('missing');

      // Immediately write a new `.runtime.json` without advancing time
      // (simulating a same-tick write where coarse FS mtime might not move).
      await writeRuntimeStatus(
        path.join(emptyChats, 'racy-owner.runtime.json'),
        { sessionId: 'racy-owner', pid: process.pid, workDir: worktreeRoot },
      );
      await expect(
        inspectSessionRuntimeLiveness('racy-owner', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: createSessionRuntimeBaseIndex(),
        }),
      ).resolves.toBe('active');

      // Remove the record and let both directories settle across the 2s guard.
      await fs.rm(path.join(emptyChats, 'racy-owner.runtime.json'));
      await expect(
        inspectSessionRuntimeLiveness(
          'settled-check',
          [repoRoot, worktreeRoot],
          {
            scanProjectRoots: false,
            runtimeBaseIndex: createSessionRuntimeBaseIndex(),
          },
        ),
      ).resolves.toBe('missing');

      // Advance monotonic clock past the 2s settle window and run the
      // confirmation scan that promotes unchanged directories to `settled`.
      fakeMonoNs += 3_000_000_000n;
      await expect(
        inspectSessionRuntimeLiveness(
          'settled-check',
          [repoRoot, worktreeRoot],
          {
            scanProjectRoots: false,
            runtimeBaseIndex: createSessionRuntimeBaseIndex(),
          },
        ),
      ).resolves.toBe('missing');

      // Now settled: a fresh index must NOT call readdir on emptyChats.
      fsObserver.readdirPaths = [];
      fsObserver.enabled = true;
      await expect(
        inspectSessionRuntimeLiveness(
          'settled-check',
          [repoRoot, worktreeRoot],
          {
            scanProjectRoots: false,
            runtimeBaseIndex: createSessionRuntimeBaseIndex(),
          },
        ),
      ).resolves.toBe('missing');
      fsObserver.enabled = false;
      expect(fsObserver.readdirPaths).not.toContain(path.resolve(emptyChats));

      // Creating a new `.runtime.json` inside a settled `chats/` dir updates
      // its mtime/ctime and invalidates the cache immediately.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await writeRuntimeStatus(
        path.join(emptyChats, 'post-settle-live.runtime.json'),
        {
          sessionId: 'post-settle-live',
          pid: process.pid,
          workDir: worktreeRoot,
        },
      );
      await expect(
        inspectSessionRuntimeLiveness(
          'post-settle-live',
          [repoRoot, worktreeRoot],
          {
            scanProjectRoots: false,
            runtimeBaseIndex: createSessionRuntimeBaseIndex(),
          },
        ),
      ).resolves.toBe('active');

      // Creating `chats/` inside a settled `project-no-chats` dir updates the
      // project dir mtime/ctime and invalidates the cache immediately.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const newChats = path.join(noChatsProj, 'chats');
      await fs.mkdir(newChats, { recursive: true });
      await writeRuntimeStatus(
        path.join(newChats, 'born-chats-live.runtime.json'),
        {
          sessionId: 'born-chats-live',
          pid: process.pid,
          workDir: worktreeRoot,
        },
      );
      await expect(
        inspectSessionRuntimeLiveness(
          'born-chats-live',
          [repoRoot, worktreeRoot],
          {
            scanProjectRoots: false,
            runtimeBaseIndex: createSessionRuntimeBaseIndex(),
          },
        ),
      ).resolves.toBe('active');
    });
  });

  it('fails closed as unknown when a project chats path is not a directory or unreadable, while active still wins', async () => {
    const projectsDir = path.join(runtimeBase, 'projects');
    const badProj = path.join(projectsDir, '-tmp-bad-chats');
    await fs.mkdir(badProj, { recursive: true });
    await fs.writeFile(path.join(badProj, 'chats'), 'not-a-directory', 'utf8');

    const goodChats = path.join(projectsDir, '-tmp-good-chats', 'chats');
    await fs.mkdir(goodChats, { recursive: true });
    await writeRuntimeStatus(path.join(goodChats, 'active-wins.runtime.json'), {
      sessionId: 'active-wins',
      pid: process.pid,
      workDir: worktreeRoot,
    });

    await Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () => {
      const index = createSessionRuntimeBaseIndex();
      await expect(
        inspectSessionRuntimeLiveness('missing-id', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: index,
        }),
      ).resolves.toBe('unknown');
      await expect(
        inspectSessionRuntimeLiveness('active-wins', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: index,
        }),
      ).resolves.toBe('active');
    });

    // When non-root on POSIX, also verify chmod 000 on a settled chats dir
    // breaks the cache via ctime change and fails closed.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await fs.rm(badProj, { recursive: true, force: true });
      const lockedChats = path.join(projectsDir, '-tmp-locked', 'chats');
      await fs.mkdir(lockedChats, { recursive: true });

      let fakeMonoNs = 10_000_000_000n;
      vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => fakeMonoNs);

      try {
        await Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () => {
          await expect(
            inspectSessionRuntimeLiveness('check-lock', [repoRoot], {
              scanProjectRoots: false,
              runtimeBaseIndex: createSessionRuntimeBaseIndex(),
            }),
          ).resolves.toBe('missing');
          fakeMonoNs += 3_000_000_000n;
          await expect(
            inspectSessionRuntimeLiveness('check-lock', [repoRoot], {
              scanProjectRoots: false,
              runtimeBaseIndex: createSessionRuntimeBaseIndex(),
            }),
          ).resolves.toBe('missing');

          await fs.chmod(lockedChats, 0o000);
          await expect(
            inspectSessionRuntimeLiveness('check-lock', [repoRoot], {
              scanProjectRoots: false,
              runtimeBaseIndex: createSessionRuntimeBaseIndex(),
            }),
          ).resolves.toBe('unknown');
        });
      } finally {
        await fs.chmod(lockedChats, 0o755);
      }
    }
  });

  it('avoids re-reading a chats directory seeded via seedChatsDirectory while preserving runtime detection', async () => {
    const seededChats = path.join(
      runtimeBase,
      'projects',
      '-tmp-seeded',
      'chats',
    );
    await fs.mkdir(seededChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(seededChats, 'seeded-live.runtime.json'),
      { sessionId: 'seeded-live', pid: process.pid, workDir: worktreeRoot },
    );

    const existingEntries = await fs.readdir(seededChats);

    fsObserver.enabled = true;
    await Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () => {
      const index = createSessionRuntimeBaseIndex();
      index.seedChatsDirectory(seededChats, existingEntries);
      await expect(
        inspectSessionRuntimeLiveness('seeded-live', [repoRoot, worktreeRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: index,
        }),
      ).resolves.toBe('active');
    });
    fsObserver.enabled = false;
    const resolvedSeededChats = await realOrResolved(seededChats);
    expect(fsObserver.readdirPaths).not.toContain(resolvedSeededChats);
    expect(fsObserver.readdirPaths).not.toContain(path.resolve(seededChats));
  });

  it('rechecks a dangling chats symlink once its target directory is restored', async () => {
    const projectsDir = path.join(runtimeBase, 'projects');
    const projDir = path.join(projectsDir, '-tmp-dangling-owner');
    const restoredChats = path.join(tmpRoot, 'restored-chats');
    await fs.mkdir(projDir, { recursive: true });
    await fs.symlink(restoredChats, path.join(projDir, 'chats'));

    let fakeMonoNs = 10_000_000_000n;
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => fakeMonoNs);
    const scan = async () =>
      Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () =>
        inspectSessionRuntimeLiveness(
          'restored-live',
          [repoRoot, worktreeRoot],
          { scanProjectRoots: false },
        ),
      );

    await expect(scan()).resolves.toBe('missing');
    fakeMonoNs += 3_000_000_000n;
    await expect(scan()).resolves.toBe('missing');

    await fs.mkdir(restoredChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(restoredChats, 'restored-live.runtime.json'),
      {
        sessionId: 'restored-live',
        pid: process.pid,
        workDir: worktreeRoot,
      },
    );
    await expect(scan()).resolves.toBe('active');
    await expect(scan()).resolves.toBe('active');
  });

  it('deduplicates runtime base and project aliases pointing to the same physical directory', async () => {
    const aliasRoot = path.join(tmpRoot, 'alias-root');
    await fs.symlink(tmpRoot, aliasRoot);
    const chatsDir = path.join(
      runtimeBase,
      'projects',
      '-tmp-alias-proj',
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    await writeRuntimeStatus(path.join(chatsDir, 'alias-dead.runtime.json'), {
      sessionId: 'alias-dead',
      pid: 999_999_999,
      workDir: worktreeRoot,
    });
    const aliasBase = path.join(aliasRoot, 'runtime-base');
    const aliasRepo = path.join(aliasRoot, 'repo');
    const aliasWorktree = path.join(aliasRoot, 'worktree');

    fsObserver.enabled = true;
    const result = await Storage.runWithRuntimeBaseDir(
      aliasBase,
      aliasRepo,
      async () =>
        inspectSessionRuntimeLiveness(
          'alias-dead',
          [aliasRepo, aliasWorktree],
          {
            scanProjectRoots: false,
            runtimeBaseIndex: createSessionRuntimeBaseIndex(),
          },
        ),
    );
    fsObserver.enabled = false;

    expect(result).toBe('inactive');
    const realProjectsDir = await realOrResolved(
      path.join(runtimeBase, 'projects'),
    );
    const realChatsDir = await realOrResolved(chatsDir);
    expect(
      fsObserver.readdirPaths.filter(
        (p) =>
          p === realProjectsDir ||
          p === path.resolve(path.join(aliasBase, 'projects')),
      ),
    ).toHaveLength(1);
    expect(
      fsObserver.readdirPaths.filter(
        (p) =>
          p === realChatsDir ||
          p ===
            path.resolve(
              path.join(aliasBase, 'projects', '-tmp-alias-proj', 'chats'),
            ),
      ),
    ).toHaveLength(1);
    expect(
      fsObserver.readFilePaths.filter((p) =>
        p.endsWith('alias-dead.runtime.json'),
      ),
    ).toHaveLength(1);
  });

  it('keeps distinct case-sensitive runtime base directories on darwin and win32', async () => {
    const upperBase = path.join(tmpRoot, 'Storage');
    const lowerBase = path.join(tmpRoot, 'storage');
    await fs.mkdir(upperBase, { recursive: true });
    await fs.mkdir(lowerBase, { recursive: true });
    const [upperStat, lowerStat] = await Promise.all([
      fs.stat(upperBase),
      fs.stat(lowerBase),
    ]);
    if (upperStat.dev === lowerStat.dev && upperStat.ino === lowerStat.ino) {
      return;
    }

    const caseRepo = path.join(tmpRoot, 'case-repo');
    const caseWorktree = path.join(tmpRoot, 'case-worktree');
    await fs.mkdir(caseRepo, { recursive: true });
    await fs.mkdir(caseWorktree, { recursive: true });
    await fs.symlink(upperBase, path.join(caseRepo, '.runtime'));
    await fs.symlink(lowerBase, path.join(caseWorktree, '.runtime'));

    const lowerChats = path.join(
      lowerBase,
      'projects',
      '-tmp-lower-only',
      'chats',
    );
    await fs.mkdir(lowerChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(lowerChats, 'case-sensitive-live.runtime.json'),
      {
        sessionId: 'case-sensitive-live',
        pid: process.pid,
        pidNs: null,
        workDir: caseWorktree,
      },
    );

    const repoRuntimeBase = path.join(caseRepo, '.runtime');
    const scan = async (useIndex: boolean) =>
      Storage.runWithRuntimeBaseDir(repoRuntimeBase, caseRepo, async () =>
        inspectSessionRuntimeLiveness(
          'case-sensitive-live',
          [caseRepo, caseWorktree],
          {
            scanProjectRoots: false,
            ...(useIndex
              ? { runtimeBaseIndex: createSessionRuntimeBaseIndex() }
              : {}),
          },
        ),
      );

    await withPlatform('darwin', async () => {
      await expect(scan(true)).resolves.toBe('active');
      await expect(scan(false)).resolves.toBe('active');
    });
    await withPlatform('win32', async () => {
      await expect(scan(true)).resolves.toBe('active');
    });
  });

  it('evicts the oldest per-base project entry when maxEntriesPerBase is exceeded', async () => {
    setRuntimeBaseCacheBoundsForTesting({ maxEntriesPerBase: 2 });
    let fakeMonoNs = 10_000_000_000n;
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => fakeMonoNs);
    const projectsDir = path.join(runtimeBase, 'projects');
    const chatsDirs = ['a', 'b', 'c'].map((suffix) =>
      path.join(projectsDir, `-tmp-cap-${suffix}`, 'chats'),
    );
    for (const chats of chatsDirs) {
      await fs.mkdir(chats, { recursive: true });
    }
    const scan = async () => {
      await Storage.runWithRuntimeBaseDir(runtimeBase, repoRoot, async () => {
        await inspectSessionRuntimeLiveness('missing-cap', [repoRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: createSessionRuntimeBaseIndex(),
        });
      });
    };

    fsObserver.enabled = true;
    await scan();
    fakeMonoNs += 3_000_000_000n;
    await scan();
    fakeMonoNs += 3_000_000_000n;
    await scan();
    fsObserver.enabled = false;

    const chatsTargets = new Set([
      ...chatsDirs.map((chats) => path.resolve(chats)),
      ...(await Promise.all(chatsDirs.map(realOrResolved))),
    ]);
    const totalChatsReaddirs = fsObserver.readdirPaths.filter((p) =>
      chatsTargets.has(p),
    ).length;
    // With a 2-entry cap at most two projects stay settled across scans, so
    // the third scan must re-read at least one chats dir (total > 6). Without
    // eviction all three settle in scan 2 and scan 3 reads none (total 6).
    expect(totalChatsReaddirs).toBeGreaterThan(6);
  });

  it('evicts the least-recently-used runtime base cache entry beyond maxBases', async () => {
    setRuntimeBaseCacheBoundsForTesting({ maxBases: 2 });
    let fakeMonoNs = 10_000_000_000n;
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => fakeMonoNs);
    const makeBase = async (name: string) => {
      const base = path.join(tmpRoot, name);
      const chats = path.join(base, 'projects', '-proj', 'chats');
      await fs.mkdir(chats, { recursive: true });
      return { base, chats: await realOrResolved(chats) };
    };
    const baseA = await makeBase('base-a');
    const baseB = await makeBase('base-b');
    const baseC = await makeBase('base-c');
    const scan = async (base: string) => {
      await Storage.runWithRuntimeBaseDir(base, repoRoot, async () => {
        await inspectSessionRuntimeLiveness('missing-lru', [repoRoot], {
          scanProjectRoots: false,
          runtimeBaseIndex: createSessionRuntimeBaseIndex(),
        });
      });
    };
    const chatsReadCount = (chats: string) =>
      fsObserver.readdirPaths.filter((p) => p === chats).length;

    fsObserver.enabled = true;
    await scan(baseA.base);
    await scan(baseA.base);
    fakeMonoNs += 3_000_000_000n;
    await scan(baseA.base);
    await scan(baseA.base);
    expect(chatsReadCount(baseA.chats)).toBe(3);

    await scan(baseB.base);
    await scan(baseB.base);
    fakeMonoNs += 3_000_000_000n;
    await scan(baseB.base);
    await scan(baseC.base);
    expect(chatsReadCount(baseC.chats)).toBe(1);

    // baseA was the least recently used base and must have been evicted by
    // baseC, so this scan re-reads its chats dir instead of hitting settled.
    await scan(baseA.base);
    fsObserver.enabled = false;
    expect(chatsReadCount(baseA.chats)).toBe(4);
  });
});
