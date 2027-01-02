/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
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
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getServeHost } from './host.js';
import type { ManagedLocalDatabaseConfig } from './managed-local-database.js';
import {
  isBundledGatewayOrigin,
  matchesBundledOrigin,
  type ManagedLocalPersonalWorker,
} from './managed-local-personal-worker.js';
import {
  archiveAndResetManagedLocalDatabase,
  computeRuntimeFileFingerprint,
  diagnoseManagedLocalStartupFailure,
  prepareManagedLocalStorageForStartup,
  recordManagedLocalStorageReady,
  type ArchiveAndResetManagedLocalDatabaseResult,
  type ManagedLocalStartupStorageResult,
  type ManagedLocalStorageDiagnosis,
  type ManagedLocalStorageMeta,
} from './managed-local-storage-doctor.js';

const MANAGED_LOCAL_GITIGNORE_CONTENT =
  '# Managed local private data — do not commit\n*\n';
const GIT_COMMAND_TIMEOUT_MS = 5_000;
const PSEUDO_REFS = [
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
] as const;

function execGit(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', ...args],
      {
        env,
        timeout: GIT_COMMAND_TIMEOUT_MS,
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

// execFile caps stdout at maxBuffer, which a busy repository's ref listing can
// exceed; collect the streamed output instead so ref count never fails startup.
function execGitLargeOutput(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, GIT_COMMAND_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= 64 * 1024) return;
      const bounded = chunk.subarray(0, 64 * 1024 - stderrBytes);
      stderr.push(bounded);
      stderrBytes += bounded.length;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      const stderrText = Buffer.concat(stderr).toString('utf8');
      const reason = timedOut
        ? 'timed out'
        : signal
          ? `killed by ${signal}`
          : `exited with code ${code}`;
      reject(
        Object.assign(
          new Error(
            `git ${args.join(' ')} ${reason}${stderrText ? `: ${stderrText.trim()}` : ''}`,
          ),
          { code, stderr: stderrText },
        ),
      );
    });
  });
}

interface GitExecFailure {
  maxBufferExceeded: boolean;
  enoent: boolean;
  exitCode: number | undefined;
  stderr: string;
}

function classifyGitExecError(error: unknown): GitExecFailure {
  const candidate = error as
    | (NodeJS.ErrnoException & { stderr?: unknown })
    | undefined;
  return {
    maxBufferExceeded: candidate?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    enoent: candidate?.code === 'ENOENT',
    exitCode: typeof candidate?.code === 'number' ? candidate.code : undefined,
    stderr: typeof candidate?.stderr === 'string' ? candidate.stderr : '',
  };
}

function gitStderrMatches(failure: GitExecFailure, pattern: RegExp): boolean {
  return failure.exitCode === 128 && pattern.test(failure.stderr);
}

interface GitRefEntry {
  objectType: string;
  targetType: string;
  objectName: string;
  targetName: string;
  refName: string;
}

function parseGitRefEntries(stdout: string): GitRefEntry[] {
  const entries: GitRefEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine) continue;
    const fields = rawLine.split('\0');
    if (fields.length !== 5) continue;
    const [objectType, targetType, objectName, targetName, refName] = fields;
    if (!objectType || !objectName || !refName) continue;
    entries.push({ objectType, targetType, objectName, targetName, refName });
  }
  return entries;
}

export const localUsername = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u);

const localUser = z.strictObject({
  actorId: z.uuidv4(),
  username: localUsername,
  role: z.enum(['ADMIN', 'MEMBER']),
  enabled: z.boolean(),
  passwordDigest: z
    .strictObject({
      algorithm: z.literal('scrypt-v1'),
      salt: z.string().regex(/^[0-9a-f]{32}$/u),
      hash: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .optional(),
});

const localTeam = z
  .strictObject({
    adminActorId: z.uuidv4(),
    users: z.array(localUser),
  })
  .refine(
    ({ adminActorId, users }) =>
      new Set(users.map((user) => user.actorId)).size === users.length &&
      new Set(users.map((user) => user.username)).size === users.length &&
      users.some(
        (user) =>
          user.actorId === adminActorId &&
          user.role === 'ADMIN' &&
          user.enabled,
      ),
  );

type LocalIdentity =
  | { schemaVersion: 1; team?: never }
  | { schemaVersion: 2; team: z.infer<typeof localTeam> };

function initialIdentity(team: boolean): LocalIdentity {
  if (!team) return { schemaVersion: 1 };
  const actorId = randomUUID();
  return {
    schemaVersion: 2,
    team: {
      adminActorId: actorId,
      users: [{ actorId, username: 'admin', role: 'ADMIN', enabled: true }],
    },
  };
}

const gatewayPort = z.number().int().min(1024).max(65535);
const gatewayPorts = z
  .object({
    publicPort: gatewayPort,
    providerPort: gatewayPort,
    proxyPort: gatewayPort,
  })
  .partial()
  .strict();
const gatewayOrigin = z.string().refine(isBundledGatewayOrigin);
const bundledGateway = z
  .object({
    origin: gatewayOrigin,
    previousOrigin: gatewayOrigin.optional(),
  })
  .strict();

export type ManagedLocalState = LocalIdentity & {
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
  internalPort?: number;
  workerGatewayPorts?: z.infer<typeof gatewayPorts>;
  bundledGateway?: z.infer<typeof bundledGateway>;
  // Persisted so a restart from an environment without the variable cannot
  // silently re-enable components the profile forbids.
  securityProfile?: 'trusted-local';
};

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
  const parsedGatewayPorts =
    state['workerGatewayPorts'] === undefined
      ? undefined
      : gatewayPorts.safeParse(state['workerGatewayPorts']);
  const gatewayPortValues =
    parsedGatewayPorts?.success === true
      ? Object.values(parsedGatewayPorts.data).filter(
          (port): port is number => port !== undefined,
        )
      : [];
  const basePorts = [
    state['javaPort'],
    state['harnessPort'],
    ...(state['internalPort'] !== undefined ? [state['internalPort']] : []),
  ];
  if (
    !(
      (state['schemaVersion'] === 1 && state['team'] === undefined) ||
      (state['schemaVersion'] === 2 &&
        localTeam.safeParse(state['team']).success)
    ) ||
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
    (parsedGatewayPorts !== undefined && !parsedGatewayPorts.success) ||
    (state['bundledGateway'] !== undefined &&
      !bundledGateway.safeParse(state['bundledGateway']).success) ||
    (state['securityProfile'] !== undefined &&
      state['securityProfile'] !== 'trusted-local') ||
    ['javaPort', 'harnessPort'].some(
      (key) =>
        !Number.isInteger(state[key]) ||
        Number(state[key]) < 1 ||
        Number(state[key]) > 65535,
    ) ||
    new Set([state['javaPort'], state['harnessPort']]).size !== 2 ||
    (state['internalPort'] !== undefined &&
      (!Number.isInteger(state['internalPort']) ||
        Number(state['internalPort']) < 1 ||
        Number(state['internalPort']) > 65535)) ||
    new Set([...basePorts, ...gatewayPortValues]).size !==
      basePorts.length + gatewayPortValues.length
  )
    throw new Error(
      'Invalid local state; restore the original state.json and data together.',
    );
  const { brokerPort: _legacyBrokerPort, ...current } =
    value as ManagedLocalState & { brokerPort?: unknown };
  return current;
}

function positivePorts(ports: Iterable<number | undefined>): Set<number> {
  const result = new Set<number>();
  for (const port of ports) {
    if (port !== undefined && port > 0) result.add(port);
  }
  return result;
}

const MAX_PORT_ALLOCATION_ATTEMPTS = 64;

async function bindEphemeralLoopbackPort(preferred: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(preferred, '127.0.0.1', () => {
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

async function freePort(preferred = 0): Promise<number> {
  if (preferred > 0) {
    try {
      const port = await bindEphemeralLoopbackPort(preferred);
      if (port >= 1024) return port;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
    }
  }
  // The persisted schema only accepts 1024-65535; retry iteratively with a
  // bounded cap so a misconfigured ephemeral range fails fast instead of OOM.
  for (let attempt = 0; attempt < MAX_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
    const port = await bindEphemeralLoopbackPort(0);
    if (port >= 1024) return port;
  }
  throw new Error('Cannot allocate a non-privileged local service port');
}

async function allocateUniquePort(
  taken: ReadonlySet<number>,
  preferred = 0,
): Promise<number> {
  let port = await freePort(
    preferred > 0 && !taken.has(preferred) ? preferred : 0,
  );
  for (let attempt = 0; attempt < MAX_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
    if (!taken.has(port)) return port;
    port = await freePort();
  }
  throw new Error('Cannot allocate distinct local service ports');
}

function assertLocalMode(state: ManagedLocalState, team = false): void {
  if ((state.schemaVersion === 2) !== team) {
    throw new Error(
      'Managed directory mode mismatch. Use --team only with a team directory or choose a fresh --managed-data-dir.',
    );
  }
}

export interface OpenManagedLocalStateOptions {
  team?: boolean;
  cliVersion?: string;
  serverJarPath?: string;
  runtimeFingerprint?: string;
  requireInternalPort?: boolean;
  gatewayPorts?: Required<NonNullable<ManagedLocalState['workerGatewayPorts']>>;
  frontDoorPort?: number;
  securityProfile?: 'trusted-local';
  database?: ManagedLocalDatabaseConfig;
  redactedSecrets?: readonly string[];
}

export interface ManagedLocalStateHandle {
  directory: string;
  state: ManagedLocalState;
  syncBundledGateway(
    origin: string,
    worker: Pick<
      ManagedLocalPersonalWorker,
      'repointBundledGateway' | 'readPairingIdentity'
    >,
    ownsPairing?: (nodeId: string) => Promise<boolean>,
  ): Promise<void>;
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

export function resolveManagedLocalStateDirectory(
  directory?: string,
  team = false,
): string {
  return resolveManagedLocalDataDirectory(
    directory ??
      path.join(
        Storage.getGlobalQwenDir(),
        team ? 'managed-local-team' : 'managed-local',
      ),
  );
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

export async function canonicalizeManagedLocalDataDirectory(
  requested: string,
): Promise<string> {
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
    if (
      missingSegments.length > 0 &&
      !(await lstat(canonicalPrefix)).isDirectory()
    ) {
      throw new Error('Managed data directory must be a directory.');
    }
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
    const failure = classifyGitExecError(error);
    if (failure.maxBufferExceeded) {
      indexTracked = true;
    } else if (gitStderrMatches(failure, /not a git repository/iu)) {
      return;
    } else {
      if (failure.enoent) {
        try {
          const dotGit = await lstat(path.join(gitRoot, '.git'));
          if (dotGit.isDirectory() && !dotGit.isSymbolicLink()) {
            const indexMissing = await lstat(
              path.join(gitRoot, '.git', 'index'),
            ).then(
              () => false,
              (indexError: NodeJS.ErrnoException) =>
                indexError.code === 'ENOENT',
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
  }

  const probeHeadTracked = async (): Promise<boolean> => {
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
      return headStdout.length > 0;
    } catch (error) {
      const failure = classifyGitExecError(error);
      if (failure.maxBufferExceeded) return true;
      if (
        gitStderrMatches(
          failure,
          /Not a valid object name HEAD|required a single commit/iu,
        )
      ) {
        return false;
      }
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
  };

  if (indexTracked) {
    throw new Error(
      trackedFilesError(canonical, gitRoot, gitPathSpec, {
        kind: 'index',
        headTracked: await probeHeadTracked(),
      }),
    );
  }

  let absoluteGitDir: string;
  try {
    absoluteGitDir = (
      await execGit(['-C', gitRoot, 'rev-parse', '--absolute-git-dir'], env)
    ).trim();
  } catch (error) {
    throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
  }
  if (!absoluteGitDir) {
    throw new Error(
      unverifiedGitDataError(
        canonical,
        gitRoot,
        new Error('git rev-parse --absolute-git-dir returned no path'),
      ),
    );
  }
  const gitDirPath = path.resolve(gitRoot, absoluteGitDir);

  const lsTreeTracksPath = async (objectName: string): Promise<boolean> => {
    try {
      const treeStdout = await execGit(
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
      return treeStdout.length > 0;
    } catch (error) {
      const failure = classifyGitExecError(error);
      if (failure.maxBufferExceeded) return true;
      if (gitStderrMatches(failure, /not a tree object/iu)) {
        return false;
      }
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
  };

  const objectType = async (
    objectName: string,
    label: string,
  ): Promise<string> => {
    let type: string;
    try {
      type = (
        await execGit(['-C', gitRoot, 'cat-file', '-t', objectName], env)
      ).trim();
    } catch (error) {
      throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
    }
    if (!type) {
      throw new Error(
        unverifiedGitDataError(
          canonical,
          gitRoot,
          new Error(`Unable to classify ${label} object ${objectName}`),
        ),
      );
    }
    return type;
  };

  const resolvedPseudoObjects = new Set<string>();
  const pseudoRefCommits = new Set<string>();
  const pseudoCommitTips: Array<{ objectName: string; label: string }> = [];
  const treePseudoRefTargets: Array<{ objectName: string; label: string }> = [];
  for (const pseudoRef of PSEUDO_REFS) {
    let content: string;
    try {
      content = await readFile(path.join(gitDirPath, pseudoRef), 'utf8');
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
      const objectName = match[1];
      if (resolvedPseudoObjects.has(objectName)) continue;
      resolvedPseudoObjects.add(objectName);
      let resolvedType = await objectType(objectName, pseudoRef);
      let resolvedObject = objectName;
      if (resolvedType === 'tag') {
        try {
          resolvedObject = (
            await execGit(
              ['-C', gitRoot, 'rev-parse', '--verify', `${objectName}^{}`],
              env,
            )
          ).trim();
        } catch (error) {
          throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
        }
        if (!resolvedObject) {
          throw new Error(
            unverifiedGitDataError(
              canonical,
              gitRoot,
              new Error(`Unable to peel ${pseudoRef} tag ${objectName}`),
            ),
          );
        }
        resolvedType = await objectType(resolvedObject, pseudoRef);
      }
      if (resolvedType === 'commit') {
        pseudoRefCommits.add(resolvedObject);
        pseudoCommitTips.push({ objectName: resolvedObject, label: pseudoRef });
      } else if (resolvedType === 'tree') {
        treePseudoRefTargets.push({
          objectName: resolvedObject,
          label: pseudoRef,
        });
      } else if (resolvedType !== 'blob') {
        throw new Error(
          unverifiedGitDataError(
            canonical,
            gitRoot,
            new Error(`Unsupported ${pseudoRef} object type ${resolvedType}`),
          ),
        );
      }
    }
  }

  let refsStdout: string;
  try {
    refsStdout = await execGitLargeOutput(
      [
        '-C',
        gitRoot,
        'for-each-ref',
        '--format=%(objecttype)%00%(*objecttype)%00%(objectname)%00%(*objectname)%00%(refname)',
      ],
      env,
    );
  } catch (error) {
    throw new Error(unverifiedGitDataError(canonical, gitRoot, error));
  }
  const refs = parseGitRefEntries(refsStdout);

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
  const throwRefTracked = (refName: string): never => {
    throw new Error(
      trackedFilesError(canonical, gitRoot, gitPathSpec, {
        kind: 'ref',
        refName,
      }),
    );
  };
  const checkedObjects = new Set<string>();
  if (historyStdout.length > 0) {
    if (await probeHeadTracked()) {
      const indexMissing = await lstat(path.join(gitDirPath, 'index')).then(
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
    for (const ref of refs) {
      const targetObject = ref.targetName || ref.objectName;
      if (checkedObjects.has(targetObject)) continue;
      checkedObjects.add(targetObject);
      if (await lsTreeTracksPath(targetObject)) {
        throwRefTracked(ref.refName);
      }
    }
    for (const tip of [...pseudoCommitTips, ...treePseudoRefTargets]) {
      if (checkedObjects.has(tip.objectName)) continue;
      checkedObjects.add(tip.objectName);
      if (await lsTreeTracksPath(tip.objectName)) {
        throwRefTracked(tip.label);
      }
    }
    throw new Error(
      trackedFilesError(canonical, gitRoot, gitPathSpec, { kind: 'history' }),
    );
  }

  for (const ref of refs) {
    const effectiveType = ref.targetType || ref.objectType;
    if (effectiveType === 'commit' || effectiveType === 'blob') continue;
    const targetObject = ref.targetName || ref.objectName;
    if (checkedObjects.has(targetObject)) continue;
    checkedObjects.add(targetObject);
    if (await lsTreeTracksPath(targetObject)) {
      throwRefTracked(ref.refName);
    }
  }
  for (const target of treePseudoRefTargets) {
    if (checkedObjects.has(target.objectName)) continue;
    checkedObjects.add(target.objectName);
    if (await lsTreeTracksPath(target.objectName)) {
      throwRefTracked(target.label);
    }
  }
}

function assertManagedLocalGitPathShape(canonical: string): void {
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
}

async function validateGitAncestors(canonical: string): Promise<string[]> {
  assertManagedLocalGitPathShape(canonical);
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

function assertValidH2DataPath(canonical: string): void {
  if (canonical.includes(';')) {
    throw new Error(
      'Managed data directory path cannot contain ";" because it is embedded in the local H2 JDBC URL.',
    );
  }
}

function assertManagedLocalH2EdgeWhitespace(canonical: string): void {
  if (canonical.trim() !== canonical) {
    throw new Error(
      `Managed data directory "${canonical}" must not have leading or trailing whitespace.`,
    );
  }
}

export function assertManagedLocalH2PathShape(canonical: string): void {
  assertManagedLocalGitPathShape(canonical);
  assertManagedLocalH2EdgeWhitespace(canonical);
  assertValidH2DataPath(canonical);
}

export async function validateManagedLocalH2RestorePath(
  canonical: string,
): Promise<void> {
  assertManagedLocalH2EdgeWhitespace(canonical);
  // Stricter than startup: ambient Git roots have no launcher-written .gitignore here.
  if ((await validateGitAncestors(canonical)).length > 0) {
    throw new Error(
      `Managed data directory "${canonical}" must be outside every Git worktree. Use a directory outside the project.`,
    );
  }
  assertValidH2DataPath(canonical);
}

export async function validateManagedLocalH2RestoreTarget(
  canonical: string,
): Promise<void> {
  await validateManagedLocalH2RestorePath(canonical);
  await chmod(canonical, 0o700);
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

const MAX_STATE_BYTES = 16 * 1024;

async function writeState(directory: string, state: ManagedLocalState) {
  const data = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(data) > MAX_STATE_BYTES) throw new Error('state_full');
  const temporary = path.join(directory, `state-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path.join(directory, 'state.json'));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

const teamLocks = new WeakMap<
  ManagedLocalState,
  { directory: string; pending: Promise<void> }
>();

export async function updateTeamUsers<T>(
  directory: string,
  state: ManagedLocalState,
  mutate: (users: Array<z.infer<typeof localUser>>) => Promise<T>,
): Promise<T> {
  const lock = teamLocks.get(state);
  const team = state.team;
  if (!team || lock?.directory !== directory) throw new Error('forbidden');
  const result = lock.pending.then(async () => {
    const users = team.users.map((user) => ({ ...user }));
    const value = await mutate(users);
    const current = await readValidatedManagedLocalStateFile(directory);
    if (!isDeepStrictEqual(current, state)) throw new Error('conflict');
    const next = validateManagedLocalState({
      ...state,
      team: { ...team, users },
    });
    await writeState(directory, next);
    team.users = users;
    return value;
  });
  lock.pending = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function readValidatedManagedLocalStateFile(
  canonical: string,
): Promise<ManagedLocalState> {
  const file = path.join(canonical, 'state.json');
  const metadata = await lstat(file);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size > MAX_STATE_BYTES ||
    (metadata.mode & 0o077) !== 0
  ) {
    throw new Error(
      'Managed state.json must be a private regular file (mode 0600).',
    );
  }
  return validateManagedLocalState(JSON.parse(await readFile(file, 'utf8')));
}

export async function readManagedLocalStateFile(
  directory = path.join(Storage.getGlobalQwenDir(), 'managed-local'),
): Promise<ManagedLocalState | undefined> {
  const resolved = resolveManagedLocalDataDirectory(directory);
  try {
    return await readValidatedManagedLocalStateFile(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export interface ResetManagedLocalStorageResult
  extends ArchiveAndResetManagedLocalDatabaseResult {
  directory: string;
}

export async function resetManagedLocalStorageBeforeStartup(
  directory = path.join(Storage.getGlobalQwenDir(), 'managed-local'),
  options?: { reasonNote?: string; now?: () => Date },
): Promise<ResetManagedLocalStorageResult> {
  const requested = resolveManagedLocalDataDirectory(directory);
  const preCreateCanonical =
    await canonicalizeManagedLocalDataDirectory(requested);
  await validateGitAncestors(preCreateCanonical);
  let requestedStats;
  try {
    requestedStats = await lstat(requested);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        directory: preCreateCanonical,
        archivePath: undefined,
        archivedFiles: [],
        databaseReset: false,
        workspacesReset: false,
      };
    }
    throw error;
  }
  if (requestedStats.isSymbolicLink()) {
    throw new Error('Managed data directory cannot be a symbolic link.');
  }
  if (!requestedStats.isDirectory()) {
    throw new Error('Managed data directory must be a private directory.');
  }
  const canonical = await realpath(requested);
  if (canonical !== preCreateCanonical) {
    await validateGitAncestors(canonical);
  }
  const existing = await readdir(canonical);
  if (existing.length === 0) {
    return {
      directory: canonical,
      archivePath: undefined,
      archivedFiles: [],
      databaseReset: false,
      workspacesReset: false,
    };
  }
  const hasStateFile = existing.includes('state.json');
  const hasNonLockEntries = existing.some(
    (entry) => entry !== '.launcher.lock',
  );
  if (hasNonLockEntries && !hasStateFile) {
    throw new Error(
      'Managed data has no state.json; restore the original state and database together.',
    );
  }
  const result = await archiveAndResetManagedLocalDatabase(canonical, {
    reasonNote:
      options?.reasonNote ?? 'Explicit --reset-local-storage archive and reset',
    now: options?.now,
    ...(hasStateFile
      ? {
          validateStateBeforeReset: async (dir: string) => {
            const state = await readValidatedManagedLocalStateFile(dir);
            assertLocalMode(state);
            return state;
          },
        }
      : {}),
  });
  return {
    directory: canonical,
    ...result,
  };
}

async function resolveOwnedOriginToRepoint(
  worker: Pick<ManagedLocalPersonalWorker, 'readPairingIdentity'>,
  fromOrigin: string,
  ownsPairing?: (nodeId: string) => Promise<boolean>,
): Promise<string | undefined> {
  const pairing = await worker.readPairingIdentity();
  if (!pairing) return undefined;
  let paired: URL;
  try {
    paired = new URL(pairing.serverUrl);
  } catch {
    return undefined;
  }
  if (paired.href !== `${paired.origin}/`) return undefined;
  if (!isBundledGatewayOrigin(paired.origin)) return undefined;
  const matches = ownsPairing
    ? matchesBundledOrigin(paired, new URL(fromOrigin))
    : paired.origin === fromOrigin;
  if (!matches) return undefined;
  if (ownsPairing && !(await ownsPairing(pairing.nodeId))) return undefined;
  return paired.origin;
}

async function readStaleBundledPairing(
  worker: Pick<ManagedLocalPersonalWorker, 'readPairingIdentity'>,
  activeOrigin: string,
  ownsPairing?: (nodeId: string) => Promise<boolean>,
): Promise<string | undefined> {
  // An unrecorded loopback port can belong to an independent gateway.
  if (!ownsPairing) return undefined;
  const pairing = await worker.readPairingIdentity();
  if (!pairing) return undefined;
  let paired: URL;
  try {
    paired = new URL(pairing.serverUrl);
  } catch {
    return undefined;
  }
  const active = new URL(activeOrigin);
  const pairedHost = paired.hostname.toLowerCase();
  const activeHost = active.hostname.toLowerCase();
  const hostAllowed =
    pairedHost === activeHost ||
    (pairedHost === 'localhost' &&
      (activeHost === '127.0.0.1' || activeHost === '[::1]')) ||
    (activeHost === 'localhost' &&
      (pairedHost === '127.0.0.1' || pairedHost === '[::1]'));
  if (
    !hostAllowed ||
    paired.href !== `${paired.origin}/` ||
    !isBundledGatewayOrigin(paired.origin) ||
    (paired.port || '80') === (active.port || '80')
  ) {
    return undefined;
  }
  return (await ownsPairing(pairing.nodeId)) ? paired.origin : undefined;
}

export async function openManagedLocalState(
  directory?: string,
  options?: OpenManagedLocalStateOptions,
): Promise<ManagedLocalStateHandle> {
  const requested = resolveManagedLocalStateDirectory(directory, options?.team);
  const preCreateCanonical =
    await canonicalizeManagedLocalDataDirectory(requested);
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
    let state: ManagedLocalState;
    const entries = await readdir(canonical);
    if (entries.includes('state.json')) {
      state = await readValidatedManagedLocalStateFile(canonical);
      assertLocalMode(state, options?.team);
      if (options?.requireInternalPort && state.internalPort === undefined) {
        const occupied = positivePorts([
          state.javaPort,
          state.harnessPort,
          options?.frontDoorPort,
          ...Object.values(state.workerGatewayPorts ?? {}),
          ...Object.values(options?.gatewayPorts ?? {}),
        ]);
        const internalPort = await allocateUniquePort(occupied);
        state = { ...state, internalPort };
        await writeState(canonical, state);
      }
    } else {
      if (entries.some((name) => name !== '.launcher.lock')) {
        throw new Error(
          'Managed data has no state.json; restore the original state and database together.',
        );
      }
      const excluded = positivePorts([
        options?.frontDoorPort,
        ...Object.values(options?.gatewayPorts ?? {}),
      ]);
      const ports: number[] = [];
      const neededPorts = options?.requireInternalPort ? 3 : 2;
      while (ports.length < neededPorts) {
        const port = await allocateUniquePort(excluded);
        excluded.add(port);
        ports.push(port);
      }
      const [javaPort, harnessPort, internalPort] = ports as [
        number,
        number,
        number | undefined,
      ];
      const secret = () => randomBytes(32).toString('hex');
      state = {
        ...initialIdentity(options?.team ?? false),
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
        ...(internalPort !== undefined ? { internalPort } : {}),
      };
      await writeState(canonical, state);
    }
    const requestedGatewayPorts = options?.gatewayPorts;
    if (
      requestedGatewayPorts &&
      Object.values(requestedGatewayPorts).includes(0)
    ) {
      const keys = ['publicPort', 'providerPort', 'proxyPort'] as const;
      const ports = { ...state.workerGatewayPorts };
      const reserved = positivePorts([
        state.javaPort,
        state.harnessPort,
        state.internalPort,
        options.frontDoorPort,
        ...Object.values(requestedGatewayPorts),
        ...keys
          .filter((key) => requestedGatewayPorts[key] > 0)
          .map((key) => ports[key]),
      ]);
      let changed = false;
      for (const key of keys) {
        if (requestedGatewayPorts[key]) continue;
        const previous = ports[key];
        const taken = new Set(reserved);
        for (const other of keys) {
          const sibling = ports[other];
          if (other !== key && sibling !== undefined) taken.add(sibling);
        }
        const port = await allocateUniquePort(taken, previous ?? 0);
        reserved.add(port);
        if (port !== previous) changed = true;
        ports[key] = port;
      }
      if (changed) {
        state = { ...state, workerGatewayPorts: ports };
        await writeState(canonical, state);
      }
    }
    if (
      options?.securityProfile === 'trusted-local' &&
      state.securityProfile !== 'trusted-local'
    ) {
      state = { ...state, securityProfile: 'trusted-local' };
      await writeState(canonical, state);
    }
    if (ambientGitAncestors.length > 0) {
      await ensureManagedLocalGitignore(canonical);
    }
    const database = options?.database ?? { engine: 'h2' as const };
    const databaseTarget =
      database.engine === 'mysql' ? database.displayTarget : undefined;
    if (database.engine === 'h2') {
      assertValidH2DataPath(canonical);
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
    if (state.team) {
      teamLocks.set(state, {
        directory: canonical,
        pending: Promise.resolve(),
      });
    }
    let closing: Promise<void> | undefined;
    return {
      directory: canonical,
      state,
      async syncBundledGateway(origin, worker, ownsPairing) {
        gatewayOrigin.parse(origin);
        const last = state.bundledGateway;
        if (last?.origin === origin && !last.previousOrigin) return;
        let currentPrevious: string | undefined =
          last?.previousOrigin ??
          (last?.origin && last.origin !== origin ? last.origin : undefined);
        try {
          // Resolve the single source origin on disk and repoint it directly to
          // `origin` in one hop (never rewriting config.json to a dead
          // intermediate last.origin).
          let staleOrigin: string | undefined;
          let alreadyAtTarget = false;
          if (last?.previousOrigin) {
            const pendingOrigin = await resolveOwnedOriginToRepoint(
              worker,
              last.previousOrigin,
              ownsPairing,
            );
            if (pendingOrigin) {
              currentPrevious = pendingOrigin;
              if (pendingOrigin === origin) {
                alreadyAtTarget = true;
              } else {
                staleOrigin = pendingOrigin;
              }
            } else if (last.origin !== origin) {
              // Config did not match last.previousOrigin; prefer last.origin
              // as fallback if looking up last.origin fails in ownsPairing.
              currentPrevious = last.origin;
            }
          }
          if (!alreadyAtTarget && !staleOrigin) {
            if (last === undefined) {
              staleOrigin = await readStaleBundledPairing(
                worker,
                origin,
                ownsPairing,
              );
            } else if (last.origin !== origin) {
              const matchedOrigin = await resolveOwnedOriginToRepoint(
                worker,
                last.origin,
                ownsPairing,
              );
              if (matchedOrigin === origin) {
                alreadyAtTarget = true;
              } else {
                staleOrigin =
                  matchedOrigin ??
                  (await readStaleBundledPairing(worker, origin, ownsPairing));
              }
            } else if (last.previousOrigin) {
              staleOrigin = await readStaleBundledPairing(
                worker,
                origin,
                ownsPairing,
              );
            }
            if (staleOrigin) currentPrevious = staleOrigin;
          }
          if (staleOrigin && staleOrigin !== origin) {
            const pendingState = { origin, previousOrigin: staleOrigin };
            await writeState(canonical, {
              ...state,
              bundledGateway: pendingState,
            });
            state.bundledGateway = pendingState;
            await worker.repointBundledGateway(staleOrigin, origin);
          }
        } catch (error) {
          // Keep the accurate unmigrated previousOrigin alongside the new
          // active origin so both stay protected in inactiveOrigins and
          // recovery converges on retry. Leave legacy undefined state unset so
          // a repaired config still triggers legacy discovery.
          if (
            currentPrevious &&
            currentPrevious !== origin &&
            (state.bundledGateway?.origin !== origin ||
              state.bundledGateway?.previousOrigin !== currentPrevious)
          ) {
            const nextBundled = { origin, previousOrigin: currentPrevious };
            await writeState(canonical, {
              ...state,
              bundledGateway: nextBundled,
            });
            state.bundledGateway = nextBundled;
          }
          throw error;
        }
        await writeState(canonical, { ...state, bundledGateway: { origin } });
        state.bundledGateway = { origin };
      },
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
          team: state.schemaVersion === 2,
          logPath,
          logStartOffset,
          runtimeFingerprint,
          backupPath:
            storageBackup.backupPath ?? storageBackup.latestBackupPath,
          originalError,
          databaseEngine: database.engine,
          databaseTarget,
          redactedSecrets: options?.redactedSecrets,
        }),
      release() {
        if (closing) return closing;
        const lock = teamLocks.get(state);
        teamLocks.delete(state);
        closing = lock ? lock.pending.then(() => release()) : release();
        return closing;
      },
    };
  } catch (error) {
    await release();
    throw error;
  }
}
