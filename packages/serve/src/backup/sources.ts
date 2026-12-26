/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  type FileHandle,
  lstat,
  open,
  opendir,
  realpath,
} from 'node:fs/promises';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { isManagedFirstRecord } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { hasVerifiableInode } from '@qwen-code/qwen-code-core/utils/file-identity.js';
import type { BackupFile, BackupStreamFile } from './engine.js';
import { isSessionBackupPath, sessionValidator } from './session-snapshot.js';

export { isSessionBackupPath };

const statOptions = { bigint: true } as const;

async function optionalStat(path: string) {
  try {
    return await lstat(path, statOptions);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function checkIdentity(
  before: BigIntStats,
  after: BigIntStats,
  allowGrowth = false,
) {
  if (
    !hasVerifiableInode(before.ino) ||
    !hasVerifiableInode(after.ino) ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mode !== after.mode ||
    before.nlink !== after.nlink ||
    (!(allowGrowth && after.size > before.size) &&
      (before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs))
  ) {
    throw new Error('Backup source changed');
  }
}

async function* readChunks(file: FileHandle, size: number) {
  for (let offset = 0; offset < size; ) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new Error('Backup source truncated');
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

interface SourceOptions {
  qwenHome: string;
  runtimeRoot: string;
  memoryRoot?: string;
  sessionRoot?: string;
  includeSessions?: boolean;
}

export async function collectBackupFiles(
  options: SourceOptions,
): Promise<BackupFile[]> {
  const files: BackupFile[] = [];
  for await (const { path, source, size, chunks } of scan(
    options,
    256n * 1024n * 1024n,
  )) {
    const data = Buffer.alloc(size);
    let offset = 0;
    for await (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    files.push({ path, source, data });
  }
  return files;
}

export function streamBackupFiles(
  options: SourceOptions,
): AsyncIterable<BackupStreamFile> {
  return scan(options, 1024n ** 4n);
}

async function* scan(
  {
    qwenHome,
    runtimeRoot,
    memoryRoot = runtimeRoot,
    sessionRoot = runtimeRoot,
    includeSessions,
  }: SourceOptions,
  remaining: bigint,
): AsyncGenerator<BackupStreamFile> {
  const names = new Set<string>();
  const roots = new Map<string, BigIntStats>();
  let hasData = false;
  let manifestBudget = 8 * 1024 * 1024 - 128;

  const activeRoots = new Set([qwenHome, memoryRoot]);
  if (includeSessions === true) activeRoots.add(sessionRoot);
  for (const root of activeRoots) {
    if (
      !isAbsolute(root) ||
      root.split(/[\\/]/).includes('..') ||
      resolve(root) === parse(root).root
    ) {
      throw new Error('Invalid backup source root');
    }
    const stat = await lstat(root, statOptions);
    if (
      !stat.isDirectory() ||
      !hasVerifiableInode(stat.ino) ||
      (await realpath(root)) !== resolve(root)
    ) {
      throw new Error('Expected canonical backup source directory');
    }
    roots.set(root, stat);
  }

  async function* add(
    path: string,
    source: 'global' | 'user-memory' | 'project-memory' | 'sessions',
    absolute: string,
    initial?: BigIntStats,
  ): AsyncGenerator<BackupStreamFile> {
    const stat = initial ?? (await lstat(absolute, statOptions));
    if (!stat.isFile() || stat.nlink !== 1n) return;
    for (const part of path.split('/')) {
      if (
        Buffer.byteLength(part) > 255 ||
        /[<>:"\\|?*\uFFFD]|[. ]$/u.test(part) ||
        Array.from(part).some((c) => c.charCodeAt(0) < 32) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(part)
      ) {
        throw new Error('Invalid backup path');
      }
    }
    const key = path.normalize('NFC').toUpperCase();
    if (names.has(key)) throw new Error('Conflicting backup paths');
    const session = source === 'sessions';
    const reserve = () => {
      names.add(key);
      remaining -= stat.size;
      // Reserve space for the engine's fixed-size object ID, digest and fields.
      manifestBudget -= Buffer.byteLength(JSON.stringify(path)) + 256;
      if (remaining < 0n || names.size > 10000 || manifestBudget < 0) {
        throw new Error('Backup source exceeds snapshot limits');
      }
    };
    if (!session) reserve();
    if ((await realpath(absolute)) !== absolute) {
      throw new Error('Backup source path changed');
    }
    const file = await open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await file.stat(statOptions);
      // Before the first read there is no prefix digest to distinguish a
      // rewrite plus growth from an append.
      checkIdentity(stat, opened);
      const length = Number(stat.size);
      let size = length;
      let stable = opened;
      const first = session ? createHash('sha256') : undefined;
      if (first) {
        size = 0;
        let offset = 0;
        let parts: Buffer[] = [];
        let pendingLength = 0;
        let discarding = false;
        let managed = false;
        for await (const chunk of readChunks(file, length)) {
          first.update(chunk);
          const newline = chunk.lastIndexOf(10);
          if (newline >= 0) size = offset + newline + 1;
          offset += chunk.length;
          for (let start = 0; start < chunk.length; ) {
            const end = chunk.indexOf(10, start);
            if (discarding) {
              if (end < 0) break;
              discarding = false;
              parts = [];
              pendingLength = 0;
              start = end + 1;
              continue;
            }
            const part = chunk.subarray(start, end < 0 ? chunk.length : end);
            parts.push(part);
            pendingLength += part.length;
            if (end < 0) {
              if (pendingLength > 8 * 1024 * 1024) {
                discarding = true;
                parts = [];
                pendingLength = 0;
              }
              break;
            }
            const line =
              parts.length === 1
                ? parts[0]
                : Buffer.concat(parts, pendingLength);
            parts = [];
            pendingLength = 0;
            try {
              if (isManagedFirstRecord(JSON.parse(line.toString('utf8'))))
                managed = true;
            } catch {
              // Complete invalid records are rejected by the second pass.
            }
            if (managed) break;
            start = end + 1;
          }
          if (managed) break;
        }
        if (managed) return;
        stable = await file.stat(statOptions);
        checkIdentity(opened, stable);
        if (!size) throw new Error('No complete session records');
        reserve();
      }
      let complete = false;
      async function* chunks() {
        const verify = session ? createHash('sha256') : undefined;
        const validate = session ? sessionValidator(path) : undefined;
        let left = size;
        for await (const chunk of readChunks(file, length)) {
          verify?.update(chunk);
          if (!left) continue;
          const data = chunk.subarray(0, left);
          validate?.(data);
          left -= data.length;
          yield data;
        }
        if (first && verify && !first.digest().equals(verify.digest()))
          throw new Error('Backup source changed');
        // Only the second pass can prove that growth preserved the original prefix.
        checkIdentity(stable, await file.stat(statOptions), session);
        checkIdentity(stable, await lstat(absolute, statOptions), session);
        complete = true;
      }
      const stream = chunks();
      try {
        yield { path, source, size, chunks: stream };
        if (!complete) throw new Error('Incomplete backup file consumption');
      } finally {
        await stream.return();
      }
      hasData ||= size > 0;
    } finally {
      await file.close();
    }
  }

  const directories = new Map<string, BigIntStats>();
  const sources: Array<{
    root: string;
    physical: string;
    path: string;
    kind: 'memory' | 'chats';
  }> = [];

  async function register(
    root: string,
    path: string,
    kind: 'memory' | 'chats',
  ) {
    const directory = join(root, path);
    let stat = await optionalStat(directory);
    let physical = directory;
    if (kind === 'memory' && path === 'memories' && stat?.isSymbolicLink()) {
      // Core's user-scope scan explicitly follows a symlinked user root
      // (dotfiles layout); entries inside the root never follow links.
      physical = await realpath(directory);
      stat = await optionalStat(physical);
    }
    if (!stat?.isDirectory() || !hasVerifiableInode(stat.ino)) return;
    directories.set(physical, stat);
    sources.push({ root, physical, path, kind });
  }

  async function* visit(
    directory: string,
    path: string,
    kind: 'memory' | 'chats' | 'archive',
    relative = '',
  ): AsyncGenerator<BackupStreamFile> {
    const before = await lstat(directory, statOptions);
    const initial = directories.get(directory);
    if (initial) checkIdentity(initial, before);
    else directories.set(directory, before);
    if (
      !hasVerifiableInode(before.ino) ||
      (await realpath(directory)) !== directory
    ) {
      throw new Error('Backup directory changed');
    }
    for await (const entry of await opendir(directory)) {
      const child = `${path}/${entry.name}`;
      const childPhysical = join(directory, entry.name);
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (kind === 'chats' || kind === 'archive') {
        if (
          kind === 'chats' &&
          entry.isDirectory() &&
          entry.name === 'archive'
        ) {
          yield* visit(childPhysical, child, 'archive');
        } else if (entry.isFile() && isSessionBackupPath(child)) {
          yield* add(child, 'sessions', childPhysical);
        }
      } else if (
        entry.isDirectory() &&
        !(relative === '' && entry.name.toLowerCase() === 'archive')
      ) {
        yield* visit(childPhysical, child, kind, childRelative);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        yield* add(
          child,
          path.startsWith('memories/') || path === 'memories'
            ? 'user-memory'
            : 'project-memory',
          childPhysical,
        );
      }
    }
  }

  // Discover optional sources before yielding: streaming a single file can
  // suspend the walk long enough for an entire source to disappear.
  const context = await optionalStat(join(qwenHome, 'QWEN.md'));
  await register(memoryRoot, 'memories', 'memory');
  const projectRoots = new Set([memoryRoot]);
  if (includeSessions === true) projectRoots.add(sessionRoot);
  for (const root of projectRoots) {
    const projects = join(root, 'projects');
    const stat = await optionalStat(projects);
    if (!stat?.isDirectory()) continue;
    if ((await realpath(projects)) !== projects) {
      throw new Error('Backup directory changed');
    }
    directories.set(projects, stat);
    for await (const entry of await opendir(projects)) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9-]+$/.test(entry.name)) continue;
      const project = `projects/${entry.name}`;
      if (root === memoryRoot)
        await register(root, `${project}/memory`, 'memory');
      if (includeSessions === true && root === sessionRoot) {
        await register(root, `${project}/chats`, 'chats');
      }
    }
  }

  const imported = join(runtimeRoot, 'imported-project-memory');
  const importedStat = await optionalStat(imported);
  if (importedStat?.isDirectory()) {
    if ((await realpath(imported)) !== imported) {
      throw new Error('Backup directory changed');
    }
    directories.set(imported, importedStat);
    for await (const entry of await opendir(imported)) {
      if (entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name)) {
        await register(
          runtimeRoot,
          `imported-project-memory/${entry.name}`,
          'memory',
        );
      }
    }
  }

  if (context) {
    yield* add('QWEN.md', 'global', join(qwenHome, 'QWEN.md'), context);
  }
  for (const { root, physical, path, kind } of sources) {
    yield* visit(physical, path, kind);
    if (
      physical !== join(root, path) &&
      (await realpath(join(root, path))) !== physical
    ) {
      throw new Error('Backup directory changed');
    }
  }
  for (const [directory, before] of directories) {
    checkIdentity(before, await lstat(directory, statOptions));
  }
  for (const [root, before] of roots) {
    const after = await lstat(root, statOptions);
    if (
      !hasVerifiableInode(after.ino) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      (await realpath(root)) !== resolve(root)
    ) {
      throw new Error('Backup source root changed');
    }
  }
  if (!hasData) throw new Error('No backup data');
}
