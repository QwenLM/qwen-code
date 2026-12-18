/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import lockfile from 'proper-lockfile';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getServeHost } from '@qwen-code/serve/host.js';
import type { ManagedLocalDatabaseConfig } from './managed-local-database.js';
import {
  computeRuntimeFileFingerprint,
  diagnoseManagedLocalStartupFailure,
  prepareManagedLocalStorageForStartup,
  recordManagedLocalStorageReady,
  type ManagedLocalStartupStorageResult,
  type ManagedLocalStorageDiagnosis,
  type ManagedLocalStorageMeta,
} from './managed-local-storage-doctor.js';

const MANAGED_LOCAL_GITIGNORE_CONTENT =
  '# Managed local private data — do not commit\n*\n';

function execGit(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', ...args],
      {
        env,
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          Object.assign(error, { stderr });
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export interface ManagedLocalState {
  schemaVersion: 1;
  installationId: string;
  publicToken: string;
  signingKey: string;
  harnessToken: string;
  brokerToken: string;
  writerBindingKey: string;
  runtimeCredentialKey: string;
  capabilityDigest: string;
  javaPort: number;
  harnessPort: number;
}

const HEX_SECRETS = [
  'publicToken',
  'signingKey',
  'harnessToken',
  'brokerToken',
  'writerBindingKey',
] as const;

export function validateManagedLocalState(value: unknown): ManagedLocalState {
  if (!value || typeof value !== 'object')
    throw new Error('Invalid local state');
  const state = value as Record<string, unknown>;
  if (
    state['schemaVersion'] !== 1 ||
    typeof state['installationId'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      state['installationId'],
    ) ||
    HEX_SECRETS.some(
      (key) =>
        typeof state[key] !== 'string' || !/^[0-9a-f]{64}$/u.test(state[key]),
    ) ||
    typeof state['runtimeCredentialKey'] !== 'string' ||
    !/^[A-Za-z0-9+/]{43}=$/u.test(state['runtimeCredentialKey']) ||
    typeof state['capabilityDigest'] !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/u.test(state['capabilityDigest']) ||
    ['javaPort', 'harnessPort'].some(
      (key) =>
        !Number.isInteger(state[key]) ||
        Number(state[key]) < 1 ||
        Number(state[key]) > 65535,
    ) ||
    new Set([state['javaPort'], state['harnessPort']]).size !== 2
  )
    throw new Error(
      'Invalid local state; restore the original state.json and data together.',
    );
  const { brokerPort: _legacyBrokerPort, ...current } =
    value as ManagedLocalState & { brokerPort?: unknown };
  return current;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Cannot allocate a local service port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

export interface OpenManagedLocalStateOptions {
  cliVersion?: string;
  serverJarPath?: string;
  runtimeFingerprint?: string;
  database?: ManagedLocalDatabaseConfig;
  redactedSecrets?: readonly string[];
}

export interface ManagedLocalStateHandle {
  directory: string;
  state: ManagedLocalState;
  storageBackup: ManagedLocalStartupStorageResult;
  ambientGitAncestors: readonly string[];
  markStartupReady(): Promise<ManagedLocalStorageMeta>;
  diagnoseJavaFailure(
    logPath: string,
    logStartOffset?: number,
    originalError?: string,
  ): Promise<ManagedLocalStorageDiagnosis | undefined>;
  release(): Promise<void>;
}

export function resolveManagedLocalDataDirectory(directory: string): string {
  if (
    directory === '~' ||
    directory.startsWith('~/') ||
    directory.startsWith('~\\')
  ) {
    const homeDir = os.homedir();
    if (homeDir) {
      const relativeSegments =
        directory === '~'
          ? []
          : directory
              .slice(2)
              .split(/[/\\]+/u)
              .filter(Boolean);
      return path.resolve(path.join(homeDir, ...relativeSegments));
    }
  }
  return path.resolve(directory);
}

async function canonicalizeBeforeCreate(requested: string): Promise<string> {
  const missingSegments: string[] = [];
  let cursor = requested;
  for (;;) {
    let info;
    try {
      info = await lstat(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return requested;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
      continue;
    }
    if (missingSegments.length === 0) {
      if (info.isSymbolicLink()) {
        throw new Error('Managed data directory cannot be a symbolic link.');
      }
      if (!info.isDirectory()) {
        throw new Error('Managed data directory must be a directory.');
      }
    }
    const canonicalPrefix = await realpath(cursor);
    return missingSegments.length === 0
      ? canonicalPrefix
      : path.join(canonicalPrefix, ...missingSegments.reverse());
  }
}

async function findGitAncestors(canonical: string): Promise<string[]> {
  const roots: string[] = [];
  for (let ancestor = canonical; ; ancestor = path.dirname(ancestor)) {
    try {
      await access(path.join(ancestor, '.git'));
      roots.push(ancestor);
    } catch {
      /* absent */
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
  }
  return roots;
}

async function resolveAllowedAmbientGitRoots(): Promise<string[]> {
  const rawHome = os.homedir();
  if (!rawHome) return [];
  let canonicalHome: string;
  try {
    canonicalHome = await realpath(rawHome);
  } catch {
    return [];
  }
  if (path.dirname(canonicalHome) === canonicalHome) {
    return [];
  }
  const allowed = [canonicalHome];
  const defaultHomeQwenDir = path.join(canonicalHome, '.qwen');
  try {
    const info = await lstat(defaultHomeQwenDir);
    if (!info.isSymbolicLink() && info.isDirectory()) {
      allowed.push(await realpath(defaultHomeQwenDir));
    }
  } catch {
    /* ~/.qwen absent or inaccessible */
  }
  return allowed;
}

async function isReservedDataRoot(canonical: string): Promise<boolean> {
  const rawHome = os.homedir();
  if (!rawHome) return false;
  let canonicalHome: string;
  try {
    canonicalHome = await realpath(rawHome);
  } catch {
    return false;
  }
  if (canonical === canonicalHome) return true;
  const defaultHomeQwenDir = path.join(canonicalHome, '.qwen');
  if (canonical === defaultHomeQwenDir) return true;
  try {
    return canonical === (await realpath(path.join(rawHome, '.qwen')));
  } catch {
    return false;
  }
}

type TrackedScope =
  | { kind: 'index'; headTracked: boolean }
  | { kind: 'HEAD'; indexMissing: boolean }
  | { kind: 'ref'; refName: string }
  | { kind: 'history' };

function trackedFilesError(
  canonical: string,
  gitRoot: string,
  gitPathSpec: string,
  scope: TrackedScope,
): string {
  const gitDir = path.join(gitRoot, '.git');
  const outsideHint = 'or use --managed-data-dir outside that repository.';
  const historyHint =
    'Removing current tracking does not erase reachable history; if the path was committed there, rewrite that history or choose a different data directory.';
  const removeFromIndex = `git -C "${gitRoot}" rm -r --cached -- "${gitPathSpec}"`;
  const commitRemoval = `git -C "${gitRoot}" commit -m "Untrack managed local data"`;
  if (scope.kind === 'ref') {
    return `Managed data directory "${canonical}" contains files tracked by "${gitDir}" in ${scope.refName}. Remove the path from that Git ref ${outsideHint}`;
  }
  if (scope.kind === 'history') {
    return `Managed data directory "${canonical}" contains files tracked by "${gitDir}" in reachable Git history. Remove the path from that history ${outsideHint}`;
  }
  if (scope.kind === 'HEAD') {
    if (scope.indexMissing) {
      return `Managed data directory "${canonical}" contains files tracked by "${gitDir}" in HEAD, but the Git index is missing. Restore the index (for example, git -C "${gitRoot}" reset) before removing the tracked path, ${outsideHint} ${historyHint}`;
    }
    return `Managed data directory "${canonical}" contains files tracked by "${gitDir}" in HEAD. Remove them from Git tracking and commit the removal (for example, ${commitRemoval}) ${outsideHint} ${historyHint}`;
  }
  if (scope.headTracked) {
    return `Managed data directory "${canonical}" contains files tracked by "${gitDir}". Remove them from Git tracking and commit the removal (for example, ${removeFromIndex} && ${commitRemoval}) ${outsideHint} ${historyHint}`;
  }
  return `Managed data directory "${canonical}" contains files tracked by "${gitDir}". Remove them from the Git index (for example, ${removeFromIndex}) ${outsideHint}`;
}

function unverifiedGitDataError(
  canonical: string,
  gitRoot: string,
  error: unknown,
): string {
  return `Managed data directory "${canonical}" is under "${path.join(gitRoot, '.git')}" and could not be verified as untracked (${error instanceof Error ? error.message : String(error)}). Use --managed-data-dir outside the repository.`;
}

async function assertUntrackedInGitAncestor(
  gitRoot: string,
  canonical: string,
): Promise<void> {
  // validateGitAncestors only passes strict ancestors discovered by
  // findGitAncestors.
  const relativePath = path.relative(gitRoot, canonical);
  const gitPathSpec = relativePath.split(path.sep).join('/');
  const parentOfGitRoot = path.dirname(gitRoot);
  const pathEnv = process.env['PATH'];
  const env: NodeJS.ProcessEnv = {
    ...(pathEnv ? { PATH: pathEnv } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1',
    LC_ALL: 'C',
    ...(parentOfGitRoot !== gitRoot
      ? { GIT_CEILING_DIRECTORIES: parentOfGitRoot }
      : {}),
  };
  let indexTracked = false;
  try {
    const stdout = await execGit(
      ['-C', gitRoot, 'ls-files', '-z', '--', gitPathSpec],
      env,
    );
    indexTracked = stdout.length > 0;
  } catch (error) {
    const execError = error as Omit<NodeJS.ErrnoException, 'code'> & {
      code?: number | string;
      stderr?: string;
    };
    if (execError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(
        trackedFilesError(canonical, gitRoot, gitPathSpec, {
          kind: 'index',
          headTracked: true,
        }),
      );
    }
    if (
      execError.code === 128 &&
      typeof execError.stderr === 'string' &&
      /not a git repository/iu.test(execError.stderr)
    ) {
      return;
    }
    if (execError.code === 'ENOENT') {
      try {
        const dotGit = await lstat(path.join(gitRoot, '.git'));
        if (dotGit.isDirectory() && !dotGit.isSymbolicLink()) {
          const indexMissing = await lstat(
            path.join(gitRoot, '.git', 'index'),
          ).then(
            () => false,
            (indexError: NodeJS.ErrnoException) => indexError.code === 'ENOENT',
          );
          const headMissing = await lstat(
            path.join(gitRoot, '.git', 'HEAD'),
          ).then(
            () => false,
            (headError: NodeJS.ErrnoException) => headError.code === 'ENOENT',
          );
          if (indexMissing && headMissing) return;
        }
      } catch {
        /* fall through to fail closed */
      }
    }
    throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
  }
  let headTracked = false;
  try {
    const headStdout = await execGit(
      [
        '-C',
        gitRoot,
        'ls-tree',
        '-r',
        '--name-only',
        '-z',
        'HEAD',
        '--',
        gitPathSpec,
      ],
      env,
    );
    headTracked = headStdout.length > 0;
  } catch (error) {
    const execError = error as Omit<NodeJS.ErrnoException, 'code'> & {
      code?: number | string;
      stderr?: string;
    };
    if (execError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(
        indexTracked
          ? trackedFilesError(canonical, gitRoot, gitPathSpec, {
              kind: 'index',
              headTracked: true,
            })
          : trackedFilesError(canonical, gitRoot, gitPathSpec, {
              kind: 'HEAD',
              indexMissing: false,
            }),
      );
    }
    if (
      execError.code === 128 &&
      typeof execError.stderr === 'string' &&
      /Not a valid object name HEAD|required a single commit/iu.test(
        execError.stderr,
      )
    ) {
      headTracked = false;
    } else {
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
  }
  if (indexTracked) {
    throw new Error(
      trackedFilesError(canonical, gitRoot, gitPathSpec, {
        kind: 'index',
        headTracked,
      }),
    );
  }
  if (headTracked) {
    let indexPath = path.join(gitRoot, '.git', 'index');
    try {
      const resolvedIndex = (
        await execGit(['-C', gitRoot, 'rev-parse', '--git-path', 'index'], env)
      ).trim();
      if (resolvedIndex) indexPath = path.resolve(gitRoot, resolvedIndex);
    } catch {
      /* fall back to the default .git/index path */
    }
    const indexMissing = await lstat(indexPath).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    throw new Error(
      trackedFilesError(canonical, gitRoot, gitPathSpec, {
        kind: 'HEAD',
        indexMissing,
      }),
    );
  }
  const assertObjectDoesNotTrack = async (
    objectName: string,
    label: string,
  ): Promise<void> => {
    let treeStdout: string;
    try {
      treeStdout = await execGit(
        [
          '-C',
          gitRoot,
          'ls-tree',
          '-r',
          '--name-only',
          '-z',
          objectName,
          '--',
          gitPathSpec,
        ],
        env,
      );
    } catch (error) {
      const execError = error as Omit<NodeJS.ErrnoException, 'code'> & {
        code?: number | string;
        stderr?: string;
      };
      if (execError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new Error(
          trackedFilesError(canonical, gitRoot, gitPathSpec, {
            kind: 'ref',
            refName: label,
          }),
        );
      }
      if (
        execError.code === 128 &&
        typeof execError.stderr === 'string' &&
        /not a tree object/iu.test(execError.stderr)
      ) {
        return;
      }
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
    if (treeStdout.length > 0) {
      throw new Error(
        trackedFilesError(canonical, gitRoot, gitPathSpec, {
          kind: 'ref',
          refName: label,
        }),
      );
    }
  };

  let refsStdout: string;
  try {
    refsStdout = await execGit(
      ['-C', gitRoot, 'for-each-ref', '--format=%(objectname)%00%(refname)'],
      env,
    );
  } catch (error) {
    throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
  }
  const checkedObjects = new Set<string>();
  for (const line of refsStdout.split(/\r?\n/u)) {
    if (!line) continue;
    const separator = line.indexOf('\0');
    if (separator <= 0) continue;
    const objectName = line.slice(0, separator);
    const refName = line.slice(separator + 1);
    if (checkedObjects.has(objectName)) continue;
    checkedObjects.add(objectName);
    await assertObjectDoesNotTrack(objectName, refName);
  }

  const pseudoRefObjects = new Set<string>();
  const pseudoRefCommits = new Set<string>();
  for (const pseudoRef of [
    'ORIG_HEAD',
    'FETCH_HEAD',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'REBASE_HEAD',
    'BISECT_HEAD',
    'AUTO_MERGE',
    'MERGE_AUTOSTASH',
    'BISECT_EXPECTED_REV',
    'NOTES_MERGE_PARTIAL',
  ]) {
    let gitPath: string;
    try {
      gitPath = (
        await execGit(
          ['-C', gitRoot, 'rev-parse', '--git-path', pseudoRef],
          env,
        )
      ).trim();
    } catch (error) {
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
    if (!gitPath) continue;
    let content: string;
    try {
      content = await readFile(path.resolve(gitRoot, gitPath), 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
    for (const line of content.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^([0-9a-f]{40,64})(?:\s|$)/iu.exec(trimmed);
      if (!match?.[1]) {
        throw new Error(
          unverifiedGitDataError(
            canonical,
            gitRoot,
            new Error(`Unrecognized ${pseudoRef} content`),
          ),
        );
      }
      if (!checkedObjects.has(match[1])) {
        checkedObjects.add(match[1]);
        await assertObjectDoesNotTrack(match[1], pseudoRef);
      }
      if (pseudoRefObjects.has(match[1])) continue;
      pseudoRefObjects.add(match[1]);
      let objectType: string;
      try {
        objectType = (
          await execGit(['-C', gitRoot, 'cat-file', '-t', match[1]], env)
        ).trim();
      } catch (error) {
        throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
      }
      if (objectType === 'commit') {
        pseudoRefCommits.add(match[1]);
      } else if (objectType === 'tag') {
        let dereferencedObject: string;
        try {
          dereferencedObject = (
            await execGit(
              ['-C', gitRoot, 'rev-parse', '--verify', `${match[1]}^{}`],
              env,
            )
          ).trim();
        } catch (error) {
          throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
        }
        let dereferencedType: string;
        try {
          dereferencedType = (
            await execGit(
              ['-C', gitRoot, 'cat-file', '-t', dereferencedObject],
              env,
            )
          ).trim();
        } catch (error) {
          throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
        }
        if (dereferencedType === 'commit') {
          pseudoRefCommits.add(dereferencedObject);
        }
      }
    }
  }

  let historyStdout: string;
  try {
    historyStdout = await execGit(
      [
        '-C',
        gitRoot,
        'rev-list',
        '--max-count=1',
        '--all',
        '--reflog',
        '--full-history',
        ...pseudoRefCommits,
        '--',
        gitPathSpec,
      ],
      env,
    );
  } catch (error) {
    throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
  }
  if (historyStdout.length > 0) {
    throw new Error(
      trackedFilesError(canonical, gitRoot, gitPathSpec, { kind: 'history' }),
    );
  }
}

async function validateGitAncestors(canonical: string): Promise<string[]> {
  if (canonical.split(/[\\/]+/u).some((segment) => segment === '.git')) {
    throw new Error(
      `Managed data directory "${canonical}" cannot be inside a .git metadata directory. Use --managed-data-dir outside the repository metadata.`,
    );
  }
  if (canonical.includes(path.delimiter)) {
    throw new Error(
      `Managed data directory "${canonical}" cannot contain "${path.delimiter}" because GIT_CEILING_DIRECTORIES uses it as the path list separator. Use a different --managed-data-dir.`,
    );
  }
  const gitAncestors = await findGitAncestors(canonical);
  if (await isReservedDataRoot(canonical)) {
    throw new Error(
      `Managed data directory "${canonical}" must be outside every Git worktree and cannot be the home or Qwen home directory itself. Use --managed-data-dir outside the project.`,
    );
  }
  if (gitAncestors.length === 0) {
    return [];
  }
  const allowedAmbientRoots = await resolveAllowedAmbientGitRoots();
  for (const gitRoot of gitAncestors) {
    const isAllowedContainer =
      canonical !== gitRoot &&
      allowedAmbientRoots.some((allowed) => allowed === gitRoot);
    if (!isAllowedContainer) {
      throw new Error(
        `Managed data directory "${canonical}" must be outside every Git worktree (found "${path.join(gitRoot, '.git')}"). Use --managed-data-dir outside the project.`,
      );
    }
  }
  for (const gitRoot of gitAncestors) {
    await assertUntrackedInGitAncestor(gitRoot, canonical);
  }
  return gitAncestors;
}

async function ensureManagedLocalGitignore(canonical: string): Promise<void> {
  const gitignorePath = path.join(canonical, '.gitignore');
  const expectedBytes = Buffer.byteLength(MANAGED_LOCAL_GITIGNORE_CONTENT);
  try {
    const metadata = await lstat(gitignorePath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error('Managed .gitignore must be a private regular file.');
    }
    if (metadata.size === expectedBytes) {
      const existing = await readFile(gitignorePath, 'utf8');
      if (existing === MANAGED_LOCAL_GITIGNORE_CONTENT) {
        await chmod(gitignorePath, 0o600);
        return;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const temporary = path.join(canonical, `.gitignore-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, MANAGED_LOCAL_GITIGNORE_CONTENT, {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, gitignorePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function openManagedLocalState(
  directory = path.join(Storage.getGlobalQwenDir(), 'managed-local'),
  options?: OpenManagedLocalStateOptions,
): Promise<ManagedLocalStateHandle> {
  const requested = resolveManagedLocalDataDirectory(directory);
  const preCreateCanonical = await canonicalizeBeforeCreate(requested);
  let ambientGitAncestors = await validateGitAncestors(preCreateCanonical);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  if ((await lstat(requested)).isSymbolicLink())
    throw new Error('Managed data directory cannot be a symbolic link.');
  const canonical = await realpath(requested);
  if (canonical !== preCreateCanonical) {
    ambientGitAncestors = await validateGitAncestors(canonical);
  }
  const existing = await readdir(canonical);
  if (
    existing.length &&
    !existing.includes('state.json') &&
    existing.some((entry) => entry !== '.launcher.lock')
  ) {
    throw new Error(
      'Managed data has no state.json; restore the original state and database together.',
    );
  }
  await chmod(canonical, 0o700);
  const release = await lockfile
    .lock(canonical, {
      realpath: true,
      retries: 0,
      stale: 120_000,
      lockfilePath: path.join(canonical, '.launcher.lock'),
    })
    .catch(() => {
      throw new Error(
        'Managed data directory is already in use; stop its launcher before retrying.',
      );
    });
  try {
    const file = path.join(canonical, 'state.json');
    let state: ManagedLocalState;
    const entries = await readdir(canonical);
    if (entries.includes('state.json')) {
      const metadata = await lstat(file);
      if (
        !metadata.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.size > 16 * 1024 ||
        (metadata.mode & 0o077) !== 0
      ) {
        throw new Error(
          'Managed state.json must be a private regular file (mode 0600).',
        );
      }
      state = validateManagedLocalState(
        JSON.parse(await readFile(file, 'utf8')),
      );
    } else {
      if (entries.some((name) => name !== '.launcher.lock')) {
        throw new Error(
          'Managed data has no state.json; restore the original state and database together.',
        );
      }
      const ports = new Set<number>();
      while (ports.size < 2) ports.add(await freePort());
      const [javaPort, harnessPort] = [...ports] as [number, number];
      const secret = () => randomBytes(32).toString('hex');
      state = {
        schemaVersion: 1,
        installationId: randomUUID(),
        publicToken: secret(),
        signingKey: secret(),
        harnessToken: secret(),
        brokerToken: secret(),
        writerBindingKey: secret(),
        runtimeCredentialKey: randomBytes(32).toString('base64'),
        capabilityDigest: `sha256:${secret()}`,
        javaPort,
        harnessPort,
      };
      const temporary = path.join(canonical, `state-${randomUUID()}.tmp`);
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
        mode: 0o600,
        flag: 'wx',
      });
      await rename(temporary, file);
    }
    if (ambientGitAncestors.length > 0) {
      await ensureManagedLocalGitignore(canonical);
    }
    const database = options?.database ?? { engine: 'h2' as const };
    const databaseTarget =
      database.engine === 'mysql' ? database.displayTarget : undefined;
    if (database.engine === 'h2' && canonical.includes(';')) {
      throw new Error(
        'Managed data directory path cannot contain ";" because it is embedded in the local H2 JDBC URL.',
      );
    }
    const cliVersion =
      options?.cliVersion ?? (await getServeHost().getVersion());
    const runtimeFingerprint =
      options?.runtimeFingerprint ??
      (await computeRuntimeFileFingerprint(options?.serverJarPath));
    const storageBackup = await prepareManagedLocalStorageForStartup(
      canonical,
      {
        cliVersion,
        runtimeFingerprint,
        databaseEngine: database.engine,
        databaseTarget,
      },
    );
    const subdirectories =
      database.engine === 'mysql'
        ? ['runtime', 'worker-home', 'harness', 'workspaces', 'legacy', 'logs']
        : [
            'database',
            'runtime',
            'worker-home',
            'harness',
            'workspaces',
            'legacy',
            'logs',
          ];
    for (const child of subdirectories) {
      const target = path.join(canonical, child);
      await mkdir(target, { recursive: true, mode: 0o700 });
      const metadata = await lstat(target);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error(`Managed ${child} must be a private directory.`);
      }
      await chmod(target, 0o700);
    }
    return {
      directory: canonical,
      state,
      storageBackup,
      ambientGitAncestors,
      markStartupReady: () =>
        recordManagedLocalStorageReady(canonical, {
          cliVersion,
          runtimeFingerprint,
          databaseEngine: database.engine,
          databaseTarget,
          backupPath: storageBackup.backupPath,
          backupCreatedAt: storageBackup.backupCreatedAt,
          backupReason: storageBackup.backupReason,
        }),
      diagnoseJavaFailure: (
        logPath: string,
        logStartOffset?: number,
        originalError?: string,
      ) =>
        diagnoseManagedLocalStartupFailure({
          dataDirectory: canonical,
          logPath,
          logStartOffset,
          backupPath:
            storageBackup.backupPath ?? storageBackup.latestBackupPath,
          originalError,
          databaseEngine: database.engine,
          databaseTarget,
          redactedSecrets: options?.redactedSecrets,
        }),
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
