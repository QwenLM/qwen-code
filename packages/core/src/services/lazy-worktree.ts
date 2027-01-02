/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { isNodeError } from '../utils/errors.js';
import { gitEnv, runGit as rawRunGit } from '../utils/git-branches.js';
import {
  NO_EXEC_CONFIG,
  NO_EXEC_CONFIG_SETTINGS,
  readFirstLineNoFollow,
} from '../utils/gitUtils.js';
import {
  getFilterNeutralizationEnv,
  hasFilterAttributes,
  noHooksConfig,
  runGitWithFilterNeutralization,
} from '../utils/git-safe-exec.js';
import {
  DEFAULT_CONTEXT_FILENAME,
  AGENT_CONTEXT_FILENAME,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-filenames.js';
import { getQwenIgnoreFileNames } from '../utils/qwenIgnoreParser.js';
import {
  findLazyWorktreeRoot,
  isLazyWorktreeSupportedPlatform,
  lazyWorktreePendingPath as pendingPath,
} from './lazy-worktree-paths.js';

export { isLazyWorktree } from './lazy-worktree-paths.js';

const startup = new Set([
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  '.gitignore',
  '.gitattributes',
  ...getQwenIgnoreFileNames(),
]);
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const GIT_PATHS_TIMEOUT_MS = 120_000;
// A live holder refreshes the lock mtime every 5s. Retry until the lock is
// released or becomes stale (30s without a refresh): `checkStartupFiles` in
// retry mode verifies every present tracked file in 256-file batches (one
// gitPaths timeout per batch), so a fixed retry count cannot bound the hold.
const LAZY_LOCK_STALE_MS = 30_000;
const LAZY_LOCK_UPDATE_MS = 5_000;

function startupFile(name: string) {
  return (
    startup.has(path.basename(name)) || /(^|\/)(\.qwen|\.agents)\//.test(name)
  );
}

async function runGit(
  cwd: string,
  args: string[],
  env?: Readonly<Record<string, string | undefined>>,
  maxBuffer?: number,
): Promise<string> {
  if (
    args[0] === 'checkout-index' ||
    args[0] === 'read-tree' ||
    args[0] === 'diff' ||
    args[0] === 'status'
  ) {
    const { stdout } = await runGitWithFilterNeutralization(cwd, args, {
      env,
      maxBuffer,
    });
    return stdout;
  }
  return rawRunGit(cwd, [...NO_EXEC_CONFIG, ...args], env, maxBuffer);
}

function ordinaryAttributes(text: string) {
  return text.split('\n').every((rawLine) => {
    const line = rawLine.replace(/^[ \t\r]+|[ \t\r]+$/g, '');
    if (!line || line.startsWith('#')) return true;
    const [pattern, ...attrs] = line.split(/[ \t]+/);
    return (
      !pattern.startsWith('[attr]') &&
      attrs.length > 0 &&
      attrs.every((attr) =>
        /^(?:-?text|text=auto|eol=(?:lf|crlf)|binary|-filter|(?:linguist-[\w-]+|whitespace)=\S+)$/.test(
          attr,
        ),
      )
    );
  });
}

async function exists(file: string) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false;
    throw error;
  }
}

// Husky 9.1.7 exits before loading user init files when the business script is absent.
async function idleHusky(root: string) {
  const dir = path.join(root, '.husky/_');
  if (
    process.env['HUSKY'] === '2' ||
    !process.env['PATH'] ||
    (await runGit(root, ['rev-parse', '--git-path', 'hooks'])) !==
      '.husky/_\n' ||
    (await fs.realpath(dir)) !== dir ||
    (await exists(path.join(root, '.husky/post-checkout')))
  )
    return false;
  for (const [name, digest] of [
    [
      'post-checkout',
      '34fe496008be71d8fdd446b2cce81e4bb0406109c130eafc583fbd9fe33244e2',
    ],
    ['h', '70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680'],
  ]) {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file);
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      createHash('sha256')
        .update(await fs.readFile(file))
        .digest('hex') !== digest
    )
      return false;
  }
  return true;
}

export interface LazyPlan {
  deferred: string[];
  huskyRoot?: string;
}

export async function planLazyCheckout(
  root: string,
  base: string,
): Promise<LazyPlan | string> {
  if (!isLazyWorktreeSupportedPlatform() || !commit.test(base))
    return 'platform-or-base';
  try {
    const gitDir = path.join(root, '.git');
    if (
      !(await fs.lstat(gitDir)).isDirectory() ||
      (await fs.realpath(root)) !== root
    )
      return 'unsupported-root';
    const managedWorktrees = path.join(root, '.qwen', 'worktrees');
    if ((await fs.realpath(managedWorktrees)) !== managedWorktrees)
      return 'unsupported-root';
    const adminRoot = path.join(gitDir, 'worktrees');
    const adminRootStat = await fs.lstat(adminRoot).catch((error) => {
      if (isNodeError(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (
      adminRootStat &&
      (!adminRootStat.isDirectory() ||
        (await fs.realpath(adminRoot)) !== adminRoot)
    )
      return 'unsupported-root';
    if (
      (await exists(path.join(gitDir, 'config.worktree'))) ||
      (await exists(path.join(gitDir, 'info/attributes')))
    )
      return 'worktree-config-or-attributes';
    const localConfig = await rawRunGit(root, [
      'config',
      '--local',
      '--list',
      '--name-only',
    ]);
    if (
      /^(?:core\.(?:sparsecheckout|worktree|fsmonitor|attributesfile)$|index\.sparse$)/m.test(
        localConfig,
      )
    )
      return 'git-config';
    // verifyCheckout requires absolute pointers in both directions.
    const relativePaths = 'worktree.userelativepaths';
    const relativePathsSet = await rawRunGit(root, [
      'config',
      '--get',
      relativePaths,
    ])
      .then(() => true)
      .catch((error) => {
        const code = (error as { code?: unknown })?.code;
        if (code === 1 || code === '1') return false;
        throw error;
      });
    if (
      relativePathsSet &&
      (
        await runGit(root, ['config', '--bool', '--get', relativePaths])
      ).trim() !== 'false'
    )
      return 'git-config';
    let huskyRoot: string | undefined;
    // worktree add finds a relative hook in the source but runs it in the new cwd.
    const hooks = (
      await runGit(root, ['rev-parse', '--git-path', 'hooks'])
    ).replace(/\n$/, '');
    if (!hooks || hooks.includes('\n') || hooks.split('/').includes('..'))
      return 'hook-path';
    const hookDir = path.resolve(root, hooks);
    if (path.isAbsolute(hooks) && hookDir !== path.join(gitDir, 'hooks'))
      return 'external-hooks';
    if ((await exists(hookDir)) && (await fs.realpath(hookDir)) !== hookDir)
      return 'hook-path';
    const checkoutHooks = [
      'post-checkout',
      'post-index-change',
      'reference-transaction',
    ];
    for (const hook of checkoutHooks) {
      const file = path.join(hookDir, hook);
      if (await exists(file)) {
        const stat = await fs.lstat(file);
        if (!stat.isFile()) return 'hook-path';
        if ((stat.mode & 0o111) === 0) continue;
        if (
          hook !== 'post-checkout' ||
          hooks !== '.husky/_' ||
          !(await idleHusky(root))
        )
          return 'git-hook';
        huskyRoot = root;
      }
    }
    if (
      (await exists(path.join(root, '.husky'))) &&
      !/^core\.hookspath$/im.test(localConfig)
    )
      return 'hook-path';
    const trackedListing = await runGit(root, [
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      base,
    ]);
    if (trackedListing.includes('\uFFFD')) return 'index-entry';
    const trackedNames = trackedListing.split('\0').filter(Boolean);
    if (await hasFilterAttributes(root, trackedNames)) return 'attributes';
    if (
      await runGit(root, [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ])
    )
      return 'dirty';
    await runGit(root, ['diff-index', '--quiet', '--cached', base, '--']);
    const listing = await runGit(
      root,
      ['ls-files', '-v', '--stage', '-z'],
      undefined,
      64 * 1024 * 1024,
    );
    const deferred: string[] = [];
    for (const record of listing.split('\0')) {
      if (!record) continue;
      if (
        !/^H 100(?:644|755) [0-9a-f]+ 0\t/.test(record) ||
        record.includes('\uFFFD')
      )
        return 'index-entry';
      const name = record.slice(record.indexOf('\t') + 1);
      if (huskyRoot && name === '.husky/post-checkout') return 'git-hook';
      const leaf = path.basename(name);
      if (
        /(^|\/)(\.claude|\.mcp\.json|\.gitmodules|\.qwen-session|\.env)(\/|$)/.test(
          name,
        ) ||
        /(^|\/)\.qwen\/(?:settings[^/]*|hooks|extensions|worktrees|commands|rules|mcp)(\/|$)/.test(
          name,
        ) ||
        (checkoutHooks.includes(leaf) &&
          path.dirname(path.join(root, name)) === hookDir)
      )
        return 'project-integration';
      if (
        leaf === '.gitattributes' &&
        !ordinaryAttributes(await runGit(root, ['show', `${base}:${name}`]))
      )
        return 'attributes';
      if (
        (leaf === AGENT_CONTEXT_FILENAME ||
          leaf === DEFAULT_CONTEXT_FILENAME ||
          leaf === LOCAL_CONTEXT_FILENAME) &&
        /(?:^|\s)@/.test(await runGit(root, ['show', `${base}:${name}`]))
      )
        return 'instruction-import';
      if (!startupFile(name)) deferred.push(name);
    }
    if (!deferred.length) return 'no-deferred-files';
    if ((await runGit(root, ['rev-parse', 'HEAD'])).trim() !== base)
      return 'base-changed';
    return { deferred, huskyRoot };
  } catch {
    return 'probe-failed';
  }
}

async function gitPaths(cwd: string, args: string[], files: string[]) {
  const filterEnv = await getFilterNeutralizationEnv(cwd);
  const command = promisify(execFile)(
    'git',
    [...NO_EXEC_CONFIG, ...noHooksConfig(cwd), ...args, '-z', '--stdin'],
    {
      cwd,
      env: { ...gitEnv(), ...filterEnv },
      timeout: GIT_PATHS_TIMEOUT_MS,
    },
  );
  let stdinError: unknown;
  command.child.stdin!.on('error', (error) => {
    stdinError = error;
  });
  command.child.stdin!.end(files.join('\0') + '\0');
  await command;
  if (stdinError) throw stdinError;
}

async function verifyCheckout(cwd: string, pending: string, base: string) {
  const admin = path.dirname(pending);
  if (
    !commit.test(base) ||
    (await fs.realpath(cwd)) !== cwd ||
    (await fs.realpath(admin)) !== admin ||
    (await readFirstLineNoFollow(path.join(admin, 'gitdir'))) !==
      path.join(cwd, '.git') ||
    (await readFirstLineNoFollow(path.join(cwd, '.git'))) !==
      `gitdir: ${admin}` ||
    (await readFirstLineNoFollow(path.join(admin, 'HEAD'))) !== base ||
    (
      await runGit(cwd, [
        'rev-parse',
        '--absolute-git-dir',
        '--show-toplevel',
        'HEAD',
      ])
    ).trimEnd() !== [admin, cwd, base].join('\n')
  )
    throw new Error('Lazy worktree identity or base changed');
}

async function runIdleHusky(root: string, cwd: string, base: string) {
  // git hook run would look in the target and inject GIT_DIR. Match worktree add instead.
  const execPath = (await runGit(root, ['--exec-path'])).trimEnd();
  const env = gitEnv();
  if (!path.isAbsolute(execPath) || !(await idleHusky(root)))
    throw new Error('Post-checkout hook changed');
  const child = spawn(
    path.join(root, '.husky/_/post-checkout'),
    ['0'.repeat(base.length), base, '1'],
    {
      cwd,
      stdio: 'ignore',
      timeout: 30000,
      env: {
        ...env,
        GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS: 'true',
        GIT_EXEC_PATH: execPath,
        GIT_PREFIX: '',
        PATH: `${execPath}:${env['PATH']}`,
        GIT_CONFIG_PARAMETERS: NO_EXEC_CONFIG_SETTINGS.map(
          (setting) => `'${setting.replace('=', "'='")}'`,
        ).join(' '),
      },
    },
  );
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error('Post-checkout hook failed');
}

interface LazyWorktreeLock {
  assertHealthy(): void;
  release(): Promise<void>;
}

async function acquireLazyWorktreeLock(
  pending: string,
  signal?: AbortSignal,
): Promise<LazyWorktreeLock> {
  let compromised: Error | undefined;
  let released = false;
  const acquire = async (): Promise<() => Promise<void>> => {
    let retryDelayMs = 50;
    while (true) {
      try {
        return await lockfile.lock(path.dirname(pending), {
          lockfilePath: `${pending}.lock`,
          realpath: true,
          stale: LAZY_LOCK_STALE_MS,
          update: LAZY_LOCK_UPDATE_MS,
          retries: 0,
          onCompromised: (error) => {
            if (released) return;
            compromised = error;
          },
        });
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'ELOCKED') throw error;
        await delay(retryDelayMs, undefined, { signal });
        retryDelayMs = Math.min(retryDelayMs * 2, 1_000);
      }
    }
  };
  const releaseLock = await acquire();
  const lock: LazyWorktreeLock = {
    assertHealthy() {
      if (compromised)
        throw new Error(
          `Lazy worktree lock compromised: ${compromised.message}`,
        );
    },
    async release() {
      if (released) return;
      released = true;
      await releaseLock().catch(() => {});
    },
  };
  if (compromised) {
    await lock.release();
    lock.assertHealthy();
  }
  return lock;
}

export async function initializeLazyCheckout(
  cwd: string,
  base: string,
  { deferred, huskyRoot }: LazyPlan,
) {
  const pending = pendingPath(cwd)!;
  const lock = await acquireLazyWorktreeLock(pending);
  try {
    lock.assertHealthy();
    await verifyCheckout(cwd, pending, base);
    const trackedNames = (
      await runGit(cwd, ['ls-tree', '-r', '-z', '--name-only', base])
    )
      .split('\0')
      .filter(Boolean);
    if (await exists(pending))
      throw new Error('Lazy worktree metadata already exists');
    const identity = await checkoutIdentity(cwd, pending);
    lock.assertHealthy();
    await atomicWriteFile(
      pending,
      `${base} init ${identity}${huskyRoot ? ' husky' : ''}`,
      { mode: 0o600, noFollow: true },
    );
    lock.assertHealthy();
    await runGit(cwd, ['read-tree', base]);
    if (await hasFilterAttributes(cwd, trackedNames, { cached: true }))
      throw new Error(
        'Lazy checkout refused: repository filter attributes are not allowed',
      );
    lock.assertHealthy();
    await gitPaths(cwd, ['update-index', '--skip-worktree'], deferred);
    lock.assertHealthy();
    await runGit(cwd, ['checkout-index', '--all']);
    if (huskyRoot) {
      lock.assertHealthy();
      await runIdleHusky(huskyRoot, cwd, base);
      lock.assertHealthy();
      await atomicWriteFile(pending, `${base} init ${identity}`, {
        mode: 0o600,
        noFollow: true,
      });
    }
    lock.assertHealthy();
    await atomicWriteFile(pending, base, { mode: 0o600, noFollow: true });
  } finally {
    await lock.release();
  }
}

async function checkoutIdentity(cwd: string, pending: string) {
  const [worktree, admin] = await Promise.all(
    [cwd, path.dirname(pending)].map((dir) => fs.lstat(dir, { bigint: true })),
  );
  return `${worktree.dev}:${worktree.ino}:${admin.dev}:${admin.ino}`;
}

async function verifyLazyIndex(cwd: string, pending: string, listing: string) {
  const marker = await readFirstLineNoFollow(pending);
  if (!marker) throw new Error('Missing lazy worktree metadata');
  const [base, phase] = marker.split(' ');
  await verifyCheckout(cwd, pending, base);
  const identity = await checkoutIdentity(cwd, pending);
  if (
    marker !== base &&
    marker !== `${base} checkout ${identity}` &&
    marker !== `${base} index ${identity}` &&
    marker !== `${base} init ${identity}` &&
    marker !== `${base} init ${identity} husky`
  ) {
    throw new Error('Lazy worktree recovery identity changed');
  }
  await runGit(cwd, ['diff-index', '--quiet', '--cached', base, '--']);
  const files: string[] = [];
  const initial = new Set<string>();
  // update-index commits all flags together. A mixed index is never ours.
  const cleared =
    phase === 'index' && !listing.startsWith('S ') && !listing.includes('\0S ');
  for (const entry of listing.split('\0')) {
    if (!entry) continue;
    const name = entry.slice(2);
    const startup = startupFile(name);
    if (
      name.includes('\uFFFD') ||
      !entry.startsWith(startup || cleared ? 'H ' : 'S ')
    )
      throw new Error('Lazy worktree index changed');
    if (startup) initial.add(name);
    else files.push(name);
  }
  if (!files.length) throw new Error('Missing lazy worktree index');
  return { base, files, initial, phase, cleared, identity };
}

type StartupCheckMode = 'initial' | 'retry' | 'initialize';

async function checkStartupFiles(
  cwd: string,
  initial: Set<string>,
  files: string[],
  mode: StartupCheckMode,
) {
  const dirs = new Set(['.']);
  const tracked =
    mode === 'initial' ? initial : new Set([...initial, ...files]);
  const startupDirs = new Set(['.']);
  for (const name of tracked) {
    for (
      let dir = path.dirname(name);
      !dirs.has(dir);
      dir = path.dirname(dir)
    ) {
      dirs.add(dir);
      if (initial.has(name)) startupDirs.add(dir);
    }
  }
  // Descend only through real directories that can contain expected files.
  const present = new Set<string>();
  const presentDirs = new Set<string>();
  const pending = ['.'];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of await fs.readdir(path.join(cwd, dir), {
      withFileTypes: true,
    })) {
      const name = path.join(dir, entry.name);
      if (entry.isDirectory() && dirs.has(name)) pending.push(name);
      else if (
        dirs.has(name) ||
        (!startupDirs.has(dir) && !tracked.has(name)) ||
        (tracked.has(name) && !entry.isFile()) ||
        (entry.name === '.gitattributes' && !initial.has(name))
      )
        throw new Error('Lazy checkout startup directory changed');
      else {
        present.add(name);
        if (entry.isDirectory()) presentDirs.add(name);
      }
    }
  }
  const rejectDeferredCollisions = () => {
    const reject = (entry: string) => {
      const kind = presentDirs.has(entry) ? 'directory' : 'file';
      throw new Error(
        `Lazy checkout conflicts with existing worktree ${kind} ${JSON.stringify(entry)}`,
      );
    };
    for (const file of files) {
      if (present.has(file)) reject(file);
      let candidate = file;
      while (!dirs.has(path.dirname(candidate)))
        candidate = path.dirname(candidate);
      if (present.has(candidate)) reject(candidate);
    }
  };
  if (mode === 'initialize') {
    rejectDeferredCollisions();
    await verifyExistingFiles(
      cwd,
      [...initial].filter((name) => present.has(name)),
    );
    return [...initial].filter((name) => !present.has(name));
  }
  if (mode === 'retry') {
    await runGit(cwd, [
      'diff',
      '--quiet',
      '--no-ext-diff',
      '--no-textconv',
      '--',
    ]);
    for (const name of initial) {
      if (!present.has(name))
        throw new Error('Missing lazy worktree startup file');
    }
    await verifyExistingFiles(
      cwd,
      [...tracked].filter((name) => present.has(name)),
    );
    return files.filter((name) => !present.has(name));
  }
  rejectDeferredCollisions();
  for (const name of initial) {
    if (!present.has(name))
      throw new Error('Missing lazy worktree startup file');
  }
  await verifyExistingFiles(
    cwd,
    [...initial].filter((name) => present.has(name)),
  );
  await runGit(cwd, [
    'diff',
    '--quiet',
    '--no-ext-diff',
    '--no-textconv',
    '--',
  ]);
  return files;
}

async function fileDigest(file: string) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false }))
      hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// A clean Git diff can hide a line-ending change. Compare actual checkout bytes
// in bounded batches and never use the user's directory as the scratch prefix.
async function verifyExistingFiles(cwd: string, names: string[]) {
  for (let i = 0; i < names.length; i += 256) {
    const batch = names.slice(i, i + 256);
    const scratch = await fs.mkdtemp(
      path.join(path.dirname(pendingPath(cwd)!), 'qwen-verify-'),
    );
    try {
      await gitPaths(
        cwd,
        [
          'checkout-index',
          `--prefix=${scratch}/`,
          '--ignore-skip-worktree-bits',
        ],
        batch,
      );
      for (const name of batch) {
        const current = path.join(cwd, name);
        const expected = path.join(scratch, name);
        const [a, b] = await Promise.all([
          fs.lstat(current),
          fs.lstat(expected),
        ]);
        if (
          !a.isFile() ||
          a.nlink !== 1 ||
          Boolean(a.mode & 0o111) !== Boolean(b.mode & 0o111) ||
          a.size !== b.size ||
          (await fileDigest(current)) !== (await fileDigest(expected))
        ) {
          throw new Error(
            `Lazy checkout conflicts with existing worktree file ${JSON.stringify(name)}`,
          );
        }
      }
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
}

function initializationMarker(marker: string) {
  const [base, phase, identity, husky] = marker.split(' ');
  if (phase !== 'init' || !commit.test(base) || !identity) return undefined;
  if (
    marker !== `${base} init ${identity}` &&
    marker !== `${base} init ${identity} husky`
  )
    return undefined;
  return { base, identity, husky: husky === 'husky' };
}

async function trackedStartupFiles(cwd: string, base: string) {
  const listing = await runGit(
    cwd,
    ['ls-tree', '-r', '-z', '--name-only', base],
    undefined,
    64 * 1024 * 1024,
  );
  const initial = new Set<string>();
  const files: string[] = [];
  for (const name of listing.split('\0')) {
    if (!name) continue;
    if (name.includes('\uFFFD')) throw new Error('Lazy worktree index changed');
    if (startupFile(name)) initial.add(name);
    else files.push(name);
  }
  if (!files.length) throw new Error('Missing lazy worktree index');
  return { initial, files };
}

async function recoverLazyInitialization(
  root: string,
  pending: string,
  { base, identity, husky }: { base: string; identity: string; husky: boolean },
  assertHealthy: () => void,
) {
  assertHealthy();
  await verifyCheckout(root, pending, base);
  if ((await checkoutIdentity(root, pending)) !== identity)
    throw new Error('Lazy worktree recovery identity changed');
  const { initial, files } = await trackedStartupFiles(root, base);
  let listing = await runGit(
    root,
    ['ls-files', '-v', '-z'],
    undefined,
    64 * 1024 * 1024,
  );
  if (!listing) {
    assertHealthy();
    await runGit(root, ['read-tree', base]);
    listing = await runGit(
      root,
      ['ls-files', '-v', '-z'],
      undefined,
      64 * 1024 * 1024,
    );
  }
  if (await hasFilterAttributes(root, [...initial, ...files], { cached: true }))
    throw new Error(
      'Lazy checkout refused: repository filter attributes are not allowed',
    );
  const entries = listing.split('\0').filter(Boolean);
  if (entries.length > 0 && entries.every((entry) => entry.startsWith('H '))) {
    assertHealthy();
    await gitPaths(root, ['update-index', '--skip-worktree'], files);
    listing = await runGit(
      root,
      ['ls-files', '-v', '-z'],
      undefined,
      64 * 1024 * 1024,
    );
  }
  await verifyLazyIndex(root, pending, listing);
  const missing = await checkStartupFiles(root, initial, files, 'initialize');
  if (missing.length) {
    assertHealthy();
    await gitPaths(
      root,
      ['checkout-index', '--ignore-skip-worktree-bits'],
      missing,
    );
  }
  await checkStartupFiles(root, initial, files, 'initial');
  if (husky) {
    const repoRoot = path.resolve(path.dirname(pending), '../../..');
    assertHealthy();
    await runIdleHusky(repoRoot, root, base);
    assertHealthy();
    await atomicWriteFile(pending, `${base} init ${identity}`, {
      mode: 0o600,
      noFollow: true,
    });
  }
  assertHealthy();
  await atomicWriteFile(pending, base, { mode: 0o600, noFollow: true });
}

export async function hasDeferredLazyPath(
  root: string,
  targetPath: string,
  options?: { directoryOnly?: boolean },
): Promise<boolean> {
  const relative = path.relative(root, path.resolve(targetPath));
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return false;
  const gitPath = relative.split(path.sep).join('/');
  const listing = await runGit(
    root,
    ['ls-files', '-v', '-z', '--', `:(literal)${gitPath}`],
    undefined,
    16 * 1024 * 1024,
  );
  const prefix = options?.directoryOnly ? `S ${gitPath}/` : 'S ';
  return listing.split('\0').some((entry) => entry.startsWith(prefix));
}

export async function matchesLazyIndex(cwd: string, listing: string) {
  const root = findLazyWorktreeRoot(cwd);
  const pending = root ? pendingPath(root) : undefined;
  if (
    !root ||
    !pending ||
    !(await exists(pending)) ||
    (await exists(`${pending}.lock`))
  )
    return false;
  const marker = await readFirstLineNoFollow(pending);
  if (!marker || marker.split(' ')[1] === 'init') return false;
  await verifyLazyIndex(root, pending, listing);
  return !(await exists(`${pending}.lock`));
}

export async function materializeLazyWorktree(
  cwd: string,
  signal?: AbortSignal,
) {
  const root = findLazyWorktreeRoot(cwd);
  const pending = root ? pendingPath(root) : undefined;
  if (!root || !pending || !(await exists(pending))) return;
  const lock = await acquireLazyWorktreeLock(pending, signal);
  try {
    lock.assertHealthy();
    if (!(await exists(pending))) return;
    const marker = await readFirstLineNoFollow(pending);
    const initializing = marker ? initializationMarker(marker) : undefined;
    if (initializing) {
      await recoverLazyInitialization(root, pending, initializing, () =>
        lock.assertHealthy(),
      );
    }
    lock.assertHealthy();
    const inspect = async () =>
      verifyLazyIndex(
        root,
        pending,
        await runGit(
          root,
          ['ls-files', '-v', '-z'],
          undefined,
          64 * 1024 * 1024,
        ),
      );
    const { base, files, initial, phase, cleared, identity } = await inspect();
    if (await hasFilterAttributes(root, [...initial, ...files]))
      throw new Error(
        'Lazy checkout refused: repository filter attributes are not allowed',
      );
    const recheck = async (expectedPhase: string, expectedCleared: boolean) => {
      const checked = await inspect();
      if (
        checked.base !== base ||
        checked.phase !== expectedPhase ||
        checked.identity !== identity ||
        checked.cleared !== expectedCleared
      )
        throw new Error('Lazy worktree changed during recovery');
    };
    const missing = await checkStartupFiles(
      root,
      initial,
      files,
      phase ? 'retry' : 'initial',
    );
    if (phase) await recheck(phase, cleared);
    const mark = async (next: 'checkout' | 'index') => {
      lock.assertHealthy();
      await atomicWriteFile(pending, `${base} ${next} ${identity}`, {
        noFollow: true,
      });
    };
    if (phase !== 'index') {
      if (!phase) await mark('checkout');
      if (missing.length) {
        lock.assertHealthy();
        await gitPaths(
          root,
          ['checkout-index', '--ignore-skip-worktree-bits'],
          missing,
        );
      }
      await mark('index');
    } else if (missing.length) {
      throw new Error('Lazy checkout files missing after checkout');
    }
    if (!cleared) {
      lock.assertHealthy();
      await gitPaths(root, ['update-index', '--no-skip-worktree'], files);
    }
    await recheck('index', true);
    if (phase)
      await runGit(root, [
        'diff',
        '--quiet',
        '--no-ext-diff',
        '--no-textconv',
        '--',
      ]);
    else if (await runGit(root, ['ls-files', '--deleted', '-z']))
      throw new Error('Lazy checkout files missing after checkout');
    lock.assertHealthy();
    await fs.unlink(pending);
  } finally {
    await lock.release();
  }
}
