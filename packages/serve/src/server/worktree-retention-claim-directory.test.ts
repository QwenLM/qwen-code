/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as atomicFiles from '@qwen-code/qwen-code-core/atomicFileWrite';
import * as noFollow from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import * as claimsModule from './worktree-retention-claims.js';
import {
  evaluateRemovedWorkspaceRetentionClaim,
  persistRemovedWorkspaceRetentionClaims,
  REMOVED_WORKSPACE_CLAIM_DIR,
} from './worktree-retention-claims.js';
import {
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
} from './worktree-orphan-cleanup.js';
import { RetentionClaimDirectory } from './worktree-retention-claim-directory.js';

function claimDirectory(worktreePath: string): string {
  const admin = execFileSync(
    'git',
    ['-C', worktreePath, 'rev-parse', '--absolute-git-dir'],
    { encoding: 'utf8' },
  ).trim();
  return path.join(admin, REMOVED_WORKSPACE_CLAIM_DIR);
}

function markerFiles(worktreePath: string): string[] {
  return fs
    .readdirSync(claimDirectory(worktreePath))
    .filter((entry) => entry.endsWith('.json'));
}

describe('retention claim integrity and directory ownership', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-claim-directory-')),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['empty', 'nonce'] as const)(
    'does not delete a semantically corrupt claim (%s)',
    async (kind) => {
      const target = makeRetentionRepo(root, 'semantic-claim');
      const retained = await makeRetainedSession(target, {
        slug: 'retained-claim',
        dirty: true,
      });
      await persistRemovedWorkspaceRetentionClaims(target.runtime);
      const directory = claimDirectory(retained.worktreePath);
      const original = markerFiles(retained.worktreePath)[0]!;
      const corrupt = path.join(directory, '000.json');
      const payload = JSON.parse(
        fs.readFileSync(path.join(directory, original), 'utf8'),
      ) as { nonce: string; sidecarDirs: string[] };
      if (kind === 'empty') payload.sidecarDirs = [];
      else payload.nonce = 'incorrect-nonce';
      fs.renameSync(path.join(directory, original), corrupt);
      fs.writeFileSync(corrupt, JSON.stringify(payload));

      await expect(
        evaluateRemovedWorkspaceRetentionClaim(retained.worktreePath),
      ).resolves.toContain('invalid retention claim');
      expect(fs.existsSync(corrupt)).toBe(true);
    },
    60_000,
  );

  it('refuses a well-formed claim rebound to another checkout', async () => {
    const target = makeRetentionRepo(root, 'bound-checkout');
    const retained = await makeRetainedSession(target, {
      slug: 'retained-claim',
      dirty: true,
    });
    const other = await makeRetainedSession(target, { slug: 'other-checkout' });
    await persistRemovedWorkspaceRetentionClaims(target.runtime);
    fs.cpSync(
      claimDirectory(retained.worktreePath),
      claimDirectory(other.worktreePath),
      {
        recursive: true,
      },
    );

    const directory = claimDirectory(other.worktreePath);
    const ordinary = markerFiles(other.worktreePath).find((entry) => {
      const claim = JSON.parse(
        fs.readFileSync(path.join(directory, entry), 'utf8'),
      ) as { worktreePath: string };
      return claim.worktreePath === fs.realpathSync(other.worktreePath);
    });
    expect(ordinary).toBeDefined();
    const deferred = path.join(directory, `${ordinary}.deferred`);
    fs.renameSync(path.join(directory, ordinary!), deferred);
    try {
      await expect(
        evaluateRemovedWorkspaceRetentionClaim(other.worktreePath),
      ).resolves.toContain('another checkout');
    } finally {
      fs.renameSync(deferred, path.join(directory, ordinary!));
    }
    expect(markerFiles(other.worktreePath)).toHaveLength(2);
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'does not rollback through a replaced parent directory',
    async () => {
      const target = makeRetentionRepo(root, 'rollback-swap');
      const retained = await makeRetainedSession(target, {
        slug: 'retained-claim',
        dirty: true,
      });
      const pending = await persistRemovedWorkspaceRetentionClaims(
        target.runtime,
      );
      const directory = claimDirectory(retained.worktreePath);
      const moved = `${directory}-moved`;
      const outside = fs.mkdtempSync(path.join(root, 'outside-'));
      const [marker] = markerFiles(retained.worktreePath);
      fs.renameSync(directory, moved);
      fs.symlinkSync(outside, directory, 'junction');
      const witness = path.join(outside, marker!);
      fs.copyFileSync(path.join(moved, marker!), witness);
      const original = fs.readFileSync(witness, 'utf8');

      await expect(pending.rollback()).rejects.toThrow();
      expect(fs.readFileSync(witness, 'utf8')).toBe(original);
      expect(fs.existsSync(path.join(moved, marker!))).toBe(true);
    },
    60_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'does not redirect an atomic write after the parent directory is swapped',
    async () => {
      const target = makeRetentionRepo(root, 'write-swap');
      const retained = await makeRetainedSession(target, {
        slug: 'retained-claim',
        dirty: true,
      });
      const directory = claimDirectory(retained.worktreePath);
      const outside = fs.mkdtempSync(path.join(root, 'outside-'));
      const realWrite = atomicFiles.atomicWriteJSON;
      vi.spyOn(atomicFiles, 'atomicWriteJSON').mockImplementation(
        async (...args) => {
          fs.renameSync(directory, `${directory}-moved`);
          fs.symlinkSync(outside, directory, 'junction');
          return realWrite(...args);
        },
      );

      await expect(
        persistRemovedWorkspaceRetentionClaims(target.runtime),
      ).rejects.toThrow('directory identity changed');
      expect(fs.existsSync(retained.sidecarPath)).toBe(true);
      expect(fs.readdirSync(outside)).toEqual([]);
    },
    60_000,
  );

  it.skipIf(process.platform !== 'linux').each(['removed', 'empty'] as const)(
    'fails closed when the opened claim directory becomes %s before enumeration',
    async (shape) => {
      const target = makeRetentionRepo(root, 'directory-enumeration');
      const retained = await makeRetainedSession(target, {
        slug: 'directory-enumeration',
        dirty: true,
      });
      await persistRemovedWorkspaceRetentionClaims(target.runtime);
      const directory = claimDirectory(retained.worktreePath);
      const moved = `${directory}-moved`;
      const realEntries = RetentionClaimDirectory.prototype.entries;
      const entered = vi
        .spyOn(RetentionClaimDirectory.prototype, 'entries')
        .mockImplementation(async function (this: RetentionClaimDirectory) {
          fs.renameSync(directory, moved);
          if (shape === 'empty') fs.mkdirSync(directory);
          return realEntries.call(this);
        });

      const reason = await evaluateRemovedWorkspaceRetentionClaim(
        retained.worktreePath,
      );
      expect(entered).toHaveBeenCalledOnce();
      expect(reason).toEqual(expect.any(String));
      expect(reason).toMatch(/unsafe|unreadable|changed/);
      expect(fs.existsSync(retained.worktreePath)).toBe(true);
      expect(fs.existsSync(retained.sidecarPath)).toBe(true);
      expect(
        fs.readdirSync(moved).filter((entry) => entry.endsWith('.json')),
      ).toHaveLength(1);
    },
    60_000,
  );

  it.skipIf(process.platform !== 'linux').each([false, true] as const)(
    'rejects a FIFO swapped between lstat and open (writer=%s)',
    async (withWriter) => {
      const target = makeRetentionRepo(root, 'fifo-swap');
      const retained = await makeRetainedSession(target, {
        slug: 'fifo-swap',
        dirty: true,
      });
      await persistRemovedWorkspaceRetentionClaims(target.runtime);
      const directory = claimDirectory(retained.worktreePath);
      const [marker] = markerFiles(retained.worktreePath);
      const markerPath = path.join(directory, marker!);
      const realOpen = noFollow.openNoFollow;
      let fifo = markerPath;
      let writer: fs.WriteStream | undefined;
      vi.spyOn(noFollow, 'openNoFollow').mockImplementation(
        async (filePath, ...args) => {
          fifo = path.join(
            fs.realpathSync(path.dirname(filePath)),
            path.basename(filePath),
          );
          fs.unlinkSync(fifo);
          execFileSync('mkfifo', [fifo]);
          if (withWriter) writer = fs.createWriteStream(fifo);
          return realOpen(filePath, ...args);
        },
      );
      const evaluation = evaluateRemovedWorkspaceRetentionClaim(
        retained.worktreePath,
      );
      const settled = evaluation.then((reason) => ({
        outcome: 'settled' as const,
        reason,
      }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), 2000);
      });
      const outcome = await Promise.race([settled, pending]);
      try {
        if (outcome === 'pending') {
          const released = fs.createWriteStream(fifo);
          released.once('open', () => released.destroy());
          await settled;
        }
        expect(outcome).toEqual({
          outcome: 'settled',
          reason: expect.stringContaining('unreadable'),
        });
      } finally {
        clearTimeout(timer);
        writer?.destroy();
      }
      expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
      expect(fs.existsSync(retained.worktreePath)).toBe(true);
      expect(fs.existsSync(retained.sidecarPath)).toBe(true);
    },
    60_000,
  );

  it('rejects a claim whose sidecarDirs changed without re-proving the filename', async () => {
    const target = makeRetentionRepo(root, 'dirs-tamper');
    const retained = await makeRetainedSession(target, {
      slug: 'dirs-tamper',
      dirty: true,
    });
    await persistRemovedWorkspaceRetentionClaims(target.runtime);
    const directory = claimDirectory(retained.worktreePath);
    const [marker] = markerFiles(retained.worktreePath);
    const markerPath = path.join(directory, marker!);
    const payload = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      sidecarDirs: string[];
    };
    payload.sidecarDirs = [
      fs.mkdtempSync(path.join(root, 'empty-a-')),
      fs.mkdtempSync(path.join(root, 'empty-b-')),
    ];
    fs.writeFileSync(markerPath, JSON.stringify(payload));

    const reason = await evaluateRemovedWorkspaceRetentionClaim(
      retained.worktreePath,
    );
    expect(reason).toContain('invalid retention claim');
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(retained.sidecarPath)).toBe(true);
  }, 60_000);

  it('closes the opened claim directory handle when entries() rejects (R4-8)', async () => {
    const target = makeRetentionRepo(root, 'entries-reject');
    const retained = await makeRetainedSession(target, {
      slug: 'entries-reject',
      dirty: true,
    });
    await persistRemovedWorkspaceRetentionClaims(target.runtime);
    const closeSpy = vi.spyOn(RetentionClaimDirectory.prototype, 'close');
    vi.spyOn(
      RetentionClaimDirectory.prototype,
      'entries',
    ).mockRejectedValueOnce(
      Object.assign(new Error('EIO: simulated readdir failure'), {
        code: 'EIO',
      }),
    );

    const reason = await evaluateRemovedWorkspaceRetentionClaim(
      retained.worktreePath,
    );
    expect(reason).toContain('retention claim directory is unsafe');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('contains a claim-evaluation rejection as a blocking reason, never a throw (R7-S4)', async () => {
    const target = makeRetentionRepo(root, 'evaluate-rejects');
    const retained = await makeRetainedSession(target, {
      slug: 'evaluate-rejects',
      dirty: true,
    });
    const plan = await preclassifyWorktreeCleanup(
      target.service,
      retained.id,
      target.repo,
    );
    expect(plan).toBeDefined();
    const spy = vi
      .spyOn(claimsModule, 'evaluateRemovedWorkspaceRetentionClaim')
      .mockRejectedValue(new Error('ENOENT: claims directory vanished'));
    try {
      const verdict = await verifyWorktreeCleanupOwnership(plan!, () => false);
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.reason).toContain(
        'removed-workspace claim evaluation failed',
      );
      expect(verdict.ok === false && verdict.reason).toContain(
        'claims directory vanished',
      );
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it.each(['darwin', 'freebsd', 'openbsd', 'netbsd'] as const)(
    'uses the path-based fallback on %s, where /dev/fd children are unopenable (R7-C2)',
    async (platform) => {
      const target = makeRetentionRepo(root, `fallback-${platform}`);
      const retained = await makeRetainedSession(target, {
        slug: `fallback-${platform}`,
        dirty: true,
      });
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', {
        value: platform,
        configurable: true,
      });
      try {
        // The whole claim round-trip must work through the fallback.
        await persistRemovedWorkspaceRetentionClaims(target.runtime);
        expect(markerFiles(retained.worktreePath)).toHaveLength(1);
        const directory = await RetentionClaimDirectory.open(
          claimDirectory(retained.worktreePath),
        );
        try {
          const name = directory.file(
            path.join(claimDirectory(retained.worktreePath), 'claim.json'),
          );
          expect(name).toBe(
            path.join(claimDirectory(retained.worktreePath), 'claim.json'),
          );
          expect(name.startsWith('/dev/fd/')).toBe(false);
          expect(name.startsWith('/proc/self/fd/')).toBe(false);
          expect(await directory.entries()).toEqual(
            markerFiles(retained.worktreePath),
          );
        } finally {
          await directory.close();
        }
        await expect(
          evaluateRemovedWorkspaceRetentionClaim(retained.worktreePath),
        ).resolves.toBeDefined();
      } finally {
        Object.defineProperty(process, 'platform', original);
      }
    },
    60_000,
  );
});
