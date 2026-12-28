/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

export type Context = { root: string; signal: AbortSignal };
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

function exactObject(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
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

function validate(input: Input) {
  requireState(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.hasOwn(input, 'operation'),
    400,
  );
  if (input.operation === 'refs') {
    requireState(exactObject(input, ['operation']), 400);
    return;
  }
  const { operation, name, expectedHead, refsVersion } = input;
  const url = operation === 'addRemote' || operation === 'setRemote';
  const branch = operation === 'createBranch' || operation === 'switchBranch';
  requireState(
    (branch || url || operation === 'removeRemote') &&
      exactObject(
        input,
        url
          ? ['operation', 'name', 'expectedHead', 'refsVersion', 'url']
          : ['operation', 'name', 'expectedHead', 'refsVersion'],
      ) &&
      typeof expectedHead === 'string' &&
      oid.test(expectedHead) &&
      typeof refsVersion === 'string' &&
      /^[a-f0-9]{64}$/.test(refsVersion) &&
      typeof name === 'string' &&
      (branch ? validBranchName(name) : remoteName.test(name)) &&
      (!url || (typeof input.url === 'string' && safeUrl.test(input.url))),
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
  requireState(
    exactObject(raw, ['phase', 'input']) &&
      (raw['phase'] === 'prepare' || raw['phase'] === 'actual'),
    400,
  );
  const result = await worker(
    ctx,
    raw['input'] as Input,
    raw['phase'] as 'prepare' | 'actual',
  );
  requireState(result.operation === raw['phase']);
  return result;
}

export async function run(ctx: Context, input: Input): Promise<Output> {
  const result = await worker(ctx, input);
  requireState(result.operation !== 'prepare' && result.operation !== 'actual');
  return result;
}

async function worker(
  { root, signal }: Context,
  input: Input,
  phase?: Plan['operation'],
): Promise<Output | Plan> {
  validate(input);
  requireState(
    !phase ||
      (input.operation !== 'refs' && input.operation !== 'switchBranch'),
    400,
  );
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  async function git(...args: string[]) {
    const { stdout } = await exec(
      'git',
      [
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
        ...args,
      ],
      {
        cwd: root,
        windowsHide: true,
        signal: deadline,
        maxBuffer: 64 * 1024 * 1024,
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
      },
    );
    requireState(!stdout.includes('\uFFFD'));
    return stdout.replace(/\n$/, '');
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
          !/^(include(if)?\.|url\.|filter\.|credential\.|submodule\.|core\.(worktree|attributesfile|excludesfile|sparsecheckout|fsmonitor|hookspath)|extensions\.(worktreeconfig|partialclone))/.test(
            key,
          ),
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
    const before: Evidence | undefined = phase
      ? {
          head,
          symbolicRef: hash(
            await git('rev-parse', '--symbolic-full-name', 'HEAD'),
          ),
          index: hash(await git('ls-files', '-svz')),
          files: hash('[]'),
          refs: digestRefs(allRefs),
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
      'rebase-apply',
      'rebase-merge',
      'sequencer',
      'BISECT_LOG',
      'index.lock',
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
        const listed = new Set(allRefs.map((line) => line.split('\0')[0]));
        for (const base of dir === common ? [common] : [common, dir]) {
          if (!(await exists(join(base, 'refs')))) continue;
          const pending = ['refs'];
          while (pending.length) {
            const parent = pending.pop()!;
            for await (const entry of await opendir(join(base, parent))) {
              deadline.throwIfAborted();
              const path = `${parent}/${entry.name}`;
              if (entry.isDirectory()) {
                const mainPrivateDir =
                  base === common &&
                  dir !== common &&
                  parent === 'refs' &&
                  (entry.name === 'worktree' ||
                    entry.name === 'bisect' ||
                    entry.name === 'rewritten');
                if (!mainPrivateDir) pending.push(path);
              } else requireState(entry.isFile() && listed.has(path));
            }
          }
        }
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
        requireState(
          !/^(?:[a-z]|S) |^H 160000 /m.test(
            await git('ls-files', '-v', '--stage'),
          ),
        );
        requireState(!/^160000 /m.test(await git('ls-tree', '-r', target.oid)));
        requireState(
          !(await git(
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
            '--ignore-submodules=none',
          )),
        );
        await recheck();
        await checkBranchPaths();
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
            (await git('rev-parse', 'HEAD')) === target.oid,
        );
        return { operation, data: { v: 1, head: target.oid } };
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
            !rows.some(([ref]) =>
              star === -1 ? ref === dst : ref.startsWith(dst.slice(0, star)),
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
    if (error instanceof Error && 'status' in error && error.status === 400)
      throw error;
    throw Object.assign(new Error('Refs unavailable'), { status: 409 });
  }
}
