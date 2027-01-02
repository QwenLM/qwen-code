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
const MAX_EDIT_BYTES = 256 * 1024;
// Leave room for base64 expansion, the path and the 64 KiB bootstrap envelope.
const EDIT_CHUNK_BYTES = 40 * 1024;

export class WorkspaceFileError extends Error {
  constructor(readonly code: string) {
    super('Workspace file request is unavailable.');
  }
}

function refuse(code = 'unavailable'): never {
  throw new WorkspaceFileError(`ssh_runtime_file_${code}`);
}

// Win32 strips trailing dots/spaces per component, resolves 8.3 aliases such
// as GIT~1 and splits ADS suffixes at the colon, so those names reach .git too.
function windowsBase(lower: string): string {
  return lower.split(':', 1)[0]?.replace(/[. ]+$/, '') ?? '';
}

export function isGitDirectorySegment(
  segment: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const lower = segment.toLowerCase();
  if (lower === '.git') return true;
  if (platform !== 'win32') return false;
  const base = windowsBase(lower);
  return base === '.git' || /^git~\d+$/.test(base);
}

export function isPrivateWorkspaceSegment(
  segment: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (isGitDirectorySegment(segment, platform)) return true;
  const own = (name: string) =>
    name === '.qwen-child-workspaces' || name.startsWith('.qwen-managed-');
  const lower = segment.toLowerCase();
  return own(lower) || (platform === 'win32' && own(windowsBase(lower)));
}

export function isWorkspaceFilePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 1024 &&
    !/[\\\p{Cc}\p{Cs}]/u.test(value) &&
    value
      .split('/')
      .every(
        (part) =>
          part &&
          part !== '.' &&
          part !== '..' &&
          !isPrivateWorkspaceSegment(part),
      )
  );
}

export function workspaceFilePath(value: unknown): string {
  if (value !== '.' && !isWorkspaceFilePath(value)) refuse('invalid_path');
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
  if (cwdRelative !== prefix) {
    const sub = cwdRelative.slice(prefix.length + 1);
    if (sub === '.') refuse('invalid_path');
    workspaceFilePath(sub);
  }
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

export function signature(stat: BigIntStats): string {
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
  readOnly = false,
) {
  const scope = sessionWorkspaceFileScope(sessionScope, cwdRelative);
  const cwd = scope?.cwdRelative ?? workspaceFilePath(cwdRelative);
  const worktreeRoot = scope
    ? path.join(root, '.qwen-managed-worktrees', scope.worktreeId)
    : undefined;
  const anchors = new Map<string, string>();
  // Reads must detect a renamed-and-restored ancestor around opendir. Uploads
  // intentionally change their parent and can only compare its identity.
  const anchor = (stat: BigIntStats) =>
    readOnly
      ? signature(stat)
      : [stat.dev, stat.ino, stat.birthtimeNs].join(':');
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
      const identity = anchor(stat);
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
        anchor(stat) !== identity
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
    directoryVersion: (dir: string) => anchors.get(dir)!,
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
const RULES_DIRECTORY = '.qwen/rules';
// Twice the files a Workspace may store, so that an import can name what it left out.
const RULES_WALK_MAX_CANDIDATES = 256;
function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isSkippedInstructionDir(name: string): boolean {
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
    .some((segment) => isPrivateWorkspaceSegment(segment));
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

async function readInstructionBytes(
  real: string,
  flags = 0,
): Promise<{ bytes: Buffer; complete: boolean } | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    // O_NONBLOCK keeps a planted FIFO from blocking the open.
    handle = await fs.open(
      real,
      constants.O_RDONLY | constants.O_NONBLOCK | flags,
    );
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
    return { bytes: bytes.subarray(0, size), complete: stat.size <= size };
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

async function readInstructionContent(
  real: string,
): Promise<string | undefined> {
  const read = await readInstructionBytes(real);
  if (!read) return undefined;
  const text = new TextDecoder('utf-8').decode(read.bytes);
  return read.complete ? text : text + INSTRUCTIONS_TRUNCATED;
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

async function findInstructionFiles(
  base: string,
  start: string,
  maxCandidates: number,
  accept: (entry: Dirent) => boolean,
): Promise<{ candidates: string[]; truncated: boolean; unreadable: boolean }> {
  const deadline = Date.now() + INSTRUCTION_WALK_DEADLINE_MS;
  const candidates: string[] = [];
  let scanned = 0;
  let truncated = false;
  let unreadable = false;
  let stop = false;
  const queue = [{ relative: start, depth: 0 }];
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
    } catch (error) {
      unreadable ||= (error as NodeJS.ErrnoException).code !== 'ENOENT';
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
      } else if (accept(entry)) {
        const childRel =
          current.relative === '.'
            ? entry.name
            : `${current.relative}/${entry.name}`;
        try {
          workspaceFilePath(childRel);
        } catch {
          continue;
        }
        if (candidates.length >= maxCandidates) {
          truncated = true;
          stop = true;
          break;
        }
        candidates.push(childRel);
      }
    }
  }
  candidates.sort(compareLex);
  return { candidates, truncated, unreadable };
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
  const { candidates, truncated } = await findInstructionFiles(
    base,
    '.',
    INSTRUCTION_WALK_MAX_CANDIDATES,
    (entry) =>
      (entry.isFile() || entry.isSymbolicLink()) &&
      INSTRUCTION_FILES.includes(entry.name),
  );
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

type WorkspaceRule =
  | { name: string; text: string }
  | { name: string; skipped: 'file_too_large' | 'invalid_text' | 'unreadable' };

async function readWorkspaceRule(
  base: string,
  name: string,
): Promise<WorkspaceRule> {
  const filename = path.join(base, name);
  const read = await readInstructionBytes(filename, constants.O_NOFOLLOW);
  let real: string | undefined;
  try {
    real = await fs.realpath(filename);
  } catch {
    // Removed since the walk.
  }
  if (!read || real !== filename) return { name, skipped: 'unreadable' };
  if (!read.complete) return { name, skipped: 'file_too_large' };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
    if (!text.includes('\0')) return { name, text };
  } catch {
    // Not UTF-8.
  }
  return { name, skipped: 'invalid_text' };
}

/**
 * One page of the rule files, each whole or named with the reason why it is
 * left out: half a rule can say the opposite of the whole.
 */
async function readWorkspaceRules(
  base: string,
  after: string | undefined,
): Promise<Record<string, unknown>> {
  const found = await findInstructionFiles(
    base,
    RULES_DIRECTORY,
    RULES_WALK_MAX_CANDIDATES,
    (entry) => entry.isFile() && entry.name.endsWith('.md'),
  );
  const names = found.candidates.filter(
    (name) => after === undefined || compareLex(name, after) > 0,
  );
  const page = (rules: WorkspaceRule[], next?: string) => ({
    protocolVersion: 1,
    rules,
    ...(next !== undefined && { next }),
    truncated: found.truncated || found.unreadable,
  });
  const rules: WorkspaceRule[] = [];
  for (const name of names) {
    const fits = (candidate: WorkspaceRule[]) =>
      Buffer.byteLength(JSON.stringify(page(candidate, name))) <=
      INSTRUCTION_RESULT_BYTES;
    let rule = await readWorkspaceRule(base, name);
    if (!fits([rule])) rule = { name, skipped: 'file_too_large' };
    if (!fits([...rules, rule])) return page(rules, rules.at(-1)!.name);
    rules.push(rule);
  }
  return page(rules);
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

interface WorkspaceEntry {
  path: string;
  name: string;
  kind: 'file' | 'directory';
}

function directoryPage(
  entries: WorkspaceEntry[],
  truncated: boolean,
  directoryVersion: string,
  scopeRevision: unknown,
  cursor: unknown,
) {
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (entries.some((entry, i) => entry.name === entries[i - 1]?.name))
    refuse('changed');
  const snapshot = createHash('sha256')
    .update(
      JSON.stringify([scopeRevision, directoryVersion, truncated, entries]),
    )
    .digest('hex');
  const token = (index: number) =>
    `${index}.${createHash('sha256').update(`${snapshot}:${index}`).digest('hex')}`;
  let start = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > 2048)
      refuse('invalid_request');
    start = Number.parseInt(cursor, 10);
    if (!(start > 0 && start < entries.length) || cursor !== token(start))
      refuse('changed');
  }
  let end = start;
  let bytes = 2;
  while (end < entries.length && end - start < 50) {
    bytes +=
      Buffer.byteLength(JSON.stringify(entries[end])) + (end > start ? 1 : 0);
    if (bytes > 24 * 1024) break;
    end++;
  }
  return {
    entries: entries.slice(start, end),
    truncated: truncated || end < entries.length,
    ...(cursor !== undefined && { cursor }),
    ...(end < entries.length && { nextCursor: token(end) }),
  };
}

export async function openPinnedDirectory(
  dir: string,
  expectedVersion: string,
  verify: () => Promise<void>,
): Promise<fs.FileHandle> {
  const handle = await fs.open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await verify();
    const stat = await handle.stat({ bigint: true });
    if (signature(stat) !== expectedVersion) refuse('changed');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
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
  const discovery = request['operation'] === 'discovery';
  if (discovery && (sessionScope || Object.keys(request).length !== 2))
    refuse('invalid_request');
  const editor = request['operation'] === 'read-editor';
  const { base, directory, directoryVersion, verify } =
    await workspaceFileDirectories(
      root,
      cwdRelative,
      expected,
      sessionScope,
      true,
    );
  if (discovery) {
    const { discoverWorkspace } = await import(
      './managed-workspace-discovery.js'
    );
    const counts = await discoverWorkspace(
      base,
      directoryVersion(base),
      verify,
    );
    await verify();
    return { protocolVersion: 1, ...counts };
  }
  if (request['operation'] === 'read' || editor) {
    const relative = workspaceFilePath(request['path']);
    if (relative === '.') refuse('invalid_path');
    const parent = await directory(path.posix.dirname(relative));
    const filename = path.join(base, relative);
    const parentHandle =
      process.platform === 'linux'
        ? await openPinnedDirectory(parent, directoryVersion(parent), verify)
        : undefined;
    let handle: fs.FileHandle;
    try {
      const target = parentHandle
        ? path.join(
            `/proc/self/fd/${parentHandle.fd}`,
            path.posix.basename(relative),
          )
        : filename;
      handle = await fs.open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } finally {
      await parentHandle?.close();
    }
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || (!editor && before.size === 0n))
        refuse('unsupported_content');
      if (before.size > BigInt(editor ? MAX_EDIT_BYTES : 24 * 1024))
        refuse(editor ? 'too_large' : 'unsupported_content');
      await verify();
      if ((await fs.realpath(filename)) !== filename) refuse('changed');
      const bytes = Buffer.alloc(Number(before.size) + 1);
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
      if ((!editor && !text) || text.includes('\0'))
        refuse('unsupported_content');
      await verify();
      const content = bytes.subarray(0, size);
      const sha256 = createHash('sha256').update(content).digest('hex');
      if (editor) {
        const offset = request['offset'];
        if (
          typeof offset !== 'number' ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset % EDIT_CHUNK_BYTES !== 0 ||
          (offset !== 0 && offset >= size)
        )
          refuse('invalid_request');
        // Each bootstrap runs in a fresh process. Pin both identity and bytes.
        const snapshot = createHash('sha256')
          .update(JSON.stringify([filename, signature(before), sha256]))
          .digest('hex');
        if (offset !== 0 && request['snapshot'] !== snapshot) refuse('changed');
        return {
          protocolVersion: 1,
          path: relative,
          byteLength: size,
          sha256,
          snapshot,
          offset,
          data: content
            .subarray(offset, offset + EDIT_CHUNK_BYTES)
            .toString('base64'),
        };
      }
      const result = {
        protocolVersion: 1,
        path: relative,
        name: path.posix.basename(relative),
        mimeType: 'text/plain',
        text,
        byteLength: size,
        sha256,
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
    const rules = request['rules'];
    if (rules !== undefined && (rules !== true || recursive !== undefined)) {
      refuse('invalid_request');
    }
    const after = request['after'];
    if (
      after !== undefined &&
      ((recursive !== true && rules !== true) ||
        typeof after !== 'string' ||
        after.length === 0 ||
        after.length > 1024 ||
        /[\\\p{Cc}\p{Cs}]/u.test(after))
    ) {
      refuse('invalid_request');
    }
    if (recursive === true || rules === true) {
      const page = rules
        ? await readWorkspaceRules(base, after)
        : await readRecursiveInstructions(base, after);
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
    /[\p{Cc}\p{Cs}]/u.test(query) ||
    (query && request['cursor'] !== undefined)
  )
    refuse('invalid_request');
  const entries: WorkspaceEntry[] = [];
  let version = '';
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + 2000;
  const queue = [{ relative, depth: 0 }];
  while (queue.length) {
    const next = queue.shift()!;
    const dir = await directory(next.relative);
    const dirVersion = directoryVersion(dir);
    if (!query) version = dirVersion;
    const dirHandle =
      process.platform === 'linux'
        ? await openPinnedDirectory(dir, dirVersion, verify)
        : undefined;
    try {
      const stream = await fs.opendir(
        dirHandle ? `/proc/self/fd/${dirHandle.fd}` : dir,
      );
      for await (const entry of stream) {
        if (
          ++scanned > 4096 ||
          Date.now() > deadline ||
          (query && entries.length >= 50)
        ) {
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
          kind: entry.isDirectory()
            ? ('directory' as const)
            : ('file' as const),
        };
        if (
          query &&
          Buffer.byteLength(JSON.stringify([...entries, item])) > 24 * 1024
        ) {
          truncated = true;
          break;
        }
        entries.push(item);
      }
    } finally {
      await dirHandle?.close();
    }
    if (!query) break;
    if (
      truncated ||
      scanned > 4096 ||
      Date.now() > deadline ||
      entries.length >= 50
    ) {
      truncated = true;
      break;
    }
  }
  await verify();
  const page = query
    ? { entries, truncated }
    : directoryPage(
        entries,
        truncated,
        version,
        request['scopeRevision'],
        request['cursor'],
      );
  return {
    protocolVersion: 1,
    directory: relative,
    ...page,
    maxUploadBytes: MAX_WORKSPACE_UPLOAD_BYTES,
    maxEditBytes: MAX_EDIT_BYTES,
  };
}
