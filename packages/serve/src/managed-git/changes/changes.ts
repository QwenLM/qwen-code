/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { constants, type Stats } from 'node:fs';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { workspaceFilePath } from '../../managed-workspace-files.js';
import {
  checkedGitDirectory,
  copyIndex,
  execGit,
} from '../../workspace-git-read.js';

export type Context = {
  root: string;
  signal: AbortSignal;
  baseCommit: string;
  scopeVersion: string;
  deadline?: number;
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
const log = createDebugLogger('MANAGED_GIT_SESSION_CHANGES');

export function withinPathLimit(treePaths: number, currentPaths: number) {
  return treePaths <= 10000 && currentPaths <= 10000;
}

export class PatchTooLarge extends Error {
  readonly status = 409;

  constructor() {
    super('Session changes exceed 2 MiB');
  }
}

export class StaleSnapshot extends Error {
  readonly status = 409;

  constructor() {
    super('Session snapshot is stale');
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

function fileId(info: Stats) {
  return `${info.dev}:${info.ino}`;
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

function parseIndexDebug(raw: Buffer) {
  if (!isUtf8(raw)) unavailable();
  const entries: string[] = [];
  const flags: string[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const nul = raw.indexOf(0, pos);
    if (nul < 0 || nul === pos) unavailable();
    const entry = raw.toString('utf8', pos, nul);
    pos = nul + 1;
    for (const pattern of [
      /^ {2}ctime: /,
      /^ {2}mtime: /,
      /^ {2}dev: /,
      /^ {2}uid: /,
    ]) {
      const end = raw.indexOf(10, pos);
      if (end < 0 || !pattern.test(raw.toString('utf8', pos, end)))
        unavailable();
      pos = end + 1;
    }
    const end = raw.indexOf(10, pos);
    if (end < 0) unavailable();
    const match = /^ {2}size: \d+\tflags: ([0-9a-f]+)$/.exec(
      raw.toString('utf8', pos, end),
    );
    if (!match) unavailable();
    entries.push(entry);
    flags.push(match[1]);
    pos = end + 1;
  }
  return { entries, flags };
}

function envQuote(path: string) {
  return /[:"\\]/.test(path)
    ? `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : path;
}

async function inspect(
  { root, baseCommit, scopeVersion, signal, deadline }: Context,
  temp: string,
  input: Input,
): Promise<Output> {
  const objectDir = join(temp, 'objects');
  await mkdir(objectDir, { recursive: true });
  let objectsAlt = '';
  async function git(
    args: string[],
    opts: {
      cwd?: string;
      gitDir?: string;
      stdin?: string;
      index?: string;
      allowOne?: boolean;
      alt?: boolean;
    } = {},
  ): Promise<Buffer> {
    const {
      cwd = root,
      gitDir = '.git',
      stdin = '',
      index,
      allowOne = false,
      alt = true,
    } = opts;
    const isPatchDiff = args.includes('-p');
    try {
      return await execGit(
        [
          `--git-dir=${gitDir}`,
          '--work-tree=.',
          '--no-pager',
          '-c',
          'core.splitIndex=false',
          '-c',
          'color.ui=false',
          '--no-replace-objects',
          '-c',
          'diff.noprefix=false',
          '-c',
          'core.fsmonitor=false',
          '-c',
          `core.hooksPath=${devNull}`,
          '-c',
          `core.attributesFile=${devNull}`,
          '-c',
          'core.untrackedCache=false',
          ...args,
        ],
        {
          cwd,
          signal,
          stdin,
          allowOne,
          maxBytes: isPatchDiff ? replyLimit : limit,
          timeout: Math.min(10000, (deadline ?? Infinity) - Date.now()),
          env: {
            ...(index ? { GIT_INDEX_FILE: index } : {}),
            ...(objectsAlt
              ? {
                  GIT_OBJECT_DIRECTORY: objectDir,
                  ...(alt
                    ? {
                        GIT_ALTERNATE_OBJECT_DIRECTORIES: envQuote(objectsAlt),
                      }
                    : {}),
                }
              : {}),
            PATH: process.env['PATH'],
            HOME: devNull,
            XDG_CONFIG_HOME: devNull,
            SYSTEMROOT: process.env['SYSTEMROOT'],
            LC_ALL: 'C',
            GIT_CONFIG_GLOBAL: devNull,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_ATTR_NOSYSTEM: '1',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_TERMINAL_PROMPT: '0',
            GIT_ALLOW_PROTOCOL: '',
            GIT_NO_LAZY_FETCH: '1',
            GIT_CEILING_DIRECTORIES: dirname(cwd),
          },
        },
      );
    } catch (error) {
      if (
        isPatchDiff &&
        error instanceof Error &&
        error.cause === 'output_limit'
      )
        throw new PatchTooLarge();
      if (
        error instanceof Error &&
        typeof error.cause === 'string' &&
        'code' in error &&
        error.code === 'workspace_git_unavailable'
      )
        error.message = `git ${args[0]} failed (${error.cause})`;
      throw error;
    }
  }

  const commonRaw = (await git(['rev-parse', '--git-common-dir']))
    .toString()
    .trimEnd();
  const commonDir = await realpath(resolve(root, commonRaw));
  objectsAlt = await realpath(join(commonDir, 'objects'));
  if (!(await lstat(objectsAlt)).isDirectory()) unavailable();

  async function stripReserved(index: string) {
    const entries = names(await git(['ls-files', '-z'], { index }));
    const reserved = entries.filter((entry) => !visible(entry));
    if (reserved.length)
      await git(['update-index', '--force-remove', '-z', '--stdin'], {
        index,
        stdin: reserved.join('\0') + '\0',
      });
  }

  const baseIndex = join(temp, 'base-index');
  await git(['read-tree', baseCommit], { index: baseIndex });
  await stripReserved(baseIndex);
  const baseTree = (await git(['write-tree'], { index: baseIndex }))
    .toString('utf8')
    .trim();
  if (!oid.test(baseTree)) unavailable();

  async function gitBool(key: string, fallback: boolean) {
    const value = await git([
      'config',
      '--bool',
      '--default',
      String(fallback),
      key,
    ]);
    return value.toString().trim() === 'true';
  }

  let captureSeq = 0;
  async function capture() {
    signal.throwIfAborted();
    const checkedDir = await checkedGitDirectory(
      root,
      Math.min(Date.now() + 10000, deadline ?? Number.POSITIVE_INFINITY),
      signal,
    ).catch((error: unknown) => {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'workspace_git_unavailable'
      )
        error.message = `git preflight failed (${String(error.cause ?? 'config')})`;
      throw error;
    });
    signal.throwIfAborted();
    const sourceIndex = join(temp, `source-index-${captureSeq}`);
    await copyIndex(checkedDir, sourceIndex, signal);
    signal.throwIfAborted();
    const identity = (
      await git(
        [
          'rev-parse',
          '--show-toplevel',
          '--absolute-git-dir',
          'HEAD',
          '--symbolic-full-name',
          'HEAD',
        ],
        { index: sourceIndex },
      )
    ).toString();
    const [top, dir, head] = identity.split('\n');
    if (
      (await realpath(top)) !== (await realpath(root)) ||
      resolve(dir) !== resolve(checkedDir) ||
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
    if (
      (
        await git(['cat-file', '-t', baseCommit], { index: sourceIndex })
      ).toString() !== 'commit\n'
    )
      unavailable();
    await git(['merge-base', '--is-ancestor', baseCommit, head], {
      index: sourceIndex,
    });
    const { entries: index, flags } = parseIndexDebug(
      await git(['ls-files', '-v', '--stage', '--debug', '-z'], {
        index: sourceIndex,
      }),
    );
    const others = names(
      await git(['ls-files', '--others', '--exclude-standard', '-z'], {
        index: sourceIndex,
      }),
    ).filter(visible);
    const paths = new Set(others.map(safe));
    const indexModes = new Map<string, string>();
    for (const entry of index) {
      if (entry.startsWith('M ')) unavailable();
      if (!visibleEntry(entry)) continue;
      const match = /^H (100(?:644|755)) [a-f0-9]+ 0\t([\s\S]+)$/.exec(entry);
      if (!match) unavailable();
      const path = safe(match[2]);
      paths.add(path);
      indexModes.set(path, match[1]);
    }
    const tree = names(await git(['ls-tree', '-rz', baseCommit])).filter(
      visibleEntry,
    );
    for (const entry of tree)
      if (
        !/^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.test(
          entry,
        )
      )
        unavailable();
    if (!withinPathLimit(tree.length, paths.size)) unavailable();

    const filemode = await gitBool('core.filemode', true);
    const precompose =
      process.platform === 'darwin' &&
      (await gitBool('core.precomposeunicode', false));
    let walked = 0;
    const pending: Array<{ abs: string; rel: string }> = [
      { abs: root, rel: '' },
    ];
    while (pending.length) {
      signal.throwIfAborted();
      const batch = pending.splice(0, 32);
      const entries: Array<{ rel: string; abs: string; info: Stats }> = [];
      for (const dir of batch) {
        for (const rawName of await readdir(dir.abs)) {
          const name = precompose ? rawName.normalize('NFC') : rawName;
          const rel = dir.rel ? `${dir.rel}/${name}` : name;
          if (name.toLowerCase() === '.git') {
            if (!dir.rel) continue;
            unavailable();
          }
          if (!visible(rel)) continue;
          const abs = join(dir.abs, rawName);
          entries.push({ rel, abs, info: await lstat(abs) });
        }
      }
      walked += entries.length;
      if (walked > 100000) unavailable();
      if (!entries.length) continue;
      const ignored = new Set(
        names(
          await git(['check-ignore', '-z', '--stdin'], {
            index: sourceIndex,
            // A leading colon otherwise introduces Git pathspec magic.
            stdin: entries.map((entry) => './' + entry.rel).join('\0') + '\0',
            allowOne: true,
          }),
        ),
      );
      for (const { rel, abs, info } of entries) {
        if (ignored.has('./' + rel)) continue;
        safe(rel);
        if (info.isDirectory()) pending.push({ abs, rel });
        else if (!info.isFile()) unavailable();
      }
    }

    let remaining = limit;
    async function readVerified(file: string, stat: Stats) {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const current = await handle.stat();
        if (
          current.ino !== stat.ino ||
          current.dev !== stat.dev ||
          current.size !== stat.size ||
          !current.isFile()
        )
          unavailable();
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < stat.size) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(
            bytes,
            offset,
            stat.size - offset,
            offset,
          );
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== stat.size) unavailable();
        return bytes;
      } finally {
        await handle.close();
      }
    }

    const regular: Array<{ path: string; mode: string }> = [];
    const materialize = new Map<string, { bytes: Buffer; mode: string }>();
    const diskFiles = new Set<string>();
    for (const path of paths) {
      signal.throwIfAborted();
      const file = join(root, path);
      const info = await statIfPresent(file);
      if (!info || info.isDirectory()) continue;
      remaining -= info.size;
      const mode = !filemode
        ? (indexModes.get(path) ?? '100644')
        : info.mode & 0o100
          ? '100755'
          : '100644';
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        remaining < 0 ||
        (await realpath(file)).normalize('NFC') !== file.normalize('NFC')
      )
        unavailable();
      const bytes = await readVerified(file, info);
      materialize.set(path, { bytes, mode });
      if (input.operation === 'patch') diskFiles.add(fileId(info));
      regular.push({ path, mode });
    }

    const attrDirs = new Set<string>(['']);
    const addParents = (rel: string) => {
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++)
        attrDirs.add(parts.slice(0, i).join('/'));
    };
    for (const rel of paths) addParents(rel);
    for (const entry of tree) addParents(entry.slice(entry.indexOf('\t') + 1));
    if (attrDirs.size > 50000) unavailable();
    const replacements = new Set<string>();
    const deferredAttrs = new Map<string, Buffer>();
    for (const dirRel of attrDirs) {
      signal.throwIfAborted();
      const rel = dirRel ? `${dirRel}/.gitattributes` : '.gitattributes';
      if (!visible(rel) || materialize.has(rel)) continue;
      safe(rel);
      const attrPath = join(root, rel);
      const st = await statIfPresent(attrPath);
      if (!st) {
        // Git falls back to the index for unstaged attribute deletions.
        if (indexModes.has(rel)) {
          const bytes = await git(['cat-file', 'blob', `:${rel}`], {
            index: sourceIndex,
          });
          remaining -= bytes.length;
          if (remaining < 0) unavailable();
          let parent = dirname(rel);
          while (parent !== '.' && !materialize.has(parent))
            parent = dirname(parent);
          if (parent === '.') {
            materialize.set(rel, { bytes, mode: '100644' });
          } else {
            // Hash the replacement file before restoring attributes for deleted paths.
            replacements.add(parent);
            deferredAttrs.set(rel, bytes);
          }
        }
        continue;
      }
      remaining -= st.size;
      if (
        !st.isFile() ||
        st.nlink !== 1 ||
        remaining < 0 ||
        (await realpath(attrPath)).normalize('NFC') !==
          attrPath.normalize('NFC')
      )
        unavailable();
      materialize.set(rel, {
        bytes: await readVerified(attrPath, st),
        mode: st.mode & 0o100 ? '100755' : '100644',
      });
    }

    const workDir = join(temp, `net-worktree-${captureSeq++}`);
    await mkdir(workDir, { recursive: true });
    const attrFields: Array<[string, string]> = [];
    let autoText = false;
    for (const [rel, item] of materialize) {
      signal.throwIfAborted();
      if (rel === '.gitattributes' || rel.endsWith('/.gitattributes')) {
        attrFields.push([rel, item.bytes.toString('base64')]);
        autoText ||= item.bytes.includes('=auto');
      }
      const target = join(workDir, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, item.bytes, {
        flag: 'wx',
        mode: item.mode === '100755' ? 0o755 : 0o644,
      });
    }

    const infoDir = join(commonDir, 'info');
    const infoAttrPath = join(infoDir, 'attributes');
    const infoAttrStat = await statIfPresent(infoAttrPath);
    let infoAttrBytes: Buffer | undefined;
    if (infoAttrStat) {
      const infoDirStat = await statIfPresent(infoDir);
      remaining -= infoAttrStat.size;
      if (
        !infoDirStat?.isDirectory() ||
        (await realpath(infoDir)) !== infoDir ||
        !infoAttrStat.isFile() ||
        infoAttrStat.nlink !== 1 ||
        remaining < 0 ||
        (await realpath(infoAttrPath)).normalize('NFC') !==
          infoAttrPath.normalize('NFC')
      )
        unavailable();
      infoAttrBytes = await readVerified(infoAttrPath, infoAttrStat);
      autoText ||= infoAttrBytes.includes('=auto');
    }
    const snapshotGitDir = join(temp, `snapshot-gitdir-${captureSeq}`);
    await mkdir(join(snapshotGitDir, 'objects'), { recursive: true });
    await mkdir(join(snapshotGitDir, 'refs'), { recursive: true });
    const privateAttrs = join(snapshotGitDir, 'info', 'attributes');
    await mkdir(join(snapshotGitDir, 'info'));
    if (infoAttrBytes) await writeFile(privateAttrs, infoAttrBytes);
    await writeFile(join(snapshotGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    let config =
      head.length === 64
        ? '[core]\n\trepositoryFormatVersion = 1\n[extensions]\n\tobjectFormat = sha256\n'
        : '';
    const drivers = names(
      await git(
        [
          'config',
          '--no-includes',
          '--bool',
          '-z',
          '--get-regexp',
          '^diff\\..*\\.binary$',
        ],
        { allowOne: true },
      ),
    );
    if (drivers.length > 1000) unavailable();
    for (const entry of drivers) {
      const match = /^diff\.([A-Za-z0-9_.+-]+)\.binary\n(true|false)$/.exec(
        entry,
      );
      if (!match) unavailable();
      config += `[diff "${match[1]}"]\n\tbinary = ${match[2]}\n`;
    }
    const autocrlfRaw = (
      await git(['config', '--no-includes', '--get', 'core.autocrlf'], {
        allowOne: true,
      })
    )
      .toString('utf8')
      .trim()
      .toLowerCase();
    let autocrlf = 'false';
    if (autocrlfRaw) {
      autocrlf =
        autocrlfRaw === 'input'
          ? 'input'
          : ['true', '1', 'yes', 'on'].includes(autocrlfRaw)
            ? 'true'
            : ['false', '0', 'no', 'off'].includes(autocrlfRaw)
              ? 'false'
              : unavailable();
      config += `[core]\n\tautocrlf = ${autocrlf}\n`;
    }
    if (config) await writeFile(join(snapshotGitDir, 'config'), config);

    const netIndex = join(temp, `net-index-${captureSeq}`);
    await git(['read-tree', '--empty'], { index: netIndex });
    // hash-object ignores the index. Git keeps existing CRLF under text=auto,
    // but must still apply other clean rules such as ident and encoding.
    const keepCrlf = new Set<string>();
    const implicitAuto = autocrlf === 'true' || autocrlf === 'input';
    if ((autoText || implicitAuto) && regular.length) {
      const paths = regular.map(({ path }) => path);
      for (let start = 0; start < paths.length; start += 200) {
        signal.throwIfAborted();
        const batchPaths = paths
          .slice(start, start + 200)
          .map((p) => `:(literal)${p}`);
        for (const entry of names(
          await git(['ls-files', '--eol', '-z', '--', ...batchPaths], {
            cwd: workDir,
            gitDir: snapshotGitDir,
            index: sourceIndex,
          }),
        )) {
          if (
            /^i\/(crlf|mixed) +w\/\S* +attr\/text=auto\b/.test(entry) ||
            (implicitAuto && /^i\/(crlf|mixed) +w\/\S* +attr\/ +\t/.test(entry))
          )
            keepCrlf.add(entry.slice(entry.indexOf('\t') + 1));
        }
      }
    }
    for (const preserve of [false, true]) {
      const batch = regular.filter(
        ({ path }) => keepCrlf.has(path) === preserve,
      );
      if (!batch.length) continue;
      if (preserve) await appendFile(privateAttrs, '\n* -text\n');
      const stdinPaths =
        batch
          .map((entry) =>
            entry.path.startsWith('"') || entry.path.includes('\\')
              ? `"${entry.path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
              : entry.path,
          )
          .join('\n') + '\n';
      const blobIds = (
        await git(['hash-object', '-w', '--stdin-paths'], {
          cwd: workDir,
          gitDir: snapshotGitDir,
          alt: false,
          stdin: stdinPaths,
        })
      )
        .toString('utf8')
        .trimEnd()
        .split('\n');
      if (
        blobIds.length !== batch.length ||
        blobIds.some((id) => !oid.test(id))
      )
        unavailable();
      await git(['update-index', '--add', '-z', '--index-info'], {
        index: netIndex,
        stdin:
          batch
            .map(
              (entry, i) => `${entry.mode} blob ${blobIds[i]}\t${entry.path}`,
            )
            .join('\0') + '\0',
      });
      if (preserve) await writeFile(privateAttrs, infoAttrBytes ?? '');
    }
    for (const file of replacements) {
      signal.throwIfAborted();
      await rm(join(workDir, file));
    }
    for (const [rel, bytes] of deferredAttrs) {
      signal.throwIfAborted();
      const file = join(workDir, rel);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: 'wx' });
      attrFields.push([rel, bytes.toString('base64')]);
    }
    for (const entry of names(
      await git(['ls-files', '--stage', '-z'], { index: netIndex }),
    )) {
      const match = /^100(?:644|755) [a-f0-9]+ 0\t([\s\S]+)$/.exec(entry);
      if (!match || !visible(match[1])) unavailable();
    }
    const netTree = (await git(['write-tree'], { index: netIndex }))
      .toString('utf8')
      .trim();
    if (!oid.test(netTree)) unavailable();
    attrFields.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const attrDigest = createHash('sha256')
      .update(
        JSON.stringify([
          drivers,
          infoAttrBytes ? infoAttrBytes.toString('base64') : null,
          attrFields,
        ]),
      )
      .digest('hex');
    const snapshot = createHash('sha256')
      .update(
        JSON.stringify([
          scopeVersion,
          baseCommit,
          identity,
          filemode,
          index,
          flags,
          netTree,
          attrDigest,
        ]),
      )
      .digest('hex');
    return {
      snapshot,
      head,
      netTree,
      diskFiles,
      workDir,
      snapshotGitDir,
    };
  }

  const { head, snapshot, netTree, diskFiles, workDir, snapshotGitDir } =
    await capture();
  signal.throwIfAborted();
  if (input.operation === 'patch' && snapshot !== input.snapshot)
    throw new StaleSnapshot();
  const diffArgs = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--color=never',
    '--src-prefix=a/',
    '--dst-prefix=b/',
  ];
  async function blobMap(tree: string) {
    const map = new Map<string, string>();
    for (const entry of names(await git(['ls-tree', '-rz', tree]))) {
      const match =
        /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(
          entry,
        );
      if (!match) unavailable();
      map.set(match[2], match[1]);
    }
    return map;
  }
  async function binaryBlobs(oids: Set<string>) {
    const binary = new Set<string>();
    const unique = [...oids];
    if (!unique.length) return binary;
    const sizes = (
      await git(['cat-file', '--batch-check=%(objectname) %(objectsize)'], {
        stdin: unique.join('\n') + '\n',
      })
    )
      .toString('utf8')
      .trimEnd()
      .split('\n');
    if (sizes.length !== unique.length) unavailable();
    const groups: string[][] = [];
    let group: string[] = [];
    let bytes = 0;
    for (const line of sizes) {
      const [id, sizeText] = line.split(' ');
      const size = Number(sizeText);
      if (
        !oid.test(id) ||
        !/^\d+$/.test(sizeText) ||
        !Number.isSafeInteger(size)
      )
        unavailable();
      if (group.length && bytes + size > 8 * 1024 * 1024) {
        groups.push(group);
        group = [];
        bytes = 0;
      }
      group.push(id);
      bytes += size;
    }
    if (group.length) groups.push(group);
    for (const ids of groups) {
      const out = await git(['cat-file', '--batch'], {
        stdin: ids.join('\n') + '\n',
      });
      let pos = 0;
      for (const expected of ids) {
        const end = out.indexOf(10, pos);
        if (end < 0) unavailable();
        const [actual, type, sizeText] = out
          .toString('ascii', pos, end)
          .split(' ');
        const size = Number(sizeText);
        if (
          actual !== expected ||
          type !== 'blob' ||
          !/^\d+$/.test(sizeText) ||
          end + 1 + size + 1 > out.length ||
          out[end + 1 + size] !== 10
        )
          unavailable();
        const body = out.subarray(end + 1, end + 1 + size);
        if (!isUtf8(body) || body.includes(0)) binary.add(expected);
        pos = end + 1 + size + 1;
      }
      if (pos !== out.length) unavailable();
    }
    return binary;
  }

  const diffOpts = { cwd: workDir, gitDir: snapshotGitDir };
  const records = names(
    await git(
      [...diffArgs, '-M', '--name-status', '-z', baseTree, netTree],
      diffOpts,
    ),
  );
  const rows: Array<{ path: string; oldPath?: string; status: string }> = [];
  for (let i = 0; i < records.length; ) {
    const status = records[i++][0];
    const oldPath = status === 'R' ? safe(records[i++]) : undefined;
    const path = safe(records[i++]);
    if (!['A', 'M', 'D', 'R'].includes(status)) unavailable();
    rows.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status,
    });
  }
  const baseBlobs = await blobMap(baseTree);
  const netBlobs = await blobMap(netTree);
  const candidateOids = new Set<string>();
  const pairs = rows.map((row) => {
    const oldId = baseBlobs.get(row.oldPath ?? row.path);
    const newId = netBlobs.get(row.path);
    if (oldId) candidateOids.add(oldId);
    if (newId) candidateOids.add(newId);
    return [oldId, newId] as const;
  });
  const binaryIds = await binaryBlobs(candidateOids);
  const attributeBinary = new Set<string>();
  for (const record of names(
    await git(
      [...diffArgs, '--numstat', '--no-renames', '-z', baseTree, netTree],
      diffOpts,
    ),
  )) {
    const [added, deleted, ...rest] = record.split('\t');
    if (added === '-' && deleted === '-') attributeBinary.add(rest.join('\t'));
  }
  const files: Row[] = rows.map((row, i) => ({
    ...row,
    status:
      attributeBinary.has(row.path) ||
      (row.oldPath !== undefined && attributeBinary.has(row.oldPath)) ||
      (pairs[i][0] !== undefined && binaryIds.has(pairs[i][0])) ||
      (pairs[i][1] !== undefined && binaryIds.has(pairs[i][1]))
        ? 'binary'
        : row.status,
  }));
  let output: Output = {
    operation: 'changes',
    data: { v: 1, baseCommit, head, snapshot, files },
  };
  if (input.operation === 'patch') {
    if (!files.length || files.some((f) => f.status === 'binary'))
      unavailable();
    const folded = new Map<string, string>();
    const added = new Set<string>();
    const fold = (path: string) =>
      path.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
    for (const file of files) {
      if (!baseBlobs.has(file.path)) added.add(fold(file.path));
      for (const p of [file.path, file.oldPath]) {
        if (p === undefined) continue;
        const key = p.toLowerCase();
        const existing = folded.get(key);
        if (existing !== undefined && existing !== p) unavailable();
        folded.set(key, p);
      }
    }
    // A cached apply misses disk aliases. Folding only narrows the candidates:
    // ς and Σ may alias on disk while ı and I stay distinct.
    for (const path of baseBlobs.keys()) {
      if (netBlobs.has(path) || !added.has(fold(path))) continue;
      const info = await statIfPresent(join(root, path));
      if (info && diskFiles.has(fileId(info))) unavailable();
    }
    const patch = await git(
      [...diffArgs, '--no-renames', '-p', baseTree, netTree],
      diffOpts,
    );
    if (!patch.length || !isUtf8(patch)) unavailable();
    const patchText = patch.toString();
    const checkIndex = join(temp, 'apply-check-index');
    await git(['read-tree', baseTree], {
      index: checkIndex,
      gitDir: snapshotGitDir,
    });
    await git(['apply', '--check', '--cached', '--whitespace=nowarn', '-'], {
      cwd: workDir,
      gitDir: snapshotGitDir,
      index: checkIndex,
      stdin: patchText,
    });
    output = { operation: 'patch', data: { v: 1, patch: patchText } };
  }
  signal.throwIfAborted();
  if ((await capture()).snapshot !== snapshot) throw new StaleSnapshot();
  signal.throwIfAborted();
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
      output = await inspect(
        {
          ...ctx,
          signal,
          root,
          deadline: Math.min(
            ctx.deadline ?? Number.POSITIVE_INFINITY,
            Date.now() + 30000,
          ),
        },
        temp,
        input,
      );
    } finally {
      await rm(temp, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      }).catch((error: unknown) => {
        log.warn(
          'Session changes temporary cleanup failed: %s',
          error instanceof Error ? error.message : String(error),
        );
      });
    }
    signal.throwIfAborted();
  } catch (error) {
    if (error instanceof PatchTooLarge || error instanceof StaleSnapshot)
      throw error;
    log.warn(
      'Session changes unavailable: %s',
      error instanceof Error ? error.message : String(error),
    );
    return unavailable();
  }
  if (Buffer.byteLength(JSON.stringify(output)) > replyLimit)
    throw new PatchTooLarge();
  return output;
}
