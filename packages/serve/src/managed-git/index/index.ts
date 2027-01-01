/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  isSameFileIdentity,
  openNoFollowWithParentIdentity,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { findGitRootWithin } from '../../managed-workspace-github-repo.js';
import { fitsMetadata } from '../metadata.js';

const pathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !/^[a-z]:|[\\\p{Cc}\p{Cs}\p{Bidi_Control}]/iu.test(path) &&
      !path.includes('�') &&
      path
        .split('/')
        .every(
          (part) =>
            part &&
            part !== '.' &&
            part !== '..' &&
            !/^(?:\.git$|\.qwen-child-workspaces$|\.qwen-managed-)/i.test(part),
        ),
  );
const identitySchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^<>\p{Cc}\p{Cs}\p{Bidi_Control}]+$/u)
    .refine(
      (name) =>
        name === name.trim() &&
        !name.startsWith('.') &&
        !name.endsWith('.') &&
        !/["'.,:;<>\\]/.test(name[0] + name.at(-1)),
    ),
  email: z
    .string()
    .max(254)
    .regex(/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const guard = {
  expectedHead: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  previewId: digest,
};
const filesSchema = z
  .array(z.strictObject({ path: pathSchema, version: digest }))
  .min(1)
  .max(256)
  .refine(
    (files) => new Set(files.map((file) => file.path)).size === files.length,
  );
const edits = [
  z.strictObject({
    operation: z.literal('stage'),
    ...guard,
    files: filesSchema,
  }),
  z.strictObject({
    operation: z.literal('unstage'),
    ...guard,
    files: filesSchema,
  }),
] as const;
const commitTime = z.number().int().nonnegative().max(253402300799);
const commit = z.strictObject({
  operation: z.literal('commit'),
  ...guard,
  identity: identitySchema,
  message: z
    .string()
    .max(8192)
    .regex(/^[^\0\p{Cs}]+$/u)
    .refine((value) => !!value.trim()),
});
const phase = z.enum(['prepare', 'actual']);
const planSchema = z.union([
  z.strictObject({ phase, input: z.discriminatedUnion('operation', edits) }),
  z.strictObject({ phase, input: commit, commitTime }),
]);
const schema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('preview') }),
  ...edits,
  commit.extend({ commitTime }),
]);
export type Input = z.infer<typeof schema>;
export type Context = {
  root: string;
  signal: AbortSignal;
  gitExecutable?: string;
  metadataEntries?: ReadonlySet<string>;
};
type FileRow = {
  path: string;
  version: string;
  staged: boolean;
  unstaged: boolean;
};
type Preview = {
  v: 1;
  head: string;
  previewId: string;
  files: FileRow[];
  stagedPatch: string;
  identity?: z.infer<typeof identitySchema>;
};
export type Output =
  | { operation: 'preview'; data: Preview }
  | {
      [K in 'stage' | 'unstage' | 'commit']: {
        operation: K;
        data: { v: 1; head: string };
      };
    }['stage' | 'unstage' | 'commit'];

class IndexError extends Error {
  constructor(readonly status: 400 | 409 | 503 = 409) {
    super(
      status === 400
        ? 'invalid_request'
        : status === 409
          ? 'workspace_git_conflict'
          : 'workspace_git_unavailable',
    );
  }
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new IndexError();
}
const execute = promisify(execFile);
const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const records = (text: string) => (text ? text.slice(0, -1).split('\0') : []);
async function stat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

type Snapshot = {
  head: string;
  symbolicRef: string;
  index: string;
  files: string;
  refs: string;
  config: string;
};
type Plan =
  | {
      operation: 'prepare';
      data: { v: 1; before: Snapshot; intended: Snapshot };
    }
  | { operation: 'actual'; data: { v: 1; actual: Snapshot } };
async function worker(
  { root, signal, gitExecutable = '/usr/bin/git', metadataEntries }: Context,
  input: Input,
  privateDir: string,
  planning?: z.infer<typeof phase>,
): Promise<Output | Plan> {
  const deadline = Date.now() + 22000;
  const date =
    input.operation === 'commit' ? `@${input.commitTime} +0000` : undefined;
  const isolation: Record<string, string> = {};
  const identity = input.operation === 'commit' ? input.identity : undefined;
  const git = (...args: string[]) => executeGit(args);
  async function runGitBuffer(
    args: string[],
    input?: Buffer | string,
    extraEnv?: Record<string, string>,
  ): Promise<Buffer> {
    const timeout = Math.min(5000, deadline - Date.now());
    if (timeout <= 0 || signal.aborted) throw new IndexError(503);
    // Only ref and repository metadata plumbing needs the live Git directory.
    const live = [
      'rev-parse',
      'symbolic-ref',
      'for-each-ref',
      'update-ref',
    ].includes(args[0]);
    const result = execute(
      gitExecutable,
      [
        live ? '--git-dir=.git' : `--git-dir=${privateDir}`,
        '--work-tree=.',
        '--no-pager',
        '--literal-pathspecs',
        ...NO_EXEC_CONFIG,
        '-c',
        `core.hooksPath=${devNull}`,
        '-c',
        'core.untrackedCache=false',
        '-c',
        'core.quotePath=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.safecrlf=false',
        '-c',
        'color.ui=false',
        ...args,
      ],
      {
        cwd: root,
        signal,
        timeout,
        maxBuffer:
          args[0] === 'ls-files' ||
          args[0] === 'ls-tree' ||
          args[0] === 'for-each-ref' ||
          (args[0] === 'diff' && args.includes('--ita-invisible-in-index'))
            ? 64 * 1024 * 1024
            : 2 * 1024 * 1024,
        encoding: 'buffer',
        env: {
          PATH: '/usr/bin:/bin',
          LC_ALL: 'C',
          HOME: devNull,
          XDG_CONFIG_HOME: devNull,
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_TERMINAL_PROMPT: '0',
          ...isolation,
          ...extraEnv,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
          GIT_AUTHOR_NAME: identity?.name,
          GIT_COMMITTER_NAME: identity?.name,
          GIT_AUTHOR_EMAIL: identity?.email,
          GIT_COMMITTER_EMAIL: identity?.email,
        },
      },
    );
    if (input !== undefined) {
      const stdin = result.child.stdin;
      stdin?.on('error', () => {});
      stdin?.end(input);
    }
    const { stdout } = await result;
    if (signal.aborted || Date.now() > deadline) throw new IndexError(503);
    return Buffer.from(stdout);
  }
  async function executeGit(
    args: string[],
    input?: Buffer | string,
    extraEnv?: Record<string, string>,
    strictText = false,
  ) {
    return new TextDecoder('utf-8', {
      fatal: strictText,
      ignoreBOM: true,
    }).decode(await runGitBuffer(args, input, extraEnv));
  }
  if (process.platform === 'win32') throw new IndexError(503);
  check(
    isAbsolute(gitExecutable) &&
      isAbsolute(root) &&
      (await realpath(root)) === root,
  );
  check(findGitRootWithin(root, root).gitRoot === root);
  const dir = join(root, '.git');
  check(
    (await stat(dir))?.isDirectory() && !(await stat(join(dir, 'commondir'))),
  );
  // Validate the exact bytes that content commands will read, even if the
  // checkout's config is replaced while Git is starting up.
  const configBytes = await readMetadata('config');
  const configPath = join(privateDir, 'config');
  await writeFile(configPath, configBytes, { mode: 0o600, flag: 'wx' });
  const config = records(
    await git(
      'config',
      '--file',
      configPath,
      '--no-includes',
      '--null',
      '--list',
    ),
  );
  const user: Record<string, string> = {};
  let filemode = true;
  for (const entry of config) {
    const key = entry.split('\n', 1)[0]!;
    check(
      /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|eol|hookspath|untrackedcache|quotepath)|extensions\.objectformat|gc\.auto|index\.version|feature\.manyfiles|commit\.gpgsign|color\.ui|remote\..+\.(?:url|fetch)|branch\..+\.(?:remote|merge)|user\.(?:name|email))$/i.test(
        key,
      ),
    );
    if (key.startsWith('user.') && entry.length > key.length)
      user[key.slice(5)] = entry.slice(key.length + 1);
    if (key === 'core.filemode') {
      const value =
        entry.length > key.length ? entry.slice(key.length + 1) : 'true';
      filemode = !['false', 'no', 'off', '0', ''].includes(value.toLowerCase());
    }
  }
  const suggestion = identitySchema.safeParse(user).data;
  for (const name of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'REBASE_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_LOG',
    'index.lock',
  ])
    check(!(await stat(join(dir, name))));
  async function readMetadata(name: 'config' | 'index') {
    const source = join(dir, name);
    const before = await stat(source);
    check(before !== undefined && before.isFile());
    const handle = await open(
      source,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      check(
        info.isFile() &&
          isSameFileIdentity(before, info) &&
          (name === 'config' || info.size > 0) &&
          info.size <= 64 * 1024 * 1024,
      );
      const bytes = await handle.readFile();
      check(bytes.length === info.size);
      return bytes;
    } finally {
      await handle.close();
    }
  }
  async function copyIndex(target: string) {
    await writeFile(target, await readMetadata('index'), {
      mode: 0o600,
      flag: 'wx',
    });
  }
  async function checkConfig() {
    check(configBytes.equals(await readMetadata('config')));
  }
  check(
    (await stat(join(dir, 'index')))?.isFile() &&
      !(await git('rev-parse', '--shared-index-path')).trimEnd(),
  );
  const branch = (await git('symbolic-ref', '-q', 'HEAD')).trimEnd();
  check(branch.startsWith('refs/heads/'));
  const head = (await git('rev-parse', '--verify', 'HEAD^{commit}')).trimEnd();
  await mkdir(join(privateDir, 'refs'));
  await writeFile(join(privateDir, 'HEAD'), head + '\n');
  await symlink(join(dir, 'info'), join(privateDir, 'info'));
  isolation['GIT_INDEX_FILE'] = join(dir, 'index');
  isolation['GIT_OBJECT_DIRECTORY'] = join(dir, 'objects');
  const emptyTree = (
    await executeGit(['hash-object', '-t', 'tree', '--stdin'], '')
  ).trimEnd();
  async function readIndex(extraEnv?: Record<string, string>) {
    const entries = await runGitBuffer(
      ['ls-files', '-svz'],
      undefined,
      extraEnv,
    );
    // ls-files gives an intent-to-add entry the same OID and tag as a staged
    // empty blob. Only the latter appears in a cached diff against the empty tree.
    const paths = await runGitBuffer(
      [
        'diff',
        '--cached',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--ita-invisible-in-index',
        '--name-only',
        '-z',
        emptyTree,
        '--',
      ],
      undefined,
      extraEnv,
    );
    return { entries, digest: hash(hash(entries) + hash(paths)) };
  }
  const initial = await readIndex();
  async function checkLiveState() {
    check(
      (await readIndex()).digest === initial.digest &&
        (await git('symbolic-ref', '-q', 'HEAD')) === `${branch}\n` &&
        (await git('rev-parse', 'HEAD')) === `${head}\n`,
    );
    await checkConfig();
  }
  const index = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    initial.entries,
  );
  check(
    records(index).every((line) =>
      /^[HhSs] 100(?:644|755) [a-f0-9]+ 0\t/.test(line),
    ),
  );
  const indexModes = new Map(
    records(index).map((line) => {
      const tab = line.indexOf('\t');
      return [
        line.slice(tab + 1),
        line.slice(2, line.indexOf(' ', 2)),
      ] as const;
    }),
  );
  const rows = new Map<string, FileRow>();
  const untrackedPaths = new Set<string>();
  // Disable rename folding so both endpoints have independently guarded versions.
  const status = records(
    await git(
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=no',
      '--ignore-submodules=none',
    ),
  );
  const untracked = records(
    await git(
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
      '--exclude=.qwen-managed-*',
      '--exclude=.qwen-child-workspaces',
    ),
  );
  for (const line of [...status, ...untracked.map((path) => `?? ${path}`)]) {
    const path = line.slice(3);
    check(/^(?:[ MADT]{2}|\?\?) /.test(line));
    if (!pathSchema.safeParse(path).success) {
      check(
        !path
          .split('/')
          .some((seg) =>
            /^(?:\.git$|\.qwen-child-workspaces$|\.qwen-managed-)/i.test(seg),
          ),
      );
      continue;
    }
    if (line.startsWith('?? ')) untrackedPaths.add(path);
    else untrackedPaths.delete(path);
    const row = rows.get(path) ?? {
      path,
      version: '',
      staged: false,
      unstaged: false,
    };
    row.staged ||= line[0] !== ' ' && line[0] !== '?';
    row.unstaged ||= line[1] !== ' ';
    rows.set(path, row);
  }
  const selected = new Set<string>();
  if (
    input.operation !== 'preview' &&
    (planning || input.operation !== 'commit')
  ) {
    const paths =
      input.operation === 'commit'
        ? records(
            await git(
              'diff',
              '--cached',
              '--no-renames',
              '--name-only',
              '-z',
              input.expectedHead,
              '--',
            ),
          )
        : input.files.map((file) => file.path);
    for (const path of paths) {
      if (input.operation === 'commit' && !pathSchema.safeParse(path).success)
        continue;
      check(pathSchema.safeParse(path).success && !selected.has(path));
      selected.add(path);
      if (!rows.has(path))
        rows.set(path, { path, version: '', staged: false, unstaged: false });
    }
  }
  check(rows.size <= 256);
  const snapshots = new Map<string, { mode: string; bytes: Buffer }>();
  const skippedRows = new Set<string>();
  let budget = 16 * 1024 * 1024;
  for (const row of rows.values()) {
    if (signal.aborted || Date.now() > deadline) throw new IndexError(503);
    let current = root;
    const parts = row.path.split('/');
    row.version = hash('missing');
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      const info = await stat(current);
      if (!info) break;
      if (i < parts.length - 1) {
        if (info.isFile() && !untrackedPaths.has(row.path)) break;
        if (!info.isDirectory() || (await stat(join(current, '.git')))) {
          check(untrackedPaths.has(row.path));
          skippedRows.add(row.path);
          break;
        }
        continue;
      }
      if (!info.isFile()) {
        if (untrackedPaths.has(row.path)) {
          // A staged deletion can share its path with an untracked symlink.
          if (row.staged) row.unstaged = false;
          else skippedRows.add(row.path);
        }
        break;
      }
      check((budget -= info.size) >= 0);
      const handle = await openNoFollowWithParentIdentity(current, {
        nonBlocking: true,
      });
      try {
        const opened = await handle.stat();
        check(
          opened.isFile() &&
            isSameFileIdentity(info, opened) &&
            (await realpath(current)).normalize('NFC') ===
              current.normalize('NFC'),
        );
        const bytes = Buffer.alloc(info.size + 1);
        check((await handle.read(bytes)).bytesRead === info.size);
        const gitMode = info.mode & 0o100 ? '100755' : '100644';
        row.version = hash(`file:${gitMode}:${hash(bytes)}`);
        if (input.operation === 'stage')
          snapshots.set(row.path, {
            mode: filemode ? gitMode : (indexModes.get(row.path) ?? '100644'),
            bytes: bytes.subarray(0, info.size),
          });
      } finally {
        await handle.close();
      }
    }
  }
  const files = [...rows.values()].filter((row) => !skippedRows.has(row.path));
  const refs = planning
    ? (
        await git(
          'for-each-ref',
          '--format=%(refname)%00%(objectname)%00%(symref)',
        )
      )
        .trimEnd()
        .split('\n')
        .map((line) => line.split('\0'))
    : [];
  function snapshot(oid: string, index: string): Snapshot {
    check(
      refs.some(
        ([name, value, target]) => name === branch && value === head && !target,
      ),
    );
    return {
      head: oid,
      symbolicRef: hash(branch),
      index,
      files: hash(
        JSON.stringify(
          [...selected].sort().map((path) => [path, rows.get(path)!.version]),
        ),
      ),
      refs: hash(
        JSON.stringify(
          refs.map(([name, value, target]) => [
            name,
            target || (name === branch ? oid : value),
          ]),
        ),
      ),
      config: hash(JSON.stringify(config)),
    };
  }
  if (planning === 'actual') {
    await checkConfig();
    return {
      operation: 'actual',
      data: { v: 1, actual: snapshot(head, initial.digest) },
    };
  }
  const diff = [
    'diff',
    '--cached',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
  ];
  let stagedPatch = '';
  if (files.some((row) => row.staged)) {
    const stats = records(await git(...diff, '--numstat', '-z', head, '--'));
    if (
      stats.length === files.filter((row) => row.staged).length &&
      stats.every((line) => !line.startsWith('-\t'))
    ) {
      try {
        stagedPatch = await executeGit(
          [...diff, '--full-index', head, '--'],
          undefined,
          undefined,
          true,
        );
        if (stagedPatch.includes('\0')) stagedPatch = '';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
          code !== 'ERR_ENCODING_INVALID_ENCODED_DATA'
        )
          throw error;
      }
    }
  }
  await checkConfig();
  const previewId = hash(
    JSON.stringify([
      branch,
      head,
      initial.digest,
      config,
      user,
      files.filter((row) => row.staged),
      stagedPatch,
    ]),
  );
  if (input.operation === 'preview')
    return {
      operation: 'preview',
      data: {
        v: 1,
        head,
        previewId,
        files,
        stagedPatch,
        ...(suggestion && { identity: suggestion }),
      },
    };
  check(input.expectedHead === head && input.previewId === previewId);
  if (input.operation === 'commit') check(stagedPatch);
  else {
    for (const file of input.files) {
      const row = rows.get(file.path);
      check(
        !skippedRows.has(file.path) &&
          row?.version === file.version &&
          (input.operation === 'stage' ? row.unstaged : row.staged),
      );
    }
  }
  if (metadataEntries && input.operation === 'commit') {
    // Only ancestors of staged paths can introduce new trees, plus the root.
    const trees = new Set(['']);
    for (const { staged, path } of files) {
      if (!staged) continue;
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
        trees.add(path.slice(0, i));
    }
    if (!fitsMetadata(metadataEntries, trees.size + 1, branch))
      throw new IndexError(503);
  }
  if (metadataEntries && input.operation === 'stage') {
    const blobs = input.files.filter(({ path }) => snapshots.has(path));
    if (!fitsMetadata(metadataEntries, blobs.length)) throw new IndexError(503);
  }
  if (planning === 'prepare') {
    const before = snapshot(head, initial.digest);
    const objects = (
      await git('rev-parse', '--path-format=absolute', '--git-path', 'objects')
    ).trimEnd();
    check(!objects.includes(':'));
    const temp = await mkdtemp(join(tmpdir(), 'g8-plan-'));
    try {
      const privateIndex = join(temp, 'index');
      const privateObjects = join(temp, 'objects');
      await mkdir(privateObjects);
      await copyIndex(privateIndex);
      isolation['GIT_INDEX_FILE'] = privateIndex;
      isolation['GIT_OBJECT_DIRECTORY'] = privateObjects;
      isolation['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = objects;
      const next = await apply(input);
      const intended = snapshot(next, (await readIndex()).digest);
      await checkConfig();
      check(
        input.operation === 'commit'
          ? next !== head
          : intended.index !== before.index,
      );
      return { operation: 'prepare', data: { v: 1, before, intended } };
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }
  const next = await apply(input);
  return { operation: input.operation, data: { v: 1, head: next } };

  // Integration holds the checkout lease; never commit the working tree.
  async function apply(input: Exclude<Input, { operation: 'preview' }>) {
    if (input.operation === 'commit') {
      // Build the commit tree from a verified private index snapshot, never the live index.
      const temp = await mkdtemp(join(tmpdir(), 'g8-commit-'));
      try {
        const privateIndex = join(temp, 'index');
        await copyIndex(privateIndex);
        const privateEnv = { ...isolation, GIT_INDEX_FILE: privateIndex };
        check((await readIndex(privateEnv)).digest === initial.digest);
        const tree = (
          await executeGit(
            ['write-tree', '--ignore-cache-tree'],
            undefined,
            privateEnv,
          )
        ).trimEnd();
        const commit = (
          await executeGit(
            ['commit-tree', tree, '-p', head, '-m', input.message],
            undefined,
            privateEnv,
          )
        ).trimEnd();
        const { name, email } = input.identity;
        const actual = await executeGit(
          ['show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce', commit],
          undefined,
          privateEnv,
        );
        check(
          actual === [name, email, name, email].join('\0') + '\n' &&
            (await readIndex(privateEnv)).digest === initial.digest,
        );
        if (planning) return commit;
        await checkLiveState();
        await git('update-ref', '--no-deref', branch, commit, head);
        return commit;
      } finally {
        await rm(temp, { recursive: true, force: true }).catch(() => {});
      }
    }
    const restored = new Map<string, { mode: string; oid: string }>();
    if (input.operation === 'unstage') {
      // A literal Git pathspec can still match a whole directory.
      const tree = await git('ls-tree', '-rz', head, '--', ...selected);
      for (const entry of records(tree)) {
        const tab = entry.indexOf('\t');
        const path = entry.slice(tab + 1);
        if (!selected.has(path)) continue;
        const [mode, type, oid] = entry.slice(0, tab).split(' ');
        check(type === 'blob' && (mode === '100644' || mode === '100755'));
        restored.set(path, { mode, oid });
      }
    }
    const writes = input.operation === 'stage' ? snapshots : restored;
    // update-index can implicitly evict a file or its descendants on replacement.
    for (const path of selected) {
      if (!writes.has(path) || indexModes.has(path)) continue;
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
        const parent = path.slice(0, i);
        check(!indexModes.has(parent) || selected.has(parent));
      }
      const prefix = path + '/';
      for (const existing of indexModes.keys()) {
        if (existing.startsWith(prefix)) check(selected.has(existing));
      }
    }
    let removals = '';
    let additions = '';
    for (const path of selected) {
      const entry = writes.get(path);
      if (!entry) {
        removals += `0 ${'0'.repeat(head.length)}\t${path}\0`;
        continue;
      }
      // Feed one index transaction from validated raw snapshots, never reopen paths.
      const oid =
        'oid' in entry
          ? entry.oid
          : (
              await executeGit(
                // Even a private object store can freshen a live alternate's mtime with -w.
                [
                  'hash-object',
                  ...(planning ? [] : ['-w']),
                  '--no-filters',
                  '--stdin',
                ],
                entry.bytes,
              )
            ).trimEnd();
      additions += `${entry.mode} ${oid}\t${path}\0`;
    }
    await checkLiveState();
    await executeGit(
      ['update-index', '-z', '--index-info'],
      removals + additions,
    );
    return head;
  }
}

export async function run(ctx: Context, input: Input): Promise<Output> {
  const result = await dispatch(ctx, input);
  check(result.operation !== 'prepare' && result.operation !== 'actual');
  return result;
}

export async function plan(ctx: Context, raw: unknown): Promise<Plan> {
  const parsed = planSchema.safeParse(raw);
  if (!parsed.success) throw new IndexError(400);
  const { input, phase } = parsed.data;
  const result = await dispatch(
    ctx,
    'commitTime' in parsed.data
      ? { ...input, commitTime: parsed.data.commitTime }
      : input,
    phase,
  );
  check(result.operation === phase);
  return result;
}

async function dispatch(
  ctx: Context,
  input: unknown,
  planning?: z.infer<typeof phase>,
) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new IndexError(400);
  let privateDir: string | undefined;
  try {
    privateDir = await mkdtemp(join(tmpdir(), 'g8-git-'));
    return await worker(ctx, parsed.data, privateDir, planning);
  } catch (error) {
    if (error instanceof IndexError) throw error;
    const err = error as NodeJS.ErrnoException & {
      killed?: boolean;
      signal?: string | null;
      syscall?: string;
      stderr?: Buffer | string;
    };
    const stderr = Buffer.isBuffer(err.stderr)
      ? err.stderr.toString('utf8')
      : String(err.stderr ?? '');
    if (
      ctx.signal.aborted ||
      err.killed ||
      err.signal ||
      err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
      err.syscall?.startsWith('spawn') ||
      (typeof err.code === 'string' &&
        [
          'ENOENT',
          'EACCES',
          'EPERM',
          'EIO',
          'EMFILE',
          'ENFILE',
          'ENOSPC',
          'EROFS',
        ].includes(err.code)) ||
      /No space left on device|Permission denied|Read-only file system|Disk quota exceeded|Input\/output error|Too many open files/.test(
        stderr,
      )
    )
      throw new IndexError(503);
    throw new IndexError(typeof err.code === 'number' ? 409 : 503);
  } finally {
    if (privateDir)
      await rm(privateDir, { recursive: true, force: true }).catch(() => {});
  }
}
