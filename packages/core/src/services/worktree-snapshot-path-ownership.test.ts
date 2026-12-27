/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hasWorktreeSnapshotFileForSession,
  isWorktreeSnapshotFileForSessionSync,
} from './worktree-snapshot-prune.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), 'qwen-snapshot-ownership-'),
  );
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('snapshot file ownership', () => {
  it('keeps exact numeric session ownership ahead of the legacy fallback', async () => {
    const sibling = path.join(
      root,
      'sess-owner.dotted.1.1.worktree-snapshot.tar.gz',
    );
    await fs.writeFile(sibling, 'numeric sibling\n');
    expect(await hasWorktreeSnapshotFileForSession(root, 'sess-owner')).toBe(
      false,
    );
    expect(
      await hasWorktreeSnapshotFileForSession(root, 'sess-owner.dotted'),
    ).toBe(true);

    const legacy = path.join(root, 'sess-owner.older.worktree-snapshot.tar.gz');
    await fs.rename(sibling, legacy);
    expect(await hasWorktreeSnapshotFileForSession(root, 'sess-owner')).toBe(
      true,
    );
  });

  it('attributes only parsed regular files to the requested session', async () => {
    const sessionId = 'sess-owner';
    const metaPath = path.join(
      root,
      `${sessionId}.123.9.worktree-snapshot.json`,
    );
    expect(isWorktreeSnapshotFileForSessionSync(metaPath, sessionId)).toBe(
      false,
    );
    await fs.writeFile(metaPath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(metaPath, sessionId)).toBe(
      true,
    );
    expect(
      isWorktreeSnapshotFileForSessionSync(metaPath, 'other-session'),
    ).toBe(false);

    const otherPath = path.join(
      root,
      'other-session.123.9.worktree-snapshot.json',
    );
    await fs.writeFile(otherPath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(otherPath, sessionId)).toBe(
      false,
    );
    const prefixSiblingPath = path.join(
      root,
      `${sessionId}-other.123.9.worktree-snapshot.json`,
    );
    await fs.writeFile(prefixSiblingPath, '{}\n');
    expect(
      isWorktreeSnapshotFileForSessionSync(prefixSiblingPath, sessionId),
    ).toBe(false);
    const archivePath = path.join(
      root,
      `${sessionId}.234.9.worktree-snapshot.tar.gz`,
    );
    await fs.writeFile(archivePath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(archivePath, sessionId)).toBe(
      true,
    );

    const notePath = path.join(
      root,
      `${sessionId}.notes.worktree-snapshot.json`,
    );
    await fs.writeFile(notePath, '{}\n');
    expect(isWorktreeSnapshotFileForSessionSync(notePath, sessionId)).toBe(
      false,
    );

    const directoryPath = path.join(
      root,
      `${sessionId}.456.9.worktree-snapshot.tar.gz`,
    );
    await fs.mkdir(directoryPath);
    expect(isWorktreeSnapshotFileForSessionSync(directoryPath, sessionId)).toBe(
      false,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'propagates a non-ENOENT parent probe error',
    async () => {
      const sessionId = 'sess-owner';
      const parentFile = path.join(root, 'not-a-directory');
      await fs.writeFile(parentFile, 'x');
      expect(() =>
        isWorktreeSnapshotFileForSessionSync(
          path.join(parentFile, `${sessionId}.1.1.worktree-snapshot.json`),
          sessionId,
        ),
      ).toThrow(/ENOTDIR/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not follow a snapshot-shaped symlink to a regular file',
    async () => {
      const sessionId = 'sess-owner';
      const target = path.join(
        root,
        `${sessionId}.123.9.worktree-snapshot.json`,
      );
      await fs.writeFile(target, '{}\n');
      const link = path.join(root, `${sessionId}.456.9.worktree-snapshot.json`);
      await fs.symlink(target, link);
      expect(isWorktreeSnapshotFileForSessionSync(target, sessionId)).toBe(
        true,
      );
      expect(isWorktreeSnapshotFileForSessionSync(link, sessionId)).toBe(false);
    },
  );
});
