import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  link,
  lstat,
  mkdtemp,
  opendir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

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

function validate(input: Input) {
  requireState(
    input && typeof input === 'object' && !Array.isArray(input),
    400,
  );
  if (input.operation === 'refs') {
    requireState(Object.keys(input).length === 1, 400);
    return;
  }
  const { operation, name, expectedHead, refsVersion } = input;
  const url = operation === 'addRemote' || operation === 'setRemote';
  const branch = operation === 'createBranch' || operation === 'switchBranch';
  requireState(
    (branch || url || operation === 'removeRemote') &&
      Object.keys(input).length === (url ? 5 : 4) &&
      typeof expectedHead === 'string' &&
      oid.test(expectedHead) &&
      typeof refsVersion === 'string' &&
      /^[a-f0-9]{64}$/.test(refsVersion) &&
      typeof name === 'string' &&
      (branch
        ? /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/.test(name) && name !== 'HEAD'
        : remoteName.test(name)) &&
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
  const { phase, input } = raw;
  requireState(
    Object.keys(raw).length === 2 &&
      (phase === 'prepare' || phase === 'actual'),
    400,
  );
  const result = await worker(ctx, input as Input, phase);
  requireState(result.operation === phase);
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
        'core.hooksPath=/dev/null',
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
        signal: deadline,
        maxBuffer: 1024 * 1024,
        env: {
          PATH: '/usr/bin:/bin',
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_CEILING_DIRECTORIES: join(root, '..'),
          GIT_CONFIG_GLOBAL: '/dev/null',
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
    for (const path of ['HEAD', 'index'])
      requireState(!(await exists(join(dir, path)))?.isSymbolicLink());
    const readConfig = () =>
      git('config', '--local', '--no-includes', '-z', '--list');
    const config = await readConfig();
    const settings = new Map<string, string>();
    const remotes: Snapshot['remotes'] = [];
    for (const entry of config.split('\0').filter(Boolean)) {
      const end = entry.indexOf('\n');
      requireState(end > 0);
      const key = entry.slice(0, end);
      const value = entry.slice(end + 1);
      requireState(
        !settings.has(key) &&
          !/^(include(if)?\.|url\.|filter\.|credential\.|submodule\.|core\.(worktree|attributesfile|excludesfile|sparsecheckout|fsmonitor|hookspath)|extensions\.(worktreeconfig|partialclone))/.test(
            key,
          ),
      );
      settings.set(key, value);
      if (!key.startsWith('remote.')) continue;
      const match = /^remote\.([^.]+)\.(url|fetch)$/.exec(key);
      requireState(match && remoteName.test(match[1]));
      const name = match[1];
      if (match[2] === 'url')
        remotes.push(safeUrl.test(value) ? { name, url: value } : { name });
      else requireState(value === `+refs/heads/*:refs/remotes/${name}/*`);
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
    const refsVersion = createHash('sha256')
      .update(hash(original))
      .update(JSON.stringify([config, refs, head, worktrees]))
      .digest('hex');
    const { operation } = input;
    if (operation === 'refs')
      return {
        operation,
        data: { v: 1, head, refsVersion, branches, remotes },
      };
    const { name } = input;
    const current = branches.find((b) => b.current && b.oid === head);
    requireState(current);
    const allRefs =
      phase || operation === 'createBranch'
        ? (
            await git(
              'for-each-ref',
              '--format=%(refname)%00%(objectname)%00%(symref)',
            )
          ).split('\n')
        : [];
    const digestRefs = (lines: string[]) => {
      requireState(Buffer.byteLength(lines.join('\n')) + 1 <= 1024 * 1024);
      return hash(JSON.stringify(lines.sort()));
    };
    const before: Evidence | undefined = phase
      ? {
          head,
          symbolicRef: hash(`refs/heads/${current.name}`),
          index: hash(await git('ls-files', '-svz')),
          files: hash('[]'),
          refs: digestRefs(allRefs),
          config: hash(original),
        }
      : undefined;
    if (phase === 'actual' && before)
      return { operation: phase, data: { v: 1, actual: before } };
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
          (await readWorktrees()) === worktrees &&
          (await git('rev-parse', 'HEAD')) === head &&
          (await readFile(file)).equals(original),
      );
    }
    if (operation === 'createBranch' || operation === 'switchBranch') {
      requireState(
        !name.includes('..') &&
          !name.includes('//') &&
          !name.endsWith('/') &&
          !name.endsWith('.') &&
          !name
            .split('/')
            .some((part) => part.startsWith('.') || part.endsWith('.lock')),
        400,
      );
      for (const base of ['refs/heads', 'logs/refs/heads']) {
        let path = common;
        for (const part of `${base}/${name}`.split('/')) {
          path = join(path, part);
          requireState(!(await exists(path))?.isSymbolicLink());
        }
      }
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
        const pending = ['refs'];
        while (pending.length) {
          const parent = pending.pop()!;
          for await (const entry of await opendir(join(common, parent))) {
            deadline.throwIfAborted();
            const path = `${parent}/${entry.name}`;
            if (entry.isDirectory()) pending.push(path);
            else requireState(entry.isFile() && listed.has(path));
          }
        }
        const ref = `refs/heads/${name}`;
        requireState(
          rows.length < 1000 &&
            !(await exists(join(common, ref))) &&
            !(await exists(join(common, `${ref}.lock`))) &&
            !branches.some(
              (branch) =>
                branch.name.startsWith(`${name}/`) ||
                name.startsWith(`${branch.name}/`),
            ),
        );
        await recheck();
        if (before) {
          const intended = {
            ...before,
            refs: digestRefs([...allRefs, `${ref}\0${head}\0`]),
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
            '--ignored',
            '--ignore-submodules=none',
          )),
        );
        await recheck();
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
            ![...settings].some(
              ([key, value]) =>
                value === name &&
                (/^branch\..+\.(remote|pushremote)$/.test(key) ||
                  key === 'remote.pushdefault'),
            ),
        );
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
        const expected = new Map(settings);
        if (input.operation === 'removeRemote') {
          await edit('--remove-section', `remote.${name}`);
          expected.delete(`remote.${name}.url`);
          expected.delete(`remote.${name}.fetch`);
        } else {
          await edit(`remote.${name}.url`, input.url);
          expected.set(`remote.${name}.url`, input.url);
          if (operation === 'addRemote') {
            const fetch = `+refs/heads/*:refs/remotes/${name}/*`;
            await edit(`remote.${name}.fetch`, fetch);
            expected.set(`remote.${name}.fetch`, fetch);
          }
        }
        const candidateBytes = await readFile(candidate);
        requireState(
          candidateBytes.length <= 1024 * 1024 &&
            !candidateBytes.equals(original),
        );
        for (const entry of (await edit('--no-includes', '-z', '--list')).split(
          '\0',
        )) {
          if (!entry) continue;
          const end = entry.indexOf('\n');
          const key = entry.slice(0, end);
          requireState(end > 0 && expected.get(key) === entry.slice(end + 1));
          expected.delete(key);
        }
        requireState(expected.size === 0);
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
    if (error instanceof Error && 'status' in error && error.status === 400)
      throw error;
    throw Object.assign(new Error('Refs unavailable'), { status: 409 });
  }
}
