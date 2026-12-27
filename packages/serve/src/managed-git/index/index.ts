import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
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

const pathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !/^[a-z]:|[\\\p{Cc}\p{Cs}\p{Bidi_Control}]/iu.test(path) &&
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
        name === name.trim() && !name.startsWith('.') && !name.endsWith('.'),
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
  .max(256);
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
  { root, signal, gitExecutable = '/usr/bin/git' }: Context,
  input: Input,
  planning?: z.infer<typeof phase>,
): Promise<Output | Plan> {
  const deadline = Date.now() + 25000;
  const date =
    input.operation === 'commit' ? `@${input.commitTime} +0000` : undefined;
  const isolation: Record<string, string> = {};
  const identity = input.operation === 'commit' ? input.identity : undefined;
  const git = (...args: string[]) => executeGit(args);
  async function executeGit(args: string[], input?: Buffer | string) {
    const timeout = Math.min(5000, deadline - Date.now());
    if (timeout <= 0 || signal.aborted) throw new IndexError(503);
    const result = execute(
      gitExecutable,
      [
        '--git-dir=.git',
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
        'color.ui=false',
        ...args,
      ],
      {
        cwd: root,
        signal,
        timeout,
        maxBuffer: 2 * 1024 * 1024,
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
      stdin?.on('error', () => result.child.kill());
      stdin?.end(input);
    }
    const { stdout, stderr } = await result;
    check(!stderr.length);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      stdout,
    );
  }
  check(
    isAbsolute(gitExecutable) &&
      isAbsolute(root) &&
      (await realpath(root)) === root,
  );
  check(findGitRootWithin(root, root).gitRoot === root);
  const marker = await stat(join(root, '.git'));
  check(marker?.isDirectory() || marker?.isFile());
  const config = records(
    await git('config', '--local', '--no-includes', '--null', '--list'),
  );
  const user: Record<string, string> = {};
  for (const entry of config) {
    const key = entry.split('\n', 1)[0]!;
    check(
      /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|eol)|extensions\.objectformat|remote\..+\.(?:url|fetch)|branch\..+\.(?:remote|merge)|user\.(?:name|email))$/.test(
        key,
      ),
    );
    if (key.startsWith('user.'))
      user[key.slice(5)] = entry.slice(key.length + 1);
  }
  const suggestion = identitySchema.safeParse(user).data;
  const dir = (await git('rev-parse', '--absolute-git-dir')).trimEnd();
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
  const branch = (await git('symbolic-ref', '-q', 'HEAD')).trimEnd();
  check(branch.startsWith('refs/heads/'));
  const head = (await git('rev-parse', '--verify', 'HEAD^{commit}')).trimEnd();
  const index = await git('ls-files', '-svz');
  check(
    records(index).every((line) =>
      /^H 100(?:644|755) [a-f0-9]+ 0\t/.test(line),
    ),
  );
  const rows = new Map<string, FileRow>();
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
    check(
      pathSchema.safeParse(path).success && /^(?:[ MAD][ MD]|\?\?) /.test(line),
    );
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
  const files = [...rows.values()];
  const selected = new Set<string>();
  if (planning && input.operation !== 'preview') {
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
      check(pathSchema.safeParse(path).success && !selected.has(path));
      selected.add(path);
      if (!rows.has(path))
        rows.set(path, { path, version: '', staged: false, unstaged: false });
    }
  }
  check(rows.size <= 256);
  const snapshots = new Map<string, { mode: string; bytes: Buffer }>();
  let budget = 16 * 1024 * 1024;
  for (const row of rows.values()) {
    let current = root;
    const parts = row.path.split('/');
    row.version = hash('missing');
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      const info = await stat(current);
      if (!info) break;
      if (i < parts.length - 1) {
        check(info.isDirectory() && !(await stat(join(current, '.git'))));
        continue;
      }
      check(info.isFile() && (budget -= info.size) >= 0);
      const handle = await openNoFollowWithParentIdentity(current, {
        nonBlocking: true,
      });
      try {
        const opened = await handle.stat();
        check(
          opened.isFile() &&
            isSameFileIdentity(info, opened) &&
            (await realpath(current)) === current,
        );
        const bytes = Buffer.alloc(info.size + 1);
        check((await handle.read(bytes)).bytesRead === info.size);
        row.version = hash(`file:${info.mode}:${hash(bytes)}`);
        if (input.operation === 'stage')
          snapshots.set(row.path, {
            mode: info.mode & 0o100 ? '100755' : '100644',
            bytes: bytes.subarray(0, info.size),
          });
      } finally {
        await handle.close();
      }
    }
  }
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
  function snapshot(oid: string, entries: string): Snapshot {
    check(
      refs.some(
        ([name, value, target]) => name === branch && value === head && !target,
      ),
    );
    return {
      head: oid,
      symbolicRef: hash(branch),
      index: hash(entries),
      files: hash(
        JSON.stringify(
          [...selected].map((path) => [path, rows.get(path)!.version]),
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
  if (planning === 'actual')
    return {
      operation: 'actual',
      data: { v: 1, actual: snapshot(head, index) },
    };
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
        stagedPatch = await git(...diff, '--full-index', head, '--');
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
  const previewId = hash(
    JSON.stringify([branch, head, hash(index), user, files, stagedPatch]),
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
    check(
      new Set(input.files.map((file) => file.path)).size === input.files.length,
    );
    for (const file of input.files) {
      const row = rows.get(file.path);
      check(
        row?.version === file.version &&
          (input.operation === 'stage' ? row.unstaged : row.staged),
      );
    }
  }
  if (planning === 'prepare') {
    const before = snapshot(head, index);
    const objects = (
      await git('rev-parse', '--path-format=absolute', '--git-path', 'objects')
    ).trimEnd();
    check(
      !objects.includes(':') &&
        (await stat(join(dir, 'index')))?.isFile() &&
        !(await git('rev-parse', '--shared-index-path')),
    );
    const temp = await mkdtemp(join(tmpdir(), 'g8-plan-'));
    try {
      const privateIndex = join(temp, 'index');
      const privateObjects = join(temp, 'objects');
      await mkdir(privateObjects);
      await copyFile(join(dir, 'index'), privateIndex);
      isolation['GIT_INDEX_FILE'] = privateIndex;
      isolation['GIT_OBJECT_DIRECTORY'] = privateObjects;
      isolation['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = objects;
      const next = await apply(input);
      const intended = snapshot(next, await git('ls-files', '-svz'));
      check(
        input.operation === 'commit'
          ? next !== head
          : intended.index !== before.index,
      );
      return { operation: 'prepare', data: { v: 1, before, intended } };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const next = await apply(input);
  return { operation: input.operation, data: { v: 1, head: next } };

  // Integration holds the checkout lease; never commit the working tree.
  async function apply(input: Exclude<Input, { operation: 'preview' }>) {
    let indexInfo = '';
    if (input.operation === 'stage') {
      // Feed one index transaction from validated snapshots, never reopen paths.
      for (const { path } of input.files) {
        const snapshot = snapshots.get(path);
        const oid = snapshot
          ? (
              await executeGit(
                ['hash-object', '-w', `--path=${path}`, '--stdin'],
                snapshot.bytes,
              )
            ).trimEnd()
          : '0'.repeat(head.length);
        indexInfo += `${snapshot?.mode ?? '0'} ${oid}\t${path}\0`;
      }
    }
    let next = head;
    if (input.operation === 'commit') {
      const tree = (await git('write-tree')).trimEnd();
      next = (
        await git('commit-tree', tree, '-p', head, '-m', input.message)
      ).trimEnd();
      const { name, email } = input.identity;
      const actual = await git(
        'show',
        '-s',
        '--format=%an%x00%ae%x00%cn%x00%ce',
        next,
      );
      check(actual === [name, email, name, email].join('\0') + '\n');
    }
    check(
      (await git('ls-files', '-svz')) === index &&
        (await git('symbolic-ref', '-q', 'HEAD')) === `${branch}\n` &&
        (await git('rev-parse', 'HEAD')) === `${head}\n`,
    );
    if (input.operation === 'commit') {
      if (!planning) await git('update-ref', 'HEAD', next, head);
    } else if (input.operation === 'stage')
      await executeGit(['update-index', '-z', '--index-info'], indexInfo);
    else
      await git(
        'restore',
        '--staged',
        `--source=${head}`,
        '--',
        ...input.files.map((file) => file.path),
      );
    return next;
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
  try {
    return await worker(ctx, parsed.data, planning);
  } catch (error) {
    if (error instanceof IndexError) throw error;
    throw new IndexError(ctx.signal.aborted ? 503 : 409);
  }
}
