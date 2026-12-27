import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { workspaceFilePath } from '../../managed-workspace-files.js';
import { checkedGitDirectory, copyIndex } from '../../workspace-git-read.js';
import { isUtf8 } from 'node:buffer';

export type Context = {
  root: string;
  signal: AbortSignal;
  baseCommit: string;
  scopeVersion: string;
};
export type Input =
  | { operation: 'changes' }
  | { operation: 'patch'; snapshot: string };
type Row = { path: string; oldPath?: string; status: string };
export type Output =
  | {
      operation: 'changes';
      data: {
        v: 1;
        baseCommit: string;
        head: string;
        snapshot: string;
        files: Row[];
      };
    }
  | { operation: 'patch'; data: { v: 1; patch: string } };

const limit = 16 * 1024 * 1024;
const replyLimit = 2 * 1024 * 1024;

export function withinPathLimit(treePaths: number, currentPaths: number) {
  return treePaths <= 10000 && currentPaths <= 10000;
}

export class PatchTooLarge extends Error {
  readonly status = 409;

  constructor() {
    super('Session changes exceed 2 MiB');
  }
}

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function unavailable(): never {
  throw Object.assign(new Error('Session changes unavailable'), {
    status: 409,
  });
}

function statIfPresent(path: string) {
  return lstat(path).catch((e: NodeJS.ErrnoException) =>
    e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : unavailable(),
  );
}

function names(raw: Buffer) {
  if (!isUtf8(raw) || (raw.length && raw.at(-1) !== 0)) unavailable();
  return raw.length ? raw.toString().slice(0, -1).split('\0') : [];
}

function visible(path: string) {
  return !path
    .split('/')
    .some((part) =>
      /^(?:\.git$|\.qwen-child-workspaces$|\.qwen-managed-)/i.test(part),
    );
}

function visibleEntry(entry: string) {
  return visible(entry.slice(entry.indexOf('\t') + 1));
}

function safe(path: string) {
  if (/[\p{Cf}\p{Zl}\p{Zp}:]|[. ](?:\/|$)/u.test(path)) unavailable();
  return workspaceFilePath(path);
}

async function inspect(
  { root, baseCommit, scopeVersion, signal }: Context,
  temp: string,
  input: Input,
): Promise<Output> {
  let indexFile: string;
  function git(args: string[], cwd = root, stdin = ''): Promise<Buffer> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        [
          ...(cwd === root ? ['--git-dir=.git', '--work-tree=.'] : []),
          '--no-pager',
          '-c',
          'core.splitIndex=false',
          '-c',
          'color.ui=false',
          '--no-replace-objects',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.untrackedCache=false',
          ...args,
        ],
        {
          cwd,
          signal,
          timeout: 10000,
          maxBuffer: cwd === temp && args.includes('-p') ? replyLimit : limit,
          encoding: 'buffer',
          env: {
            ...(cwd === root ? { GIT_INDEX_FILE: indexFile } : {}),
            PATH: process.env['PATH'],
            LC_ALL: 'C',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_ATTR_NOSYSTEM: '1',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_TERMINAL_PROMPT: '0',
            GIT_ALLOW_PROTOCOL: '',
            GIT_NO_LAZY_FETCH: '1',
            GIT_CEILING_DIRECTORIES: dirname(cwd),
          },
        },
        (error, stdout, stderr) => {
          if (
            cwd === temp &&
            error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          )
            reject(new PatchTooLarge());
          else if (
            stderr.length ||
            (error && !(cwd === temp && error.code === 1))
          )
            reject(new Error());
          else resolve(stdout);
        },
      );
      // The child can close stdin before exiting; execFile's result is authoritative.
      child.stdin?.on('error', () => undefined).end(stdin);
    });
  }

  async function capture(materialize: boolean) {
    signal.throwIfAborted();
    const checkedDir = await checkedGitDirectory(root, Date.now() + 10000);
    signal.throwIfAborted();
    indexFile = join(temp, materialize ? 'index' : 'recheck');
    await copyIndex(checkedDir, indexFile);
    signal.throwIfAborted();
    await lstat(indexFile);
    const identity = (
      await git([
        'rev-parse',
        '--show-toplevel',
        '--absolute-git-dir',
        'HEAD',
        '--symbolic-full-name',
        'HEAD',
      ])
    ).toString();
    const [top, dir, head] = identity.split('\n');
    if (
      top !== (await realpath(root)) ||
      dir !== checkedDir ||
      !head ||
      !oid.test(head) ||
      head.length !== baseCommit.length
    )
      unavailable();
    if (!(await lstat(join(dir, 'index'))).isFile()) unavailable();
    for (const name of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'REBASE_HEAD',
      'BISECT_START',
      'rebase-merge',
      'rebase-apply',
      'sequencer',
      'index.lock',
    ]) {
      if (await statIfPresent(join(dir, name))) unavailable();
    }
    if ((await git(['cat-file', '-t', baseCommit])).toString() !== 'commit\n')
      unavailable();
    await git(['merge-base', '--is-ancestor', baseCommit, head]);
    const index = names(await git(['ls-files', '-v', '--stage', '-z']));
    const others = names(
      await git(['ls-files', '--others', '--exclude-standard', '-z']),
    ).filter(visible);
    const paths = new Set(others.map(safe));
    for (const entry of index) {
      if (entry.startsWith('M ')) unavailable();
      if (!visibleEntry(entry)) continue;
      const match = /^H 100(?:644|755) [a-f0-9]+ 0\t([\s\S]+)$/.exec(entry);
      if (!match) unavailable();
      paths.add(safe(match[1]));
    }
    const tree = names(await git(['ls-tree', '-rz', baseCommit])).filter(
      visibleEntry,
    );
    if (!withinPathLimit(tree.length, paths.size)) unavailable();
    const digest = createHash('sha256').update(
      JSON.stringify([scopeVersion, baseCommit, identity, index, others]),
    );
    const binary = new Set<string>();
    let remaining = limit;
    async function save(
      side: string,
      path: string,
      mode: string,
      bytes: Buffer,
    ) {
      if (!isUtf8(bytes) || bytes.includes(0)) binary.add(path);
      if (materialize) {
        const file = join(temp, side, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, bytes, {
          flag: 'wx',
          mode: mode === '100755' ? 0o755 : 0o644,
        });
      }
    }
    if (materialize) {
      const entries = tree.map((line) => {
        const match = /^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(
          line,
        );
        if (!match) unavailable();
        return { mode: match[1], id: match[2], path: safe(match[3]) };
      });
      const blobs = await git(
        ['cat-file', '--batch'],
        root,
        entries.map((e) => e.id + '\n').join(''),
      );
      let pos = 0;
      for (const { mode, id, path } of entries) {
        const end = blobs.indexOf(10, pos);
        const [actual, type, size] = blobs
          .toString('ascii', pos, end)
          .split(' ');
        if (actual !== id || type !== 'blob' || end < 0) unavailable();
        pos = end + 1 + Number(size);
        if (blobs[pos] !== 10) unavailable();
        await save('a', path, mode, blobs.subarray(end + 1, pos++));
      }
      if (pos !== blobs.length) unavailable();
    }
    let skippedDirEntries = 0;
    async function checkSkippedDirectory(path: string) {
      signal.throwIfAborted();
      for (const name of await readdir(path)) {
        skippedDirEntries += 1;
        if (name.toLowerCase() === '.git' || skippedDirEntries > 10000)
          unavailable();
        const entry = join(path, name);
        const info = await lstat(entry);
        if (info.isDirectory()) await checkSkippedDirectory(entry);
        else if (!info.isFile()) unavailable();
      }
    }
    currentPaths: for (const path of paths) {
      signal.throwIfAborted();
      const file = join(root, path);
      let parent = root;
      for (const part of path.split('/').slice(0, -1)) {
        parent = join(parent, part);
        const directory = await statIfPresent(parent);
        if (!directory || directory.isFile()) continue currentPaths;
        if (
          !directory.isDirectory() ||
          (await statIfPresent(join(parent, '.git')))
        )
          unavailable();
      }
      const stat = await statIfPresent(file);
      if (!stat) continue;
      if (stat.isDirectory()) {
        await checkSkippedDirectory(file);
        continue;
      }
      remaining -= stat.size;
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        remaining < 0 ||
        (await realpath(file)) !== join(top, path)
      )
        unavailable();
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const current = await handle.stat();
        if (
          current.ino !== stat.ino ||
          current.dev !== stat.dev ||
          current.size !== stat.size
        )
          unavailable();
        const bytes = Buffer.alloc(stat.size + 1);
        if ((await handle.read(bytes)).bytesRead !== stat.size) unavailable();
        const mode = stat.mode & 0o100 ? '100755' : '100644';
        const content = bytes.subarray(0, stat.size);
        digest.update(JSON.stringify([path, mode, stat.size])).update(content);
        await save('b', path, mode, content);
      } finally {
        await handle.close();
      }
    }
    return { snapshot: digest.digest('hex'), head, binary };
  }
  await mkdir(join(temp, 'a'));
  await mkdir(join(temp, 'b'));
  const { head, snapshot, binary } = await capture(true);
  if (input.operation === 'patch' && snapshot !== input.snapshot) unavailable();
  const diff = [
    'diff',
    '--no-index',
    '--no-prefix',
    '--no-ext-diff',
    '--no-textconv',
  ];
  const records = names(
    await git([...diff, '-M', '--name-status', '-z', 'a', 'b'], temp),
  );
  const files: Row[] = [];
  for (let i = 0; i < records.length; ) {
    const status = records[i++][0];
    const oldPath = status === 'R' ? safe(records[i++].slice(2)) : undefined;
    const path = safe(records[i++].slice(2));
    if (!['A', 'M', 'D', 'R'].includes(status)) unavailable();
    const blocked = binary.has(path) || (oldPath && binary.has(oldPath));
    files.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status: blocked ? 'binary' : status,
    });
  }
  let output: Output = {
    operation: 'changes',
    data: { v: 1, baseCommit, head, snapshot, files },
  };
  if (input.operation === 'patch') {
    if (!files.length || files.some((f) => f.status === 'binary'))
      unavailable();
    // --no-index rename headers retain the temporary directory prefix even with --no-prefix.
    const patch = await git([...diff, '--no-renames', '-p', 'a', 'b'], temp);
    if (!patch.length || !isUtf8(patch)) unavailable();
    await git(
      ['apply', '--no-index', '--check', '--whitespace=nowarn', '-'],
      join(temp, 'a'),
      patch.toString(),
    );
    output = { operation: 'patch', data: { v: 1, patch: patch.toString() } };
  }
  if ((await capture(false)).snapshot !== snapshot) unavailable();
  return output;
}

export async function run(ctx: Context, input: Input): Promise<Output> {
  if (
    !input ||
    (input.operation === 'changes'
      ? Object.keys(input).length !== 1
      : input.operation !== 'patch' ||
        Object.keys(input).length !== 2 ||
        typeof input.snapshot !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.snapshot))
  )
    throw Object.assign(new Error('Invalid request'), { status: 400 });
  let output: Output;
  try {
    if (
      typeof ctx.baseCommit !== 'string' ||
      !oid.test(ctx.baseCommit) ||
      typeof ctx.scopeVersion !== 'string' ||
      !/^[a-f0-9]{64}$/.test(ctx.scopeVersion) ||
      !isAbsolute(ctx.root)
    )
      unavailable();
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30000)]);
    const root = await realpath(ctx.root);
    const temp = await mkdtemp(join(tmpdir(), 'session-diff-'));
    try {
      output = await inspect({ ...ctx, signal, root }, temp, input);
    } finally {
      await rm(temp, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      }).catch(() => {});
    }
  } catch (error) {
    if (error instanceof PatchTooLarge) throw error;
    return unavailable();
  }
  if (Buffer.byteLength(JSON.stringify(output)) > replyLimit)
    throw new PatchTooLarge();
  return output;
}
