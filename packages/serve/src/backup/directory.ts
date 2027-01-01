/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { openNoFollowRegularFileForRead } from '../no-follow-open.js';

interface DirectoryOptions {
  directory: string;
  repositoryId: string;
  protectedRoots: readonly string[];
}

const metadata = 'repository.json';
const snapshot = /^snapshots\/[0-9a-f]{32}\.enc$/u;
const object = /^objects\/[0-9a-f]{32}\/[0-9a-f]{32}$/u;
const pageSize = 100;

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

async function directoryStat(dir: string) {
  const stat = await lstat(dir, { bigint: true });
  if (!stat.isDirectory() || !stat.ino)
    throw new Error('Unsafe backup directory');
  return stat;
}

async function ensureDirectory(dir: string) {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return directoryStat(dir);
}

function contains(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function resolveProtected(root: string): Promise<string> {
  if (!path.isAbsolute(root))
    throw new Error('Expected absolute protected root');
  try {
    return await realpath(root);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
      path.dirname(root) === root
    )
      throw error;
    return path.join(
      await resolveProtected(path.dirname(root)),
      path.basename(root),
    );
  }
}

async function checkTarget(dir: string, roots: readonly string[]) {
  if (!path.isAbsolute(dir) || dir.split(path.sep).includes('..')) {
    throw new Error('Expected absolute backup directory without traversal');
  }
  const target = path.resolve(dir);
  const home = homedir();
  if (target === path.parse(target).root || !path.relative(home, target)) {
    throw new Error('Unsafe backup target');
  }
  const ancestors = [];
  for (let p = target; p !== path.dirname(p); p = path.dirname(p)) {
    ancestors.push(p);
  }
  for (const ancestor of ancestors.reverse()) await directoryStat(ancestor);
  const canonical = await realpath(target);
  if (!path.relative(await resolveProtected(home), canonical)) {
    throw new Error('Unsafe backup target');
  }
  for (const root of roots) {
    for (const protectedPath of [root, await resolveProtected(root)]) {
      for (const candidate of [target, canonical]) {
        if (
          contains(candidate, protectedPath) ||
          contains(protectedPath, candidate)
        ) {
          throw new Error('Backup target overlaps protected root');
        }
      }
    }
  }
  return target;
}

async function optionalStat(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

const stagingPrefix = '.pending-';

/** The staging name a publisher links from. The read-only doctor reports
 *  residue through this grammar, so a pattern narrower than what storage
 *  accepts would let residue pass as healthy. The pattern derives from the
 *  same prefix `stagingName` writes, and a test drives the real writer. */
export const pendingStaging = new RegExp(
  `^\\${stagingPrefix}[0-9a-f-]{36}$`,
  'u',
);

const stagingName = () => `${stagingPrefix}${randomUUID()}`;

/** Where one repository's snapshots live beneath a backup root. */
export function repositoryRoot(target: string, repositoryId: string) {
  return path.join(target, 'qwen-code', repositoryId);
}

async function regularFile(file: string) {
  const stat = await optionalStat(file);
  if (!stat) return undefined;
  if (!stat.isFile() || !stat.ino) throw new Error('Unsafe backup file');
  if (stat.nlink !== 1n) {
    // A publisher may still own the staging name immediately after link().
    for (const name of await readdir(path.dirname(file))) {
      if (!pendingStaging.test(name)) continue;
      const pending = await optionalStat(path.join(path.dirname(file), name));
      if (pending && stat.nlink === 2n && same(stat, pending)) return stat;
    }
    const current = await lstat(file, { bigint: true });
    if (!same(stat, current) || current.nlink !== 1n)
      throw new Error('Unexpected backup hard link');
  }
  return stat;
}

export class DirectoryBackupStorage {
  private constructor(
    private readonly root: string,
    private readonly directories: Map<string, BigIntStats>,
    private readonly protectedRoots: readonly string[],
    private marker?: BigIntStats,
  ) {}

  static create(options: DirectoryOptions) {
    return this.connect(options, true);
  }

  static open(options: DirectoryOptions) {
    return this.connect(options, false);
  }

  private static async connect(options: DirectoryOptions, create: boolean) {
    const { directory, repositoryId, protectedRoots } = options;
    if (!/^[0-9a-f]{32}$/u.test(repositoryId))
      throw new Error('Invalid repository ID');
    const target = await checkTarget(directory, protectedRoots);
    const root = repositoryRoot(target, repositoryId);
    const namespace = path.dirname(root);
    const dirs = new Map<string, BigIntStats>();
    dirs.set(target, await directoryStat(target));
    dirs.set(
      namespace,
      await (create ? ensureDirectory : directoryStat)(namespace),
    );
    if (create) await mkdir(root, { mode: 0o700 });
    dirs.set(root, await directoryStat(root));
    const marker = await regularFile(path.join(root, metadata));
    if (create === !!marker)
      throw new Error('Unexpected backup repository state');
    for (const name of ['objects', 'snapshots']) {
      const dir = path.join(root, name);
      if (create) await mkdir(dir, { mode: 0o700 });
      dirs.set(dir, await directoryStat(dir));
    }
    return new DirectoryBackupStorage(root, dirs, [...protectedRoots], marker);
  }

  private async verify() {
    await checkTarget(
      path.dirname(path.dirname(this.root)),
      this.protectedRoots,
    );
    for (const [dir, expected] of this.directories) {
      if (!same(expected, await directoryStat(dir)))
        throw new Error('Backup directory changed');
    }
    if (this.marker) {
      const current = await regularFile(path.join(this.root, metadata));
      if (
        !current ||
        !same(current, this.marker) ||
        current.mtimeNs !== this.marker.mtimeNs
      ) {
        throw new Error('Backup repository changed');
      }
    }
  }

  private async locate(key: string, write: boolean) {
    if (key !== metadata && !snapshot.test(key) && !object.test(key))
      throw new Error('Invalid backup key');
    await this.verify();
    if (!this.marker && key !== metadata)
      throw new Error('Missing repository metadata');
    const file = path.join(this.root, key);
    if (object.test(key)) {
      const dir = path.dirname(file);
      if (write) await ensureDirectory(dir);
      else {
        const stat = await optionalStat(dir);
        if (stat && (!stat.isDirectory() || !stat.ino))
          throw new Error('Unsafe object directory');
      }
    }
    return file;
  }

  private metadataAttempts = 0;

  private async rollbackEmptyRepository() {
    await this.verify();
    const names = await readdir(this.root);
    if (
      names.length !== 2 ||
      !names.includes('objects') ||
      !names.includes('snapshots')
    )
      return;
    const children = names.map((name) => path.join(this.root, name));
    for (const dir of children) {
      if ((await readdir(dir)).length) return;
    }
    for (const dir of [...children, this.root]) {
      if (
        !same(this.directories.get(dir)!, await directoryStat(dir)) ||
        this.metadataAttempts !== 1 ||
        this.marker
      )
        return;
      await rmdir(dir);
    }
  }

  async putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    if (key === metadata) this.metadataAttempts++;
    const file = await this.locate(key, true);
    const dir = path.dirname(file);
    const parent = await directoryStat(dir);
    const temp = path.join(dir, stagingName());
    const handle = await open(temp, 'wx', 0o600);
    let rollback = false;
    try {
      await handle.writeFile(data);
      await handle.sync();
      const staged = await handle.stat({ bigint: true });
      await this.verify();
      if (
        !same(parent, await directoryStat(dir)) ||
        !same(staged, await lstat(temp, { bigint: true }))
      ) {
        throw new Error('Backup staging path changed');
      }
      try {
        await link(temp, file);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        rollback = key === metadata && !this.marker && code === 'ENOTSUP';
        if (code !== 'EEXIST' || !(await regularFile(file))) throw error;
        return false;
      }
      if (key === metadata) this.marker = staged;
      return true;
    } finally {
      try {
        const staged = await handle.stat({ bigint: true });
        if (
          same(parent, await directoryStat(dir)) &&
          same(staged, await lstat(temp, { bigint: true }))
        )
          await unlink(temp);
      } finally {
        await handle.close();
      }
      if (rollback) {
        // Preserve the publication error if the repository can no longer be safely removed.
        await this.rollbackEmptyRepository().catch(() => {});
      }
    }
  }

  async get(key: string, maxBytes: number): Promise<Uint8Array | undefined> {
    const file = await this.locate(key, false);
    const expected = await regularFile(file);
    if (!expected) {
      await this.verify();
      return undefined;
    }
    const result = await openNoFollowRegularFileForRead(file);
    if (!result.ok) throw new Error('Cannot open backup file');
    try {
      const stat = await result.handle.stat({ bigint: true });
      if (!same(expected, stat)) throw new Error('Backup file changed');
      const data = Buffer.allocUnsafe(Math.min(Number(stat.size), maxBytes));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await result.handle.read(
          data,
          offset,
          data.length - offset,
        );
        if (!bytesRead) throw new Error('Backup file changed');
        offset += bytesRead;
      }
      return data;
    } finally {
      await result.handle.close();
    }
  }

  async list(
    prefix: string,
    cursor?: string,
    candidatesOnly = false,
  ): Promise<{ keys: string[]; nextCursor?: string }> {
    if (
      prefix !== 'snapshots/' ||
      (cursor !== undefined && !snapshot.test(cursor))
    )
      throw new Error('Invalid backup listing');
    await this.verify();
    const keys = (await readdir(path.join(this.root, prefix)))
      .map((name) => prefix + name)
      .filter(
        (key) => snapshot.test(key) && (cursor === undefined || key > cursor),
      )
      .sort();
    const page = keys.slice(0, pageSize);
    if (!candidatesOnly) {
      for (const key of page) {
        if (!(await regularFile(path.join(this.root, key))))
          throw new Error('Snapshot disappeared');
      }
    }
    return keys.length > pageSize
      ? { keys: page, nextCursor: page[pageSize - 1] }
      : { keys: page };
  }
}
