/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, type ExecFileException, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Stats } from 'node:fs';
import {
  link,
  lstat,
  mkdtemp,
  opendir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { isProxy } from 'node:util/types';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  statusScope,
  isPrivatePathSegment,
} from '../../workspace-private-paths.js';
import { fitsMetadata, MAX_METADATA_ENTRIES } from '../metadata.js';

export type Context = {
  root: string;
  signal: AbortSignal;
  metadataEntries?: ReadonlySet<string>;
};
type Mutation = { expectedHead: string; refsVersion: string; name: string } & (
  | { operation: 'createBranch' }
  | { operation: 'switchBranch' }
  | { operation: 'removeRemote' }
  | { operation: 'addRemote' | 'setRemote'; url: string }
);
export type Input = { operation: 'refs' } | Mutation;
type Branch = {
  name: string;
  oid: string;
  current: boolean;
  occupied: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
};
type Snapshot = {
  v: 1;
  head: string;
  refsVersion: string;
  branches: Branch[];
  remotes: Array<{ name: string; url?: string }>;
};
export type Output =
  | { operation: 'refs'; data: Snapshot }
  | { operation: Mutation['operation']; data: { v: 1; head: string } };

const exec = promisify(execFile);
const log = createDebugLogger('MANAGED_GIT_REFS');
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const treeEntry =
  /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/;
const foldPath = (value: string) => value.normalize('NFD').toLowerCase();
// Git accepts several spellings for a boolean config value.
const truthy = (value: string | undefined) => {
  const lower = (value ?? '').toLowerCase();
  return lower === 'true' || lower === 'yes' || lower === 'on' || lower === '1';
};
// Bounds the per-path round-trip probe; a switch touching more genuinely
// converting blobs than this is refused rather than admitted unverified.
const MAX_CONVERTED_BLOBS = 64;
// Mirrors WorkspaceGitAccess.checkTree: it walks at depth 128, rejects
// `nameCount - root.nameCount >= 128` and stops after 100000 visited entries.
const MAX_TARGET_DEPTH = 128;
const MAX_TARGET_ENTRIES = 100000;
const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096;
// Bounds the one-pass blob scan used to find CR-bearing blobs.
const MAX_SCAN_BYTES = 256 * 1024 * 1024;
const safeUrl =
  /^https:\/\/github\.com\/(?![^/]*--)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/;
const remoteName = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

function requireState(ok: unknown, status = 409): asserts ok {
  if (!ok)
    throw Object.assign(
      new Error(status === 400 ? 'Invalid refs request' : 'Refs unavailable'),
      { status },
    );
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    isProxy(value) ||
    Array.isArray(value)
  )
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactFields(value: object, keys: string[]) {
  return (
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && 'value' in field;
    })
  );
}

function validBranchName(name: string) {
  return (
    /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/.test(name) &&
    name !== 'HEAD' &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name
      .split('/')
      .some((part) => part.startsWith('.') || part.endsWith('.lock'))
  );
}

function validate(input: unknown) {
  requireState(plainObject(input), 400);
  const operation: unknown = Object.getOwnPropertyDescriptor(
    input,
    'operation',
  )?.value;
  if (operation === 'refs') {
    requireState(exactFields(input, ['operation']), 400);
    return;
  }
  const url = operation === 'addRemote' || operation === 'setRemote';
  const branch = operation === 'createBranch' || operation === 'switchBranch';
  requireState(
    (branch || url || operation === 'removeRemote') &&
      exactFields(
        input,
        url
          ? ['operation', 'name', 'expectedHead', 'refsVersion', 'url']
          : ['operation', 'name', 'expectedHead', 'refsVersion'],
      ),
    400,
  );
  const { name, expectedHead, refsVersion } = input;
  requireState(
    typeof expectedHead === 'string' &&
      oid.test(expectedHead) &&
      typeof refsVersion === 'string' &&
      /^[a-f0-9]{64}$/.test(refsVersion) &&
      typeof name === 'string' &&
      (branch ? validBranchName(name) : remoteName.test(name)) &&
      (!url ||
        (typeof input['url'] === 'string' && safeUrl.test(input['url']))),
    400,
  );
}

async function exists(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
type Evidence = Record<
  'head' | 'symbolicRef' | 'index' | 'files' | 'refs' | 'config',
  string
>;
type Plan =
  | {
      operation: 'prepare';
      data: { v: 1; before: Evidence; intended: Evidence };
    }
  | { operation: 'actual'; data: { v: 1; actual: Evidence } };

export async function plan(ctx: Context, raw: Record<string, unknown>) {
  requireState(plainObject(raw) && exactFields(raw, ['phase', 'input']), 400);
  const phase = raw['phase'];
  requireState(phase === 'prepare' || phase === 'actual', 400);
  const result = await worker(ctx, raw['input'] as Input, phase);
  requireState(result.operation === phase);
  return result;
}

export async function run(ctx: Context, input: Input): Promise<Output> {
  const result = await worker(ctx, input);
  requireState(result.operation !== 'prepare' && result.operation !== 'actual');
  return result;
}

async function worker(
  { root, signal, metadataEntries }: Context,
  raw: Input,
  phase?: Plan['operation'],
): Promise<Output | Plan> {
  validate(raw);
  // Callers may reuse the request while Git commands are in flight.
  const input = { ...raw };
  requireState(!phase || input.operation !== 'refs', 400);
  if (
    input.operation === 'createBranch' &&
    phase !== 'actual' &&
    metadataEntries
  )
    requireState(
      fitsMetadata(metadataEntries, 0, `refs/heads/${input.name}`),
      503,
    );
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const gitArgs = [
    '--no-optional-locks',
    '--no-replace-objects',
    '-c',
    `core.hooksPath=${devNull}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0',
  ];
  const gitOptions = {
    cwd: root,
    windowsHide: true,
    signal: deadline,
    env: {
      PATH: process.env['PATH'],
      SYSTEMROOT: process.env['SYSTEMROOT'],
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: join(root, '..'),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_ALLOW_PROTOCOL: '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
    },
  };
  async function git(...args: string[]) {
    const { stdout } = await exec('git', [...gitArgs, ...args], {
      ...gitOptions,
      maxBuffer: 64 * 1024 * 1024,
    });
    requireState(!stdout.includes('\uFFFD'));
    return stdout.replace(/\n$/, '');
  }

  async function scanListing(
    args: string[],
    reject?: RegExp | ((entry: string) => boolean),
  ) {
    const child = spawn('git', [...gitArgs, ...args], {
      ...gitOptions,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const digest = createHash('sha256');
    let partial = '';
    let valid = true;
    child.stdout.setEncoding('utf8');
    child.stdout.on('error', () => {
      valid = false;
    });
    child.stdout.on('data', (chunk: string) => {
      if (chunk.includes('\uFFFD')) valid = false;
      digest.update(chunk);
      if (!reject) return;
      const entries = (partial + chunk).split('\0');
      partial = entries.pop()!;
      const bad =
        typeof reject === 'function'
          ? reject
          : (entry: string) => reject.test(entry);
      if (entries.some(bad)) valid = false;
    });
    const [code] = await once(child, 'close');
    requireState(code === 0 && valid && !partial);
    return digest.digest('hex');
  }

  function rawGit(args: string[], input?: Buffer) {
    return new Promise<Buffer>((resolve, reject) => {
      const child = spawn('git', [...gitArgs, ...args], {
        ...gitOptions,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const stdout = child.stdout;
      const stdin = child.stdin;
      if (!stdout || !stdin) {
        reject(Object.assign(new Error('Refs unavailable'), { status: 409 }));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let failed = false;
      let valid = true;
      stdout.on('error', () => {
        valid = false;
      });
      // A child that exits early closes its stdin; an unhandled EPIPE here
      // would abort the whole worker instead of failing this request.
      stdin.on('error', () => {
        valid = false;
      });
      stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 64 * 1024 * 1024) chunks.push(chunk);
        else failed = true;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0 && valid && !failed) resolve(Buffer.concat(chunks));
        else
          reject(Object.assign(new Error('Refs unavailable'), { status: 409 }));
      });
      stdin.end(input);
    });
  }

  async function observeFiles() {
    const child = spawn(
      'git',
      [
        ...gitArgs,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
        ...statusScope,
      ],
      {
        ...gitOptions,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const digest = createHash('sha256');
    let clean = true;
    let ended = true;
    let valid = true;
    child.stdout.setEncoding('utf8');
    child.stdout.on('error', () => {
      valid = false;
    });
    child.stdout.on('data', (chunk: string) => {
      if (chunk.includes('\uFFFD')) valid = false;
      if (chunk.length > 0) {
        clean = false;
        ended = chunk.endsWith('\0');
        digest.update(chunk);
      }
    });
    const [code] = await once(child, 'close');
    requireState(code === 0 && valid && (clean || ended));
    return { clean, digest: clean ? hash('[]') : digest.digest('hex') };
  }

  async function noIgnoredFiles() {
    const child = spawn(
      'git',
      [
        ...gitArgs,
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--exclude-standard',
        ...statusScope,
      ],
      {
        ...gitOptions,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    let empty = true;
    let valid = true;
    child.stdout.on('error', () => {
      valid = false;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) empty = false;
    });
    const [code] = await once(child, 'close');
    requireState(code === 0 && valid);
    return empty;
  }

  async function projectTargetIndex(
    targetOid: string,
    oidLength: number,
    ignoreCase: boolean,
  ) {
    const child = spawn('git', [...gitArgs, 'ls-tree', '-rz', targetOid], {
      ...gitOptions,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const digest = createHash('sha256');
    const seenFiles = ignoreCase ? new Set<string>() : undefined;
    const seenDirs = ignoreCase ? new Set<string>() : undefined;
    const dirs = new Set<string>();
    const rootBytes = Buffer.byteLength(root) + 1;
    let files = 0;
    let partial = '';
    let valid = true;
    child.stdout.setEncoding('utf8');
    child.stdout.on('error', () => {
      valid = false;
    });
    child.stdout.on('data', (chunk: string) => {
      if (!valid) return;
      if (chunk.includes('\uFFFD')) {
        valid = false;
        return;
      }
      const entries = (partial + chunk).split('\0');
      partial = entries.pop()!;
      for (const entry of entries) {
        const match = treeEntry.exec(entry);
        if (!match) {
          valid = false;
          return;
        }
        const [, mode, obj, filePath] = match;
        const parts = filePath.split('/');
        if (
          obj.length !== oidLength ||
          filePath.startsWith('/') ||
          filePath.endsWith('/') ||
          rootBytes + Buffer.byteLength(filePath) >= PATH_MAX ||
          parts.length >= MAX_TARGET_DEPTH ||
          parts.some(
            (part) =>
              !part ||
              part === '.' ||
              part === '..' ||
              isPrivatePathSegment(part),
          )
        ) {
          valid = false;
          return;
        }
        let prefix = '';
        for (let i = 0; i < parts.length - 1; i++) {
          prefix = i === 0 ? parts[0]! : `${prefix}/${parts[i]!}`;
          dirs.add(prefix);
        }
        files += 1;
        if (1 + files + dirs.size > MAX_TARGET_ENTRIES) {
          valid = false;
          return;
        }
        if (seenFiles && seenDirs) {
          const folded = foldPath(filePath);
          if (seenFiles.has(folded) || seenDirs.has(folded)) {
            valid = false;
            return;
          }
          seenFiles.add(folded);
          for (
            let slash = folded.lastIndexOf('/');
            slash >= 0;
            slash = folded.lastIndexOf('/', slash - 1)
          ) {
            const dir = folded.slice(0, slash);
            if (seenFiles.has(dir)) {
              valid = false;
              return;
            }
            if (seenDirs.has(dir)) break;
            seenDirs.add(dir);
          }
        }
        digest.update(`H ${mode} ${obj} 0\t${filePath}\0`);
      }
    });
    const [code] = await once(child, 'close');
    requireState(code === 0 && valid && !partial);
    return { index: digest.digest('hex'), files, dirs };
  }

  async function checkSwitchCapacity(
    target: Awaited<ReturnType<typeof projectTargetIndex>>,
    currentFiles: number,
    growth: number,
  ) {
    if (metadataEntries)
      requireState(metadataEntries.size + growth <= MAX_METADATA_ENTRIES, 503);

    // Java walks the whole checkout, including .git and ignored paths. Replace
    // the clean index's files and count shared directories only once. Git may
    // prune empty directories, but admission cannot rely on it doing so.
    let entries = 1;
    const pending = [''];
    while (pending.length) {
      const dir = pending.pop()!;
      for await (const entry of await opendir(join(root, dir), {
        bufferSize: 256,
      })) {
        deadline.throwIfAborted();
        requireState(++entries <= MAX_TARGET_ENTRIES);
        if (!entry.isDirectory()) continue;
        requireState(!entry.name.includes('\uFFFD'));
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        target.dirs.delete(path);
        pending.push(path);
      }
    }
    requireState(
      entries - currentFiles + target.files + target.dirs.size + growth <=
        MAX_TARGET_ENTRIES,
    );
  }

  /**
   * One-pass scan of target blobs recording, per path, whether it holds a CR
   * byte and whether it looks binary (NUL in the first 8 KiB, like Git). The
   * caller decides which combination is dangerous for that path's attributes.
   */
  async function scanBlobs(targetOid: string, paths: string[]) {
    const flags = new Map<string, { cr: boolean; nul: boolean }>();
    const child = spawn('git', [...gitArgs, 'cat-file', '--batch'], {
      ...gitOptions,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const stdout = child.stdout;
    const stdin = child.stdin;
    if (!stdout || !stdin)
      return new Map(paths.map((path) => [path, { cr: true, nul: false }]));
    let pending: Buffer = Buffer.alloc(0);
    let body = -1;
    let left = 0;
    let cr = false;
    let nul = false;
    let inBody = 0;
    let index = 0;
    let scanned = 0;
    let overflow = false;
    let valid = true;
    const finish = (failed = false) => {
      const path = paths[index];
      if (path !== undefined)
        flags.set(path, {
          // A failed or oversized read is treated as dangerous in both modes.
          cr: failed || overflow || cr,
          nul: failed || overflow ? false : nul,
        });
      index++;
      body = -1;
      left = 0;
      cr = false;
      nul = false;
      inBody = 0;
    };
    stdout.on('error', () => {
      valid = false;
    });
    stdin.on('error', () => {
      valid = false;
    });
    stdout.on('data', (chunk: Buffer) => {
      if (!valid) return;
      scanned += chunk.length;
      if (scanned > MAX_SCAN_BYTES) overflow = true;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        if (body < 0) {
          const nl = pending.indexOf(0x0a);
          if (nl < 0) return;
          const header = pending.subarray(0, nl).toString('utf8');
          pending = pending.subarray(nl + 1);
          const match = /^\S+ \w+ (\d+)$/.exec(header);
          if (!match) {
            // "<spec> missing" or an unexpected shape: probe defensively.
            finish(true);
            continue;
          }
          body = Number(match[1]);
          left = body + 1;
          continue;
        }
        const take = Math.min(pending.length, left);
        if (take > 0) {
          const segment = pending.subarray(0, take);
          if (!cr && segment.includes(0x0d)) cr = true;
          if (!nul && inBody < 8000) {
            const head = segment.subarray(0, Math.max(0, 8000 - inBody));
            if (head.includes(0x00)) nul = true;
          }
          inBody += take;
          pending = pending.subarray(take);
          left -= take;
        }
        if (left > 0) return;
        finish();
      }
    });
    child.on('error', () => {
      valid = false;
    });
    for (const path of paths) stdin.write(`${targetOid}:${path}\n`);
    stdin.end();
    const [code] = await once(child, 'close');
    requireState(code === 0 && valid && index === paths.length);
    return flags;
  }

  async function checkConvertedBlobs(
    targetOid: string,
    paths: string[],
    autocrlf: string,
  ) {
    if (!paths.length) return;
    const listing = await rawGit(
      ['check-attr', '--stdin', '-z', '--all'],
      Buffer.from(paths.map((path) => `${path}\0`).join('')),
    );
    const fields = listing.toString('utf8').split('\0');
    // `text` set or a bare `eol` normalise every time (no content check), which
    // is different from `text=auto`/core.autocrlf, where Git skips binaries.
    const explicit = new Set<string>();
    const autoText = new Set<string>();
    const binary = new Set<string>();
    const risky = new Set<string>();
    for (let i = 0; i + 2 < fields.length && fields[i]; i += 3) {
      const path = fields[i]!;
      const name = fields[i + 1]!;
      const value = fields[i + 2]!;
      if (name === 'text') {
        if (value === 'unset') binary.add(path);
        else if (value === 'set' || value === 'true') explicit.add(path);
        else if (value === 'auto') autoText.add(path);
        else if (value !== 'unspecified') autoText.add(path);
      } else if (name === 'eol') {
        if (value === 'lf' || value === 'crlf') {
          if (!autoText.has(path)) explicit.add(path);
        }
      } else if (
        (name === 'filter' ||
          name === 'working-tree-encoding' ||
          name === 'ident' ||
          name === 'crlf') &&
        value !== 'unspecified' &&
        value !== 'unset'
      )
        risky.add(path);
    }
    // core.autocrlf only decides the default action for paths with no text-ish
    // attribute, and that action is the auto one.
    const forced = autocrlf === 'true' || autocrlf === 'input';
    const scanned: string[] = [];
    const modes = new Map<string, 'explicit' | 'auto'>();
    for (const path of paths) {
      if (binary.has(path)) continue;
      const mode = explicit.has(path)
        ? 'explicit'
        : autoText.has(path) || forced
          ? 'auto'
          : undefined;
      if (!mode) continue;
      // `cat-file --batch` is line oriented, so an embedded newline has to be
      // probed through argv instead of the batch scan.
      if (path.includes('\n')) risky.add(path);
      else {
        scanned.push(path);
        modes.set(path, mode);
      }
    }
    if (scanned.length) {
      const flags = await scanBlobs(targetOid, scanned);
      for (const path of scanned) {
        const flag = flags.get(path);
        if (!flag?.cr) continue;
        // Only the auto action consults Git's binary heuristic; explicit text
        // normalises a NUL-bearing blob just the same.
        if (modes.get(path) === 'explicit' || !flag.nul) risky.add(path);
      }
    }
    requireState(risky.size <= MAX_CONVERTED_BLOBS);
    for (const path of risky) {
      deadline.throwIfAborted();
      const blob = await git('rev-parse', '--verify', `${targetOid}:${path}`);
      const filtered = await rawGit([
        'cat-file',
        '--filters',
        `${targetOid}:${path}`,
      ]);
      const roundTrip = (
        await rawGit(['hash-object', '--stdin', `--path=${path}`], filtered)
      )
        .toString('utf8')
        .trim();
      // A blob whose filtered form cleans back to a different object checks out
      // dirty, so the predicted clean worktree would be wrong.
      requireState(roundTrip === blob);
    }
  }

  async function checkSwitchGuards(
    fromOid: string,
    toOid: string,
    ignoreCase: boolean,
    autocrlf: string,
  ) {
    if (fromOid === toOid) return;
    const diff = await git(
      'diff-tree',
      '-r',
      '--no-commit-id',
      '--no-renames',
      '--raw',
      '--no-abbrev',
      '-z',
      fromOid,
      toOid,
    );
    if (!diff) return;
    const fields = diff.split('\0');
    requireState(fields.pop() === '' && fields.length % 2 === 0);
    const added: string[] = [];
    const deleted = new Set<string>();
    const changed: string[] = [];
    const blobs = new Set<string>();
    let ignoreRules = false;
    let attributes = false;
    for (let i = 0; i < fields.length; i += 2) {
      const [, , , blob, status] = fields[i]!.split(' ');
      const filePath = fields[i + 1]!;
      requireState(
        (status === 'A' ||
          status === 'D' ||
          status === 'M' ||
          status === 'T') &&
          filePath.length > 0,
      );
      const base = filePath.slice(filePath.lastIndexOf('/') + 1);
      // A case-insensitive volume (or a server that normalises names) can map
      // `.gitignore.`, `.gitignore ` and `x:.gitignore` onto the real rule file,
      // so those spellings are folded whenever the repository is insensitive.
      const folded = base.toLowerCase();
      const rule = ignoreCase
        ? folded.split(':', 1)[0]!.replace(/[. ]+$/, '')
        : base;
      if (rule === '.gitignore') ignoreRules = true;
      else if (rule === '.gitattributes') attributes = true;
      if (status === 'A') added.push(filePath);
      else if (status === 'D') deleted.add(filePath);
      if (status !== 'D') {
        requireState(oid.test(blob));
        blobs.add(blob);
        changed.push(filePath);
      }
    }
    // A changed attribute file can renormalize tracked content on checkout, and
    // a changed ignore rule can turn an ignored file into an untracked one; both
    // hazards are decided here so prepare never predicts a clean worktree.
    requireState(!attributes);
    if (ignoreRules) requireState(await noIgnoredFiles());
    // ls-tree reports the recorded mode even if checkout cannot find the blob.
    if (blobs.size) {
      const types = await rawGit(
        ['cat-file', '--batch-check=%(objecttype)'],
        Buffer.from([...blobs].join('\n') + '\n'),
      );
      requireState(types.toString() === 'blob\n'.repeat(blobs.size));
    }
    await checkConvertedBlobs(toOid, changed, autocrlf);
    if (!added.length) return;
    const deletedByFold = new Map<string, string[]>();
    if (ignoreCase) {
      for (const path of deleted) {
        const folded = foldPath(path);
        const list = deletedByFold.get(folded);
        if (list) list.push(path);
        else deletedByFold.set(folded, [path]);
      }
    }
    const isDeletedEntry = async (rel: string, info: Stats) => {
      if (deleted.has(rel)) return true;
      if (!ignoreCase) return false;
      const candidates = deletedByFold.get(foldPath(rel));
      if (!candidates) return false;
      for (const candidate of candidates) {
        const candidateInfo = await exists(join(root, candidate));
        if (
          candidateInfo &&
          candidateInfo.dev === info.dev &&
          candidateInfo.ino === info.ino
        )
          return true;
      }
      return false;
    };
    const ancestorState = new Map<string, 'absent' | 'dir'>();
    for (const targetPath of added) {
      deadline.throwIfAborted();
      const parts = targetPath.split('/');
      // A missing ancestor can mask ENAMETOOLONG. Probe long components at
      // the existing root so APFS can still accept multibyte names.
      for (const part of parts) {
        if (Buffer.byteLength(part) > 255) await exists(join(root, part));
      }
      let skipped = false;
      let prefix = '';
      for (let i = 0; i < parts.length - 1; i++) {
        prefix = i === 0 ? parts[0]! : `${prefix}/${parts[i]!}`;
        const cached = ancestorState.get(prefix);
        if (cached === 'absent') {
          skipped = true;
          break;
        }
        if (cached === 'dir') continue;
        const info = await exists(join(root, prefix));
        if (!info) {
          ancestorState.set(prefix, 'absent');
          skipped = true;
          break;
        }
        if (info.isDirectory()) {
          ancestorState.set(prefix, 'dir');
          continue;
        }
        requireState(await isDeletedEntry(prefix, info));
        ancestorState.set(prefix, 'absent');
        skipped = true;
        break;
      }
      if (skipped) continue;
      const info = await exists(join(root, targetPath));
      if (!info) continue;
      if (!info.isDirectory()) {
        requireState(await isDeletedEntry(targetPath, info));
        continue;
      }
      const pending = [targetPath];
      while (pending.length) {
        const dirRel = pending.pop()!;
        for await (const entry of await opendir(join(root, dirRel))) {
          deadline.throwIfAborted();
          requireState(!entry.name.includes('\uFFFD'));
          const childRel = `${dirRel}/${entry.name}`;
          if (entry.isDirectory()) {
            requireState(!/^\.git$/i.test(entry.name));
            pending.push(childRel);
            continue;
          }
          const childInfo = await exists(join(root, childRel));
          requireState(
            childInfo && (await isDeletedEntry(childRel, childInfo)),
          );
        }
      }
    }
  }

  function symbolicHead() {
    // Revision parsing is ambiguous when another ref is also named HEAD.
    return git('symbolic-ref', '--quiet', 'HEAD').catch(
      (error: ExecFileException) => {
        if (error.code === 1) return 'HEAD';
        throw error;
      },
    );
  }

  try {
    const dot = await exists(join(root, '.git'));
    requireState(
      dot && !dot.isSymbolicLink() && (dot.isFile() || dot.isDirectory()),
    );
    const dir = await git('rev-parse', '--absolute-git-dir');
    const common = await git(
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    requireState(
      (await realpath(dir)) === dir && (await realpath(common)) === common,
    );
    requireState(!(await exists(join(common, 'worktrees')))?.isSymbolicLink());
    const readWorktrees = () => git('worktree', 'list', '--porcelain', '-z');
    const worktrees = await readWorktrees();
    if (dot.isFile()) {
      requireState(
        dirname(dir) === join(common, 'worktrees') &&
          !(await exists(join(dir, 'gitdir')))?.isSymbolicLink() &&
          worktrees.split('\0').includes(`worktree ${await realpath(root)}`),
      );
    } else
      requireState(
        common === dir && dir === join(await realpath(root), '.git'),
      );
    requireState(!(await exists(join(common, 'objects/info/alternates'))));
    for (const path of [
      'config',
      'logs',
      'refs/heads',
      'refs/remotes',
      'refs',
      'objects',
      'packed-refs',
    ]) {
      requireState(!(await exists(join(common, path)))?.isSymbolicLink());
    }
    for (const path of ['HEAD', 'index', 'refs'])
      requireState(!(await exists(join(dir, path)))?.isSymbolicLink());
    const readConfig = () =>
      git('config', '--local', '--no-includes', '-z', '--list');
    const config = await readConfig();
    const settings = new Map<string, string>();
    const remotes: Snapshot['remotes'] = [];
    const entries = config.split('\0').filter(Boolean);
    for (const entry of entries) {
      const end = entry.indexOf('\n');
      requireState(end > 0);
      const key = entry.slice(0, end);
      const value = entry.slice(end + 1);
      const isRemoteUrl = key.startsWith('remote.') && key.endsWith('.url');
      requireState(
        !(isRemoteUrl && settings.has(key)) &&
          !/^include(if)?\./.test(key) &&
          key !== 'extensions.worktreeconfig' &&
          (input.operation === 'refs' ||
            !/^(url\.|filter\.|credential\.|submodule\.|core\.(worktree|attributesfile|excludesfile|sparsecheckout|fsmonitor|hookspath|ignorestat)|extensions\.partialclone)/.test(
              key,
            )),
      );
      settings.set(key, value);
      if (!key.startsWith('remote.')) continue;
      if (!key.slice(7).includes('.')) continue;
      const match =
        /^remote\.([A-Za-z0-9_][A-Za-z0-9_.-]{0,253})\.[a-z0-9-]+$/.exec(key);
      requireState(match && !match[1].includes('..'));
      if (key.endsWith('.url'))
        remotes.push(
          safeUrl.test(value)
            ? { name: match[1], url: value }
            : { name: match[1] },
        );
    }
    for (const key of settings.keys()) {
      if (key.startsWith('remote.'))
        requireState(settings.has(key.replace(/\.fetch$/, '.url')));
    }
    requireState(
      (await git('rev-parse', '--show-toplevel')) === (await realpath(root)),
    );
    const format =
      '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(worktreepath)%00%(upstream)%00%(symref)';
    const readRefs = () =>
      git('for-each-ref', format, 'refs/heads', 'refs/remotes');
    const refs = await readRefs();
    const shallow =
      (await git('rev-parse', '--is-shallow-repository')) === 'true';
    const rows = refs
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\0'));
    requireState(
      rows.length <= 1000 &&
        rows.every((row) => row.length === 6 && oid.test(row[1])),
    );
    const tips = new Map(rows.map(([ref, tip]) => [ref, tip]));
    const branches: Branch[] = [];
    for (const [ref, tip, marker, path, upstream, symbolic] of rows) {
      if (!ref.startsWith('refs/heads/')) continue;
      requireState(!symbolic);
      const current = marker === '*';
      const branch: Branch = {
        name: ref.slice(11),
        oid: tip,
        current,
        occupied: !!path && !current,
      };
      if (upstream) {
        branch.upstream = upstream.replace(/^refs\/(heads|remotes)\//, '');
        const other = tips.get(upstream);
        if (input.operation === 'refs' && other && !shallow) {
          const counts = await git(
            'rev-list',
            '--left-right',
            '--count',
            `${tip}...${other}`,
          );
          const [ahead, behind] = counts.split('\t').map(Number);
          requireState(
            Number.isSafeInteger(ahead) && Number.isSafeInteger(behind),
          );
          Object.assign(branch, { ahead, behind });
        }
      }
      branches.push(branch);
    }
    const head = await git('rev-parse', '--verify', 'HEAD^{commit}');
    const file = join(common, 'config');
    const info = await lstat(file);
    requireState(info.isFile() && info.size <= 1024 * 1024);
    const original = await readFile(file);
    const readAllRefs = () =>
      git('for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)');
    const allRefsText = await readAllRefs();
    const allRefs = allRefsText.split('\n');
    const refsVersion = createHash('sha256')
      .update(hash(original))
      .update(JSON.stringify([config, refs, allRefsText, head, worktrees]))
      .digest('hex');
    const { operation } = input;
    if (operation === 'refs')
      return {
        operation,
        data: { v: 1, head, refsVersion, branches, remotes },
      };
    const { name } = input;
    const digestRefs = (lines: string[]) => {
      requireState(Buffer.byteLength(lines.join('\n')) + 1 <= 1024 * 1024);
      return hash(JSON.stringify(lines.sort()));
    };
    const refsDigest = digestRefs(allRefs);
    const before: Evidence | undefined = phase
      ? {
          head,
          symbolicRef: hash(await symbolicHead()),
          index: await scanListing(['ls-files', '-svz']),
          files: (await observeFiles()).digest,
          refs: refsDigest,
          config: hash(original),
        }
      : undefined;
    if (phase === 'actual' && before)
      return { operation: phase, data: { v: 1, actual: before } };
    const current = branches.find((b) => b.current && b.oid === head);
    requireState(current);
    requireState(
      input.expectedHead === head && input.refsVersion === refsVersion,
    );
    for (const state of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'REBASE_HEAD',
      'rebase-apply',
      'rebase-merge',
      'sequencer',
      'BISECT_LOG',
      'index.lock',
      'HEAD.lock',
    ])
      requireState(!(await exists(join(dir, state))));
    requireState(!(await git('ls-files', '-u')));
    async function recheck() {
      requireState(
        (await readConfig()) === config &&
          (await readRefs()) === refs &&
          (await readAllRefs()) === allRefsText &&
          (await readWorktrees()) === worktrees &&
          (await git('rev-parse', 'HEAD')) === head &&
          (await readFile(file)).equals(original),
      );
    }
    if (operation === 'createBranch' || operation === 'switchBranch') {
      const checkBranchPaths = async () => {
        for (const base of ['refs/heads', 'logs/refs/heads']) {
          let path = common;
          for (const part of `${base}/${name}`.split('/')) {
            path = join(path, part);
            requireState(!(await exists(path))?.isSymbolicLink());
          }
        }
        if (process.platform === 'darwin' || process.platform === 'win32') {
          const parts = name.split('/');
          let dirPath = join(common, 'refs/heads');
          for (const part of parts) {
            const entries = await readdir(dirPath).catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
                return undefined;
              },
            );
            if (!entries) break;
            requireState(
              !entries.some(
                (entry) =>
                  entry.toLowerCase() === part.toLowerCase() && entry !== part,
              ),
            );
            dirPath = join(dirPath, part);
          }
        }
      };
      await checkBranchPaths();
      const target = branches.find((b) => b.name === name);
      if (operation === 'createBranch') {
        // Unborn branches reserve a worktree HEAD but have no ref to enumerate.
        const reserved = `branch refs/heads/${name.toLowerCase()}`;
        requireState(
          !target &&
            !worktrees
              .split('\0')
              .some((field) => field.toLowerCase() === reserved),
        );
        // for-each-ref omits dangling symrefs that creating this branch could resolve.
        requireState(
          (settings.get('extensions.refstorage') ?? 'files') === 'files',
        );
        const ref = `refs/heads/${name}`;
        requireState(
          rows.length < 1000 &&
            !(await exists(join(common, `${ref}.lock`))) &&
            !branches.some(
              (branch) =>
                branch.name.startsWith(`${name}/`) ||
                name.startsWith(`${branch.name}/`),
            ),
        );
        const projectedRefs = digestRefs([...allRefs, `${ref}\0${head}\0`]);
        await recheck();
        const listed = new Set(allRefs.map((line) => line.split('\0')[0]));
        const bases = [common];
        const linked = join(common, 'worktrees');
        if (await exists(linked)) {
          for await (const entry of await opendir(linked)) {
            requireState(!entry.isSymbolicLink());
            if (entry.isDirectory()) bases.push(join(linked, entry.name));
          }
        }
        for (const base of bases) {
          const refsDir = await exists(join(base, 'refs'));
          if (!refsDir) continue;
          requireState(refsDir.isDirectory());
          let privateRefs: Set<string> | undefined;
          const pending = ['refs'];
          while (pending.length) {
            const parent = pending.pop()!;
            for await (const entry of await opendir(join(base, parent))) {
              deadline.throwIfAborted();
              const path = `${parent}/${entry.name}`;
              if (entry.isDirectory()) {
                pending.push(path);
                continue;
              }
              requireState(entry.isFile());
              if (
                base !== dir &&
                /^refs\/(worktree|bisect|rewritten)\//.test(path)
              ) {
                // Only the owning worktree can enumerate its private refs.
                privateRefs ??= new Set(
                  (
                    await git(
                      `--git-dir=${base}`,
                      'for-each-ref',
                      '--format=%(refname)',
                      'refs/worktree',
                      'refs/bisect',
                      'refs/rewritten',
                    )
                  ).split('\n'),
                );
                requireState(privateRefs.has(path));
              } else requireState(listed.has(path));
            }
          }
        }
        await checkBranchPaths();
        if (before) {
          const intended = {
            ...before,
            refs: projectedRefs,
          };
          return { operation: 'prepare', data: { v: 1, before, intended } };
        }
        await git(
          'update-ref',
          '--no-deref',
          `refs/heads/${name}`,
          head,
          '0'.repeat(head.length),
        );
      } else {
        requireState(target && !target.current && !target.occupied);
        // refs/heads only ever holds commits; peel anyway so every later read
        // (tree projection, diff, intended head) sees the commit object, and
        // refuse a loose ref aimed at an annotated tag object.
        const targetOid = await git(
          'rev-parse',
          '--verify',
          `${target.oid}^{commit}`,
        );
        requireState(target.oid === targetOid);
        // for-each-ref reports the final target. A chain through HEAD changes
        // that field even when both branch tips point at the same commit.
        const currentRef = `refs/heads/${current.name}`;
        for (const line of allRefs) {
          if (!line.endsWith(`\0${currentRef}`)) continue;
          let ref = line.split('\0', 1)[0]!;
          while (ref !== currentRef) {
            ref = await git('symbolic-ref', '--no-recurse', '--', ref);
            requireState(ref !== 'HEAD');
          }
        }
        const ignoreCase =
          truthy(settings.get('core.ignorecase')) ||
          process.platform === 'darwin' ||
          process.platform === 'win32';
        // Symlink and runtime-private entries are refused on both sides: the
        // access layer rejects symlinks, and a private path would be hidden by
        // the status probe while still landing in the checkout.
        let currentFiles = 0;
        const currentIndex = await scanListing(
          ['ls-files', '-svz'],
          (entry) => {
            currentFiles++;
            const tab = entry.indexOf('\t');
            if (!/^H (?:100644|100755) /.test(entry) || tab < 0) return true;
            const parts = entry.slice(tab + 1).split('/');
            return (
              parts.length >= MAX_TARGET_DEPTH ||
              parts.some((part) => isPrivatePathSegment(part))
            );
          },
        );
        if (before) requireState(currentIndex === before.index);
        const projected = await projectTargetIndex(
          targetOid,
          head.length,
          ignoreCase,
        );
        const status = await observeFiles();
        requireState(
          status.clean && (!before || before.files === status.digest),
        );
        let growth = 0;
        if (dot.isDirectory()) {
          if (!(await exists(join(dir, 'index')))) growth++;
          if (settings.get('extensions.refstorage') === 'reftable') growth++;
          else {
            if (!(await exists(join(dir, 'logs')))) growth++;
            if (!(await exists(join(dir, 'logs/HEAD')))) growth++;
          }
          const split = settings.has('core.splitindex')
            ? (await git('config', '--bool', 'core.splitindex')) === 'true'
            : await git('rev-parse', '--shared-index-path');
          if (split) growth++;
        }
        await checkSwitchCapacity(projected, currentFiles, growth);
        const autocrlfValue = (
          settings.get('core.autocrlf') ?? ''
        ).toLowerCase();
        await checkSwitchGuards(
          head,
          targetOid,
          ignoreCase,
          autocrlfValue === 'input'
            ? 'input'
            : truthy(autocrlfValue)
              ? 'true'
              : '',
        );
        await recheck();
        await checkBranchPaths();
        requireState(
          (await scanListing(['ls-files', '-svz'])) === currentIndex &&
            (await observeFiles()).clean,
        );
        if (before) {
          const symbolicRef = hash(`refs/heads/${name}`);
          requireState(before.symbolicRef !== symbolicRef);
          const intended: Evidence = {
            ...before,
            head: targetOid,
            symbolicRef,
            index: projected.index,
            files: hash('[]'),
          };
          return { operation: 'prepare', data: { v: 1, before, intended } };
        }
        await git(
          'switch',
          '--no-guess',
          '--no-overwrite-ignore',
          '--no-recurse-submodules',
          '--',
          name,
        );
        requireState(
          (await git('symbolic-ref', 'HEAD')) === `refs/heads/${name}` &&
            (await git('rev-parse', 'HEAD')) === targetOid,
        );
        // Best-effort race guard: a modification that slipped past the
        // prediction shows up here while the executed result is still known.
        requireState((await observeFiles()).clean);
        return { operation, data: { v: 1, head: targetOid } };
      }
    } else {
      const remote = remotes.find((r) => r.name === name);
      requireState(operation === 'addRemote' ? !remote : remote);
      if (operation === 'removeRemote') {
        requireState(
          !rows.some(([ref]) => ref.startsWith(`refs/remotes/${name}/`)) &&
            !entries.some((entry) => {
              const end = entry.indexOf('\n');
              const key = entry.slice(0, end);
              return (
                entry.slice(end + 1) === name &&
                (/^branch\..+\.(remote|pushremote)$/.test(key) ||
                  key === 'remote.pushdefault')
              );
            }),
        );
        const refNames = allRefs.map((line) => line.split('\0')[0]);
        for (const spec of entries
          .filter((entry) => entry.startsWith(`remote.${name}.fetch\n`))
          .map((entry) => entry.slice(`remote.${name}.fetch\n`.length))) {
          const clean = spec.startsWith('+') ? spec.slice(1) : spec;
          if (clean.startsWith('^')) continue;
          const colon = clean.indexOf(':');
          requireState(colon > 0 && clean.indexOf(':', colon + 1) === -1);
          const dst = clean.slice(colon + 1);
          const star = dst.indexOf('*');
          requireState(
            dst.startsWith('refs/') && star === dst.lastIndexOf('*'),
          );
          requireState(
            !refNames.some((ref) =>
              star === -1
                ? ref === dst
                : ref.length >= dst.length - 1 &&
                  ref.startsWith(dst.slice(0, star)) &&
                  ref.endsWith(dst.slice(star + 1)),
            ),
          );
        }
      }
      const lock = `${file}.lock`;
      requireState(
        !(await exists(lock)) &&
          (operation !== 'setRemote' || remote?.url !== input.url),
      );
      const temp = await mkdtemp(
        join(before ? tmpdir() : common, 'refs-config-'),
      );
      try {
        const candidate = join(temp, 'config');
        await writeFile(candidate, original, { mode: info.mode & 0o777 });
        const edit = (...args: string[]) =>
          git('config', '--file', candidate, ...args);
        requireState((await edit('--no-includes', '-z', '--list')) === config);
        let expected = entries;
        if (input.operation === 'removeRemote') {
          await edit('--remove-section', `remote.${name}`);
          expected = entries.filter((entry) => {
            const key = entry.slice(0, entry.indexOf('\n'));
            return !(
              key.startsWith('remote.') &&
              key.slice(7, key.lastIndexOf('.')) === name
            );
          });
        } else {
          await edit(`remote.${name}.url`, input.url);
          expected = [
            ...entries.filter(
              (entry) => !entry.startsWith(`remote.${name}.url\n`),
            ),
            `remote.${name}.url\n${input.url}`,
          ];
          if (operation === 'addRemote') {
            const fetch = `+refs/heads/*:refs/remotes/${name}/*`;
            await edit(`remote.${name}.fetch`, fetch);
            expected.push(`remote.${name}.fetch\n${fetch}`);
          }
        }
        const candidateBytes = await readFile(candidate);
        requireState(
          candidateBytes.length <= 1024 * 1024 &&
            !candidateBytes.equals(original),
        );
        const candidateEntries = (await edit('--no-includes', '-z', '--list'))
          .split('\0')
          .filter(Boolean);
        requireState(
          candidateEntries.sort().join('\0') === expected.sort().join('\0'),
        );
        await recheck();
        if (before) {
          const intended = { ...before, config: hash(candidateBytes) };
          return { operation: 'prepare', data: { v: 1, before, intended } };
        }
        // Publish only while owning Git's exclusive lock and matching the exact input bytes.
        const staged = await lstat(candidate);
        await link(candidate, lock);
        const ownsLock = async () => {
          const current = await exists(lock);
          return current?.dev === staged.dev && current.ino === staged.ino;
        };
        try {
          requireState(
            (await readFile(file)).equals(original) && (await ownsLock()),
          );
          deadline.throwIfAborted();
          await rename(lock, file);
        } catch (error) {
          if (await ownsLock()) await unlink(lock);
          throw error;
        }
      } finally {
        await rm(temp, { recursive: true });
      }
    }
    return { operation, data: { v: 1, head } };
  } catch (error) {
    log.warn(
      'Git refs worker unavailable: %s',
      error instanceof Error ? error.message : String(error),
    );
    if (
      error instanceof Error &&
      'status' in error &&
      (error.status === 400 || error.status === 503)
    )
      throw error;
    throw Object.assign(new Error('Refs unavailable'), { status: 409 });
  }
}
