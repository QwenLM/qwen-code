/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  constants,
  promises as fs,
  type BigIntStats,
  type Dirent,
} from 'node:fs';
import path from 'node:path';

export const MAX_WORKSPACE_UPLOAD_BYTES = 8 * 1024 * 1024;

export class WorkspaceFileError extends Error {
  constructor(readonly code: string) {
    super('Workspace file request is unavailable.');
  }
}

function refuse(code = 'unavailable'): never {
  throw new WorkspaceFileError(`ssh_runtime_file_${code}`);
}

function isPrivateWorkspaceSegment(segment: string): boolean {
  return (
    segment === '.git' ||
    segment === '.qwen-child-workspaces' ||
    segment.startsWith('.qwen-managed-')
  );
}

export function workspaceFilePath(value: unknown): string {
  if (value === '.') return '.';
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    /[\\\p{Cc}\p{Cs}]/u.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          isPrivateWorkspaceSegment(part),
      )
  )
    refuse('invalid_path');
  return value;
}

export interface SessionWorkspaceFileScope {
  sessionId: string;
  contextDigest: string;
  worktreeId: string;
  worktreeRevision: number;
  cwdRelative: string;
  worktreeRootIdentity: { device: string; inode: string };
}

// Only the trusted local Java-to-Node stdin protocol carries this scope.
export function sessionWorkspaceFileScope(
  value: unknown,
  cwdRelative: unknown,
): SessionWorkspaceFileScope | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    refuse('invalid_request');
  const scope = value as Record<string, unknown>;
  const keys = [
    'sessionId',
    'contextDigest',
    'worktreeId',
    'worktreeRevision',
    'cwdRelative',
    'worktreeRootIdentity',
  ];
  if (
    Object.keys(scope).length !== keys.length ||
    keys.some((key) => !(key in scope)) ||
    typeof scope['sessionId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(scope['sessionId']) ||
    typeof scope['contextDigest'] !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(scope['contextDigest']) ||
    typeof scope['worktreeId'] !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(scope['worktreeId']) ||
    !Number.isSafeInteger(scope['worktreeRevision']) ||
    Number(scope['worktreeRevision']) < 1 ||
    typeof cwdRelative !== 'string' ||
    scope['cwdRelative'] !== cwdRelative
  )
    refuse('invalid_request');
  const prefix = `.qwen-managed-worktrees/${scope['worktreeId']}`;
  if (cwdRelative !== prefix && !cwdRelative.startsWith(`${prefix}/`))
    refuse('invalid_path');
  workspaceFilePath(cwdRelative.slice(prefix.length + 1) || '.');
  const identity = scope['worktreeRootIdentity'];
  if (!identity || typeof identity !== 'object' || Array.isArray(identity))
    refuse('invalid_request');
  const fields = identity as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 2 ||
    !['device', 'inode'].every(
      (key) => typeof fields[key] === 'string' && /^\d+$/.test(fields[key]),
    )
  )
    refuse('invalid_request');
  return scope as unknown as SessionWorkspaceFileScope;
}

function signature(stat: BigIntStats): string {
  return [
    stat.dev,
    stat.ino,
    stat.birthtimeNs,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ].join(':');
}

export async function workspaceFileDirectories(
  root: string,
  cwdRelative: string,
  expected: { device: string; inode: string },
  sessionScope?: SessionWorkspaceFileScope,
) {
  const scope = sessionWorkspaceFileScope(sessionScope, cwdRelative);
  const cwd = scope?.cwdRelative ?? workspaceFilePath(cwdRelative);
  const worktreeRoot = scope
    ? path.join(root, '.qwen-managed-worktrees', scope.worktreeId)
    : undefined;
  const anchors = new Map<string, string>();
  async function directory(relative: string): Promise<string> {
    const segments = relative === '.' ? [] : relative.split('/');
    let current = root;
    for (const segment of ['', ...segments]) {
      if (segment) current = path.join(current, segment);
      const stat = await fs.lstat(current, { bigint: true });
      if (!stat.isDirectory() || (await fs.realpath(current)) !== current)
        refuse();
      if (
        current === root &&
        (String(stat.dev) !== expected.device ||
          String(stat.ino) !== expected.inode)
      )
        refuse();
      if (
        scope &&
        current === worktreeRoot &&
        (String(stat.dev) !== scope.worktreeRootIdentity.device ||
          String(stat.ino) !== scope.worktreeRootIdentity.inode)
      )
        refuse('changed');
      const prior = anchors.get(current);
      const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':');
      if (prior && prior !== identity) refuse('changed');
      anchors.set(current, identity);
    }
    return current;
  }
  async function verify() {
    for (const [name, identity] of anchors) {
      const stat = await fs.lstat(name, { bigint: true });
      if (
        !stat.isDirectory() ||
        (await fs.realpath(name)) !== name ||
        [stat.dev, stat.ino, stat.birthtimeNs].join(':') !== identity
      )
        refuse('changed');
    }
  }
  const base = await directory(cwd);
  const rooted = (relative: string) =>
    cwd === '.' ? relative : relative === '.' ? cwd : `${cwd}/${relative}`;
  return {
    base,
    directory: (relative: string) => directory(rooted(relative)),
    verify,
  };
}

const INSTRUCTION_FILES = ['QWEN.md', 'AGENTS.md'];
const INSTRUCTION_FILE_BYTES = 64 * 1024;
// Both files and the reply envelope must fit the 64 KiB worker output.
const INSTRUCTION_RESULT_BYTES = 56 * 1024;
const INSTRUCTIONS_TRUNCATED =
  '\n[Truncated: the instructions exceed the Hosted context limit.]';
const INSTRUCTION_WALK_MAX_DEPTH = 32;
const INSTRUCTION_WALK_MAX_ENTRIES = 20_000;
const INSTRUCTION_WALK_DEADLINE_MS = 8_000;
const INSTRUCTION_WALK_MAX_CANDIDATES = 64;
function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isSkippedInstructionDir(name: string): boolean {
  return name === 'node_modules' || isPrivateWorkspaceSegment(name);
}

function isInsideBase(base: string, real: string): boolean {
  const relative = path.relative(base, real);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isInsidePublicBase(base: string, real: string): boolean {
  if (!isInsideBase(base, real)) return false;
  return !path
    .relative(base, real)
    .split(path.sep)
    .some(isPrivateWorkspaceSegment);
}

function instructionDir(rel: string): string {
  const slash = rel.lastIndexOf('/');
  return slash < 0 ? '.' : rel.slice(0, slash);
}

function instructionDirDepth(dir: string): number {
  return dir === '.' ? 0 : dir.split('/').length;
}

function isSameOrAncestorDir(ancestor: string, dir: string): boolean {
  return ancestor === '.' || ancestor === dir || dir.startsWith(`${ancestor}/`);
}

async function readInstructionContent(
  real: string,
): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    // O_NONBLOCK keeps a planted FIFO from blocking the open.
    handle = await fs.open(real, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const bytes = Buffer.alloc(INSTRUCTION_FILE_BYTES);
    let size = 0;
    while (size < bytes.length) {
      const read = await handle.read(bytes, size, bytes.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    const text = new TextDecoder('utf-8').decode(bytes.subarray(0, size));
    return stat.size > size ? text + INSTRUCTIONS_TRUNCATED : text;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * One instruction file at the Workspace root. A symlink may name another file
 * inside the root (`AGENTS.md -> QWEN.md`) but never a host file, one physical
 * file is read once, and anything missing or unreadable is simply absent.
 */
async function readInstructionFile(
  base: string,
  name: string,
  seen: Set<string>,
): Promise<string | undefined> {
  let real: string;
  try {
    real = await fs.realpath(path.join(base, name));
  } catch {
    return undefined;
  }
  if (!isInsideBase(base, real) || seen.has(real)) return undefined;
  seen.add(real);
  return readInstructionContent(real);
}

function instructionPageFits(
  files: Array<{ name: string; text: string }>,
  nextCursor: string | undefined,
  truncated: boolean,
): boolean {
  return (
    Buffer.byteLength(
      JSON.stringify({
        protocolVersion: 1,
        files,
        ...(nextCursor ? { next: nextCursor } : {}),
        truncated,
      }),
    ) <= INSTRUCTION_RESULT_BYTES
  );
}

function trimSingleInstructionToFit(
  name: string,
  text: string,
  truncated: boolean,
): { name: string; text: string } {
  if (instructionPageFits([{ name, text }], name, truncated)) {
    return { name, text };
  }
  const chars = Array.from(
    text.endsWith(INSTRUCTIONS_TRUNCATED)
      ? text.slice(0, -INSTRUCTIONS_TRUNCATED.length)
      : text,
  );
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    const candidate = {
      name,
      text: chars.slice(0, cap).join('') + INSTRUCTIONS_TRUNCATED,
    };
    if (instructionPageFits([candidate], name, truncated)) low = cap;
    else high = cap - 1;
  }
  return {
    name,
    text: chars.slice(0, low).join('') + INSTRUCTIONS_TRUNCATED,
  };
}

async function readRecursiveInstructions(
  base: string,
  after: string | undefined,
): Promise<{
  protocolVersion: 1;
  files: Array<{ name: string; text: string }>;
  next?: string;
  truncated: boolean;
}> {
  const deadline = Date.now() + INSTRUCTION_WALK_DEADLINE_MS;
  const candidates: string[] = [];
  let scanned = 0;
  let truncated = false;
  let stop = false;
  const queue = [{ relative: '.', depth: 0 }];
  while (queue.length && !stop) {
    const current = queue.shift()!;
    const dirPath =
      current.relative === '.' ? base : path.join(base, current.relative);
    let dirents: Dirent[];
    try {
      if (current.relative !== '.') {
        const stat = await fs.lstat(dirPath);
        if (!stat.isDirectory() || (await fs.realpath(dirPath)) !== dirPath) {
          continue;
        }
      }
      const stream = await fs.opendir(dirPath);
      dirents = [];
      for await (const entry of stream) {
        if (++scanned > INSTRUCTION_WALK_MAX_ENTRIES || Date.now() > deadline) {
          truncated = true;
          stop = true;
          break;
        }
        dirents.push(entry);
      }
    } catch {
      continue;
    }
    dirents.sort((a, b) => compareLex(a.name, b.name));
    for (const entry of dirents) {
      if (Date.now() > deadline) {
        truncated = true;
        stop = true;
        break;
      }
      if (entry.isDirectory()) {
        if (isSkippedInstructionDir(entry.name)) continue;
        const childRel =
          current.relative === '.'
            ? entry.name
            : `${current.relative}/${entry.name}`;
        try {
          workspaceFilePath(childRel);
        } catch {
          continue;
        }
        if (current.depth >= INSTRUCTION_WALK_MAX_DEPTH) {
          truncated = true;
          continue;
        }
        queue.push({ relative: childRel, depth: current.depth + 1 });
      } else if (
        (entry.isFile() || entry.isSymbolicLink()) &&
        INSTRUCTION_FILES.includes(entry.name)
      ) {
        const childRel =
          current.relative === '.'
            ? entry.name
            : `${current.relative}/${entry.name}`;
        try {
          workspaceFilePath(childRel);
        } catch {
          continue;
        }
        if (candidates.length >= INSTRUCTION_WALK_MAX_CANDIDATES) {
          truncated = true;
          stop = true;
          break;
        }
        candidates.push(childRel);
      }
    }
  }
  candidates.sort(compareLex);
  const resolved = new Map<string, string>();
  for (const rel of candidates) {
    try {
      const real = await fs.realpath(path.join(base, rel));
      if (!isInsidePublicBase(base, real)) continue;
      resolved.set(rel, real);
    } catch {
      // Missing or broken symlink: skip.
    }
  }
  // Deduplicate along the ancestor chain (shallowest directory first,
  // canonical file before symlink within the same directory) so a root or
  // ancestor symlink alias never loses its broader scope to a deeper target,
  // while independent sibling directories keep their own symlinks.
  const ordered = Array.from(resolved.keys()).sort((a, b) => {
    const depthDiff =
      instructionDirDepth(instructionDir(a)) -
      instructionDirDepth(instructionDir(b));
    if (depthDiff !== 0) return depthDiff;
    const aCanonical = resolved.get(a) === path.resolve(base, a);
    const bCanonical = resolved.get(b) === path.resolve(base, b);
    if (aCanonical !== bCanonical) return aCanonical ? -1 : 1;
    return compareLex(a, b);
  });
  const emittedDirsByReal = new Map<string, string[]>();
  const effective: Array<{ name: string; real: string }> = [];
  for (const rel of ordered) {
    const real = resolved.get(rel)!;
    const dir = instructionDir(rel);
    const emittedDirs = emittedDirsByReal.get(real);
    if (
      emittedDirs?.some((emittedDir) => isSameOrAncestorDir(emittedDir, dir))
    ) {
      continue;
    }
    if (emittedDirs) emittedDirs.push(dir);
    else emittedDirsByReal.set(real, [dir]);
    effective.push({ name: rel, real });
  }
  effective.sort((a, b) => compareLex(a.name, b.name));
  const pageFiles: Array<{ name: string; text: string }> = [];
  let nextCursor: string | undefined;
  for (const entry of effective) {
    if (after !== undefined && compareLex(entry.name, after) <= 0) continue;
    const text = await readInstructionContent(entry.real);
    if (text === undefined) continue;
    const item = { name: entry.name, text };
    if (instructionPageFits([...pageFiles, item], entry.name, truncated)) {
      pageFiles.push(item);
    } else if (pageFiles.length === 0) {
      pageFiles.push(trimSingleInstructionToFit(entry.name, text, truncated));
    } else {
      nextCursor = pageFiles[pageFiles.length - 1]!.name;
      break;
    }
  }
  return {
    protocolVersion: 1,
    files: pageFiles,
    ...(nextCursor ? { next: nextCursor } : {}),
    truncated,
  };
}

/**
 * Caps every file at one shared length, the largest that fits the reply
 * bound, so a file under the cap stays whole and no file loses all of its
 * text to another.
 */
function fitInstructionFiles(
  files: Array<{ name: string; text: string }>,
): Array<{ name: string; text: string }> {
  const fits = (candidate: Array<{ name: string; text: string }>) =>
    Buffer.byteLength(JSON.stringify(candidate)) <= INSTRUCTION_RESULT_BYTES;
  if (fits(files)) return files;
  const bodies = files.map(({ text }) =>
    Array.from(
      text.endsWith(INSTRUCTIONS_TRUNCATED)
        ? text.slice(0, -INSTRUCTIONS_TRUNCATED.length)
        : text,
    ),
  );
  const capped = (cap: number) =>
    files.map(({ name, text }, index) =>
      bodies[index]!.length > cap
        ? {
            name,
            text:
              bodies[index]!.slice(0, cap).join('') + INSTRUCTIONS_TRUNCATED,
          }
        : { name, text },
    );
  let low = 0;
  let high = Math.max(...bodies.map((chars) => chars.length));
  while (low < high) {
    const cap = Math.ceil((low + high) / 2);
    if (fits(capped(cap))) low = cap;
    else high = cap - 1;
  }
  return capped(low);
}

export async function readWorkspaceFiles(
  root: string,
  cwdRelative: string,
  value: unknown,
  expected: { device: string; inode: string },
  sessionScope?: SessionWorkspaceFileScope,
): Promise<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    refuse('invalid_request');
  const request = value as Record<string, unknown>;
  if (request['protocolVersion'] !== 1) refuse('unsupported');
  const { base, directory, verify } = await workspaceFileDirectories(
    root,
    cwdRelative,
    expected,
    sessionScope,
  );
  if (request['operation'] === 'read') {
    const relative = workspaceFilePath(request['path']);
    if (relative === '.') refuse('invalid_path');
    const parent = path.posix.dirname(relative);
    await directory(parent);
    const filename = path.join(base, relative);
    const handle = await fs.open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size === 0n || before.size > 24n * 1024n)
        refuse('unsupported_content');
      const bytes = Buffer.alloc(24 * 1024 + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = await handle.read(bytes, size, bytes.length - size, size);
        if (!read.bytesRead) break;
        size += read.bytesRead;
      }
      if (
        BigInt(size) !== before.size ||
        signature(before) !== signature(await handle.stat({ bigint: true })) ||
        signature(before) !==
          signature(await fs.lstat(filename, { bigint: true }))
      )
        refuse('changed');
      let text: string;
      try {
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes.subarray(0, size));
      } catch {
        return refuse('unsupported_content');
      }
      if (!text || text.includes('\0')) refuse('unsupported_content');
      await verify();
      const result = {
        protocolVersion: 1,
        path: relative,
        name: path.posix.basename(relative),
        mimeType: 'text/plain',
        text,
        byteLength: size,
        sha256: createHash('sha256')
          .update(bytes.subarray(0, size))
          .digest('hex'),
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 48 * 1024)
        refuse('too_large');
      return result;
    } finally {
      await handle.close();
    }
  }
  if (request['operation'] === 'instructions') {
    const recursive = request['recursive'];
    if (recursive !== undefined && typeof recursive !== 'boolean') {
      refuse('invalid_request');
    }
    const after = request['after'];
    if (
      after !== undefined &&
      (recursive !== true ||
        typeof after !== 'string' ||
        after.length === 0 ||
        after.length > 1024 ||
        /[\\\p{Cc}\p{Cs}]/u.test(after))
    ) {
      refuse('invalid_request');
    }
    if (recursive === true) {
      const page = await readRecursiveInstructions(base, after);
      await verify();
      return page;
    }
    const files: Array<{ name: string; text: string }> = [];
    const seen = new Set<string>();
    for (const name of INSTRUCTION_FILES) {
      const text = await readInstructionFile(base, name, seen);
      if (text !== undefined) files.push({ name, text });
    }
    await verify();
    return { protocolVersion: 1, files: fitInstructionFiles(files) };
  }
  if (request['operation'] !== 'query') refuse('invalid_request');
  const relative = workspaceFilePath(request['directory'] ?? '.');
  const query = request['query'] ?? '';
  if (
    typeof query !== 'string' ||
    query.length > 256 ||
    /[\p{Cc}\p{Cs}]/u.test(query)
  )
    refuse('invalid_request');
  const entries: Array<{
    path: string;
    name: string;
    kind: 'file' | 'directory';
  }> = [];
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + 2000;
  const queue = [{ relative, depth: 0 }];
  while (queue.length) {
    const next = queue.shift()!;
    const dir = await directory(next.relative);
    const stream = await fs.opendir(dir);
    for await (const entry of stream) {
      if (++scanned > 4096 || Date.now() > deadline || entries.length >= 50) {
        truncated = true;
        break;
      }
      const name =
        next.relative === '.' ? entry.name : `${next.relative}/${entry.name}`;
      try {
        workspaceFilePath(name);
      } catch {
        continue;
      }
      if (!entry.isFile() && !entry.isDirectory()) continue;
      if (query && entry.isDirectory()) {
        if (next.depth < 32)
          queue.push({ relative: name, depth: next.depth + 1 });
        else truncated = true;
      }
      if (
        query &&
        (entry.isDirectory() ||
          !name.toLowerCase().includes(query.toLowerCase()))
      )
        continue;
      const item = {
        path: name,
        name: entry.name,
        kind: entry.isDirectory() ? ('directory' as const) : ('file' as const),
      };
      if (Buffer.byteLength(JSON.stringify([...entries, item])) > 24 * 1024) {
        truncated = true;
        break;
      }
      entries.push(item);
    }
    if (scanned > 4096 || Date.now() > deadline || entries.length >= 50) {
      truncated = true;
      break;
    }
  }
  await verify();
  return {
    protocolVersion: 1,
    directory: relative,
    entries,
    truncated,
    maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES,
  };
}
