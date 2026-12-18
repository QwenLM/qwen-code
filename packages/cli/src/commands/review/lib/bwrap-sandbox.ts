/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight Linux bubblewrap (`bwrap`) backend for `/review`
 * `trusted-shared-kernel` executions.
 *
 * Unlike `packages/core/src/sandbox/bwrap-execution.ts` (which uses
 * `--ro-bind / /` and therefore leaves `$HOME/.ssh`, `$HOME/.qwen`, and
 * `<repo>/.git` readable), this backend constructs a minimal empty tmpfs root
 * (`--tmpfs /` ... `--remount-ro /`) and bind-mounts ONLY:
 *
 * 1. Host system runtime directories (`/usr`, `/bin`, `/sbin`, `/lib`,
 *    `/lib64`) plus a minimal `/etc` subset (DNS, TLS trust roots, dynamic
 *    loader cache, passwd/group, timezone, alternatives).
 * 2. Narrow, read-only toolchain prefixes derived from the operator's trusted
 *    `PATH` (and optional `QWEN_REVIEW_BWRAP_RO_PATHS`), excluding `$HOME`
 *    itself, credential dot-directories, and any ancestor of the review temp
 *    dir or a git checkout.
 * 3. Read-write access ONLY to the review temp dir (`tmpDir`), a fresh
 *    `/tmp`, and a fresh `/qwen-review-home`.
 *
 * Because older Linux distributions ship `bwrap` 0.4.x without `--clearenv`,
 * the caller MUST spawn `bwrap` with the allowlisted `env` object returned by
 * {@link bwrapCommand} rather than `process.env`. Commands run via `/bin/sh -c`
 * (never `-lc`, which would source `/etc/profile.d/*.sh` and inject host vars).
 */

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import {
  CONTAINER_HOME,
  containerEnv,
  trustedProcessEnv,
} from '../../../utils/container-policy.js';
import { isFileSourcedEnvKey } from '../../../config/environment.js';
import { raiseNpmHeap } from './heap.js';

export const BWRAP_RO_PATHS_ENV = 'QWEN_REVIEW_BWRAP_RO_PATHS';

/**
 * In-sandbox mount point for a host-owned, per-run corepack cache directory
 * (never inside `tmpDir`). Mounted read-write ONLY during `kind: 'install'`
 * (`--ignore-scripts`, zero reviewed code executing) and read-only during
 * `build`/`test` so reviewed code cannot poison a later online install.
 */
export const CONTAINER_COREPACK_HOME = '/qwen-review-corepack';

/** Default ephemeral corepack home inside the per-command tmpfs `$HOME`. */
export const EPHEMERAL_COREPACK_HOME = `${CONTAINER_HOME}/.corepack-cache`;

/**
 * In-sandbox mount point for a host-owned, per-run pnpm staging directory
 * (never inside `tmpDir`). Shared ONLY between Phase 1 (`pnpm fetch
 * --ignore-scripts --ignore-pnpmfile`) and Phase 2 (`pnpm install
 * --frozen-lockfile --offline`) so pnpm repos with `.pnpmfile.{cjs,mjs}`
 * (including `qwen-code` itself) run zero PR code online while executing
 * pnpmfiles and lifecycle scripts completely offline, then deleted in
 * `finally` so no cross-run state can survive.
 */
export const CONTAINER_PNPM_STAGE = '/qwen-review-pnpm';
export const CONTAINER_PNPM_STORE = `${CONTAINER_PNPM_STAGE}/store`;
export const CONTAINER_PNPM_CACHE = `${CONTAINER_PNPM_STAGE}/cache`;

export type BwrapCommandKind = 'install' | 'build' | 'test';

const SYSTEM_ROOT_LINKS = ['/bin', '/sbin', '/lib', '/lib64'] as const;

const MINIMAL_ETC_ENTRIES = [
  'resolv.conf',
  'hosts',
  'nsswitch.conf',
  'ssl',
  'pki',
  'ca-certificates',
  'ld.so.cache',
  'ld.so.conf',
  'ld.so.conf.d',
  'passwd',
  'group',
  'localtime',
  'alternatives',
] as const;

const SYSTEM_MOUNT_PREFIXES = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
] as const;

const FORBIDDEN_SUBTREES = [
  '/etc',
  '/proc',
  '/dev',
  '/sys',
  '/run',
  '/root',
] as const;

const FORBIDDEN_EXACT_DIRS = new Set([
  '/',
  '/home',
  '/tmp',
  '/var',
  '/var/tmp',
  '/opt',
  '/mnt',
  '/media',
  '/srv',
]);

const GENERIC_PARENT_NAMES = new Set([
  '.local',
  'opt',
  'usr',
  'local',
  'home',
  'root',
  'bin',
  'sbin',
  'tmp',
  'var',
]);

const SENSITIVE_HOME_ENTRIES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.qwen',
  '.claude',
  '.config',
  '.kube',
  '.docker',
  '.npm',
  '.netrc',
  '.gitconfig',
  '.git-credentials',
] as const;

/**
 * Operator environment variables pointing at credential-bearing tool/config
 * directories outside `$HOME` dot-dirs (R2-2 & Verify R3 Finding 1). We never
 * mount or promote into these roots (protecting sibling files such as
 * `$CARGO_HOME/credentials.toml`, `$GNUPGHOME/private-keys-v1.d`, and
 * `$AZURE_CONFIG_DIR/accessTokens.json`), while still allowing leaf `.../bin`
 * subdirectories when on `PATH`.
 *
 * Intentionally excludes toolchain installation homes (`JAVA_HOME`, `M2_HOME`,
 * `GRADLE_HOME`, `GOROOT`, `ANDROID_HOME`, `NVM_DIR`, `NODE_HOME`) whose
 * sibling `lib/` directories must stay readable for builds.
 */
const CREDENTIAL_HOME_DIR_ENV_VARS: ReadonlySet<string> = new Set([
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GRADLE_USER_HOME',
  'NUGET_PACKAGES',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'GNUPGHOME',
  'CLOUDSDK_CONFIG',
  'GH_CONFIG_DIR',
  'AZURE_CONFIG_DIR',
  'HELM_CONFIG_HOME',
  'POETRY_CONFIG_DIR',
]);

const CREDENTIAL_HOME_DIR_KEY_RE =
  /_(?:CONFIG_DIR|CONFIG_HOME|CREDENTIALS_DIR|SECRETS_DIR)$/i;

/**
 * Operator environment variables naming credential/config files whose parent
 * directory must not be mounted or promoted into (R2-2 & Verify R3 Finding 1).
 */
const CREDENTIAL_FILE_ENV_VARS: ReadonlySet<string> = new Set([
  'KUBECONFIG',
  'NPM_CONFIG_USERCONFIG',
  'NPM_CONFIG_GLOBALCONFIG',
  'NETRC',
  'PYPIRC',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'PIP_CONFIG_FILE',
]);

const CREDENTIAL_FILE_KEY_RE =
  /_(?:CONFIG_FILE|CREDENTIALS_FILE|CREDENTIALS|CONFIG_GLOBAL|USERCONFIG|TOKEN_FILE|SECRET_FILE|KEY_FILE|AUTH_FILE)$/i;

function isCredentialHomeDirEnvKey(key: string): boolean {
  return (
    CREDENTIAL_HOME_DIR_ENV_VARS.has(key) ||
    CREDENTIAL_HOME_DIR_KEY_RE.test(key)
  );
}

function isCredentialFileEnvKey(key: string): boolean {
  return CREDENTIAL_FILE_ENV_VARS.has(key) || CREDENTIAL_FILE_KEY_RE.test(key);
}

const MAX_SYMLINKS_PER_BIN_DIR = 256;

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function isSameOrWithin(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  if (ancestor === '/') return target.startsWith('/');
  return target.startsWith(`${ancestor}/`);
}

function isWithinSystemRoot(p: string): boolean {
  return SYSTEM_MOUNT_PREFIXES.some((prefix) => isSameOrWithin(prefix, p));
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBwrapBinary(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): string | undefined {
  const safeEnv = trustedProcessEnv(env, fileSourced);
  const pathEnv = safeEnv['PATH'] ?? '';
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'bwrap');
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Append host-compatible minimal rootfs mounts (`/usr`, `/bin`, `/sbin`,
 * `/lib`, `/lib64`, minimal `/etc`, `/proc`, `/dev`) onto `args`.
 */
export function appendMinimalRootfsArgs(args: string[]): void {
  args.push('--tmpfs', '/');
  if (existsSync('/usr')) {
    args.push('--ro-bind', '/usr', '/usr');
  }
  for (const entry of SYSTEM_ROOT_LINKS) {
    try {
      const st = lstatSync(entry);
      if (st.isSymbolicLink()) {
        args.push('--symlink', readlinkSync(entry), entry);
      } else if (st.isDirectory()) {
        args.push('--ro-bind', entry, entry);
      }
    } catch {
      // Absent on this host distribution.
    }
  }
  for (const name of MINIMAL_ETC_ENTRIES) {
    const p = join('/etc', name);
    if (existsSync(p)) {
      args.push('--ro-bind', p, p);
    }
  }
  args.push('--proc', '/proc', '--dev', '/dev');
}

type BwrapProbeCacheEntry =
  | { binary: string; available: true }
  | { binary: string; available: false; failures: number };

let cachedBwrapProbe: BwrapProbeCacheEntry | undefined;

export function resetBwrapProbeCacheForTesting(): void {
  cachedBwrapProbe = undefined;
}

/**
 * Real-behavior probe verifying that Linux `bwrap` can establish a user, PID,
 * and network namespace on this host. Cached per resolved binary path when
 * called with default `process.env`, `isFileSourcedEnvKey`, and host platform.
 *
 * A negative verdict is cached only after two consecutive clean non-zero exits
 * so a single transient kernel/resource `exit 1` (e.g. `EAGAIN` / `ENOMEM` /
 * `ENOSPC` under load) does not disable the backend for the rest of the
 * process (R3-9).
 */
export function probeBwrapRuntime(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
  spawn: typeof spawnSync = spawnSync,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'linux') {
    return undefined;
  }

  const binary = findBwrapBinary(env, fileSourced);
  if (!binary) {
    return undefined;
  }

  const useCache =
    env === process.env &&
    fileSourced === isFileSourcedEnvKey &&
    platform === process.platform;
  if (useCache && cachedBwrapProbe?.binary === binary) {
    if (cachedBwrapProbe.available) return binary;
    if (cachedBwrapProbe.failures >= 2) return undefined;
  }

  const args: string[] = [];
  appendMinimalRootfsArgs(args);
  args.push(
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/var/tmp',
    '--tmpfs',
    CONTAINER_HOME,
    '--remount-ro',
    '/',
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--unshare-net',
    '--cap-drop',
    'ALL',
    '--hostname',
    'qwen-review-sandbox',
    '--new-session',
    '--die-with-parent',
    '--chdir',
    '/tmp',
    '--',
    '/bin/true',
  );

  let ok = false;
  let cacheNegative = false;
  try {
    const r = spawn(binary, args, {
      stdio: 'ignore',
      timeout: 5_000,
      env: {},
    });
    ok = !r.error && r.status === 0;
    // Cache negative results ONLY on a clean non-zero exit (deterministic host
    // policy / kernel denial such as AppArmor userns restriction). Transient
    // spawn errors (e.g. 5s timeout, EAGAIN, ENOMEM) leave the cache unset so
    // a later phase can retry rather than downgrading for the whole process.
    cacheNegative = !r.error && r.status !== null && r.status !== 0;
  } catch {
    ok = false;
    cacheNegative = false;
  }

  const resolved = ok ? binary : undefined;
  if (useCache) {
    if (resolved) {
      cachedBwrapProbe = { binary, available: true };
    } else if (cacheNegative) {
      const prevFailures =
        cachedBwrapProbe &&
        !cachedBwrapProbe.available &&
        cachedBwrapProbe.binary === binary
          ? cachedBwrapProbe.failures
          : 0;
      cachedBwrapProbe = {
        binary,
        available: false,
        failures: prevFailures + 1,
      };
    }
  }
  return resolved;
}

export interface ToolchainMountResolution {
  /** Deduplicated, non-overlapping host directories to `--ro-bind`. */
  roMounts: string[];
  /** Filtered `PATH` containing only system bins and mounted toolchain bins. */
  sandboxPath: string;
}

export interface ResolveToolchainMountsOptions {
  /** Canonical review temp dir (`<repo>/.qwen/tmp`), mounted RW separately. */
  tmpDir: string;
  env?: NodeJS.ProcessEnv;
  fileSourced?: (key: string) => boolean;
  homeDir?: string | null;
  /**
   * Optional passwd home lookup used when `homeDir` is omitted and scrubbed
   * `safeEnv['HOME']` is absent (R3-1). Defaults to `os.userInfo().homedir`.
   */
  passwdHomeDir?: () => string | null;
  execPath?: string;
  /**
   * System bin directories inside `/usr` whose top-level symlinks should still
   * be inspected for external toolchain targets (e.g. `/usr/local/bin/pnpm ->
   * /opt/pnpm/bin/pnpm`). Defaults to `/usr/local/bin` and `/usr/local/sbin`.
   */
  systemSymlinkBinDirs?: readonly string[];
}

function defaultPasswdHomeDir(): string | null {
  try {
    const dir = userInfo().homedir?.trim();
    return dir && isAbsolute(dir) ? dir : null;
  } catch {
    return null;
  }
}

function buildForbiddenChecker(
  tmpDir: string,
  homeDir: string | null,
  extraSensitiveDirs: readonly string[],
): (candidate: string) => boolean {
  const canonicalTmp = safeRealpath(tmpDir) ?? resolve(tmpDir);
  const sensitivePaths: string[] = [...extraSensitiveDirs];
  if (homeDir) {
    for (const name of SENSITIVE_HOME_ENTRIES) {
      const lexical = join(homeDir, name);
      sensitivePaths.push(lexical);
      const real = safeRealpath(lexical);
      if (real && real !== lexical) sensitivePaths.push(real);
    }
  }

  return (candidate: string): boolean => {
    const norm = resolve(candidate);
    if (FORBIDDEN_EXACT_DIRS.has(norm)) return true;
    if (FORBIDDEN_SUBTREES.some((sub) => isSameOrWithin(sub, norm))) {
      return true;
    }
    // Never mount `$HOME` itself or anything containing `$HOME`.
    if (homeDir && isSameOrWithin(norm, homeDir)) return true;
    // Bidirectional block on credential directories under `$HOME`.
    for (const secret of sensitivePaths) {
      if (isSameOrWithin(norm, secret) || isSameOrWithin(secret, norm)) {
        return true;
      }
    }
    // Never mount `tmpDir`, any ancestor of `tmpDir` (such as `<repo>` or
    // `<repo>/.qwen`), or anything inside `tmpDir` as a read-only toolchain.
    if (
      isSameOrWithin(norm, canonicalTmp) ||
      isSameOrWithin(canonicalTmp, norm)
    ) {
      return true;
    }
    // Never mount a git repository root (would expose `.git` read-only).
    try {
      if (existsSync(join(norm, '.git'))) return true;
    } catch {
      return true;
    }
    return false;
  };
}

function selectMountPrefixForBinDir(
  realBinDir: string,
  isForbidden: (p: string) => boolean,
  homeDir: string | null,
  isNoPromoteRoot: (p: string) => boolean,
  isDirectChildOfCredentialHome: (p: string) => boolean,
): string | null {
  if (isWithinSystemRoot(realBinDir)) return null;
  if (isForbidden(realBinDir)) return null;
  // Never mount an env-declared credential home root itself (or an ancestor
  // containing it, e.g. `/opt` when `CARGO_HOME=/opt/cargo`), while still
  // allowing a leaf `.../bin` entry such as `$CARGO_HOME/bin`.
  if (isNoPromoteRoot(realBinDir)) return null;

  // Fail closed when `homeDir` could not be determined (neither scrubbed HOME
  // nor `/etc/passwd` available — R3-1): mount only the leaf `.../bin` dir
  // without parent promotion so an unknown real home can never be exposed.
  if (homeDir !== null && basename(realBinDir) === 'bin') {
    const parent = dirname(realBinDir);
    const parentName = basename(parent);
    // Never promote a `.../bin` entry into a dot-directory (e.g. `~/.cargo`,
    // `~/.m2`, `~/.gradle`, `~/.yarn`, `~/.foundry`, where sibling credential
    // files live), a direct child of `$HOME` (e.g. `$HOME/tools/bin`), an
    // env-declared credential home root (e.g. `CARGO_HOME=/opt/cargo`), or a
    // direct child of a credential home (e.g. `$CARGO_HOME/registry`).
    // Nested non-hidden tool roots like `$HOME/opt/node-v22/bin`,
    // `$HOME/.nvm/versions/node/v22.0.0/bin`, and
    // `$RUSTUP_HOME/toolchains/stable/bin` still promote cleanly.
    const isHiddenParent = parentName.startsWith('.');
    const isDirectChildOfHome = dirname(parent) === homeDir;
    if (
      !isHiddenParent &&
      !isDirectChildOfHome &&
      !GENERIC_PARENT_NAMES.has(parentName) &&
      !isWithinSystemRoot(parent) &&
      !isForbidden(parent) &&
      !isNoPromoteRoot(parent) &&
      !isDirectChildOfCredentialHome(parent)
    ) {
      return parent;
    }
  }
  return realBinDir;
}

function collapseNestedMounts(paths: Iterable<string>): string[] {
  const sorted = [...new Set(paths)].sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const p of sorted) {
    if (!kept.some((existing) => isSameOrWithin(existing, p))) {
      kept.push(p);
    }
  }
  return kept;
}

/**
 * Derive minimal read-only toolchain mounts and a filtered `PATH` from the
 * operator's trusted environment.
 *
 * Ignores any file-sourced `PATH` or `QWEN_REVIEW_BWRAP_RO_PATHS` so a
 * reviewed repository `.env` cannot widen the sandbox mount table.
 */
export function resolveBwrapToolchainMounts(
  opts: ResolveToolchainMountsOptions,
): ToolchainMountResolution {
  const env = opts.env ?? process.env;
  const fileSourced = opts.fileSourced ?? isFileSourcedEnvKey;
  const safeEnv = trustedProcessEnv(env, fileSourced);
  // R3-1: never read unscrubbed `process.env.HOME` via `os.homedir()` — a
  // repo-controlled `.env` can overwrite an empty `HOME`. Prefer the scrubbed
  // `safeEnv['HOME']`, then the OS passwd entry; when neither is available,
  // `homeDir` stays `null` and parent promotion / symlink widening fail closed.
  let rawHome: string | null;
  if (opts.homeDir !== undefined) {
    rawHome = opts.homeDir;
  } else {
    const envHome = safeEnv['HOME']?.trim();
    if (envHome && isAbsolute(envHome)) {
      rawHome = envHome;
    } else {
      const passwdHome = (opts.passwdHomeDir ?? defaultPasswdHomeDir)()?.trim();
      rawHome = passwdHome && isAbsolute(passwdHome) ? passwdHome : null;
    }
  }
  const homeDir = rawHome ? (safeRealpath(rawHome) ?? resolve(rawHome)) : null;
  const extraSensitiveDirs: string[] = [];
  for (const key of ['QWEN_HOME', 'XDG_CONFIG_HOME'] as const) {
    const val = safeEnv[key]?.trim();
    if (val && isAbsolute(val)) {
      extraSensitiveDirs.push(safeRealpath(val) ?? resolve(val));
    }
  }
  const credentialHomeDirSet = new Set<string>();
  const credentialFileDirSet = new Set<string>();
  const addTrackedDir = (target: Set<string>, rawPath: string): void => {
    const resolved = safeRealpath(rawPath) ?? resolve(rawPath);
    if (
      resolved &&
      resolved !== homeDir &&
      !FORBIDDEN_EXACT_DIRS.has(resolved) &&
      !isWithinSystemRoot(resolved)
    ) {
      target.add(resolved);
    }
  };
  for (const [key, rawVal] of Object.entries(safeEnv)) {
    const val = rawVal?.trim();
    if (!val) continue;
    if (isCredentialHomeDirEnvKey(key)) {
      if (isAbsolute(val)) addTrackedDir(credentialHomeDirSet, val);
    } else if (isCredentialFileEnvKey(key)) {
      const parts = key === 'KUBECONFIG' ? val.split(delimiter) : [val];
      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed || !isAbsolute(trimmed)) continue;
        const real = safeRealpath(trimmed) ?? resolve(trimmed);
        addTrackedDir(credentialFileDirSet, dirname(real));
        addTrackedDir(credentialFileDirSet, dirname(trimmed));
      }
    }
  }
  const credentialHomeDirs = [...credentialHomeDirSet];
  const credentialFileDirs = [...credentialFileDirSet];
  const noPromoteRoots = [...credentialHomeDirs, ...credentialFileDirs];
  const isNoPromoteRoot = (candidate: string): boolean => {
    const norm = resolve(candidate);
    // Reject the credential dir itself AND any ancestor that would contain it.
    return noPromoteRoots.some((credRoot) => isSameOrWithin(norm, credRoot));
  };
  const isDirectChildOfCredentialHome = (candidate: string): boolean => {
    const norm = resolve(candidate);
    return credentialHomeDirs.some((credHome) => dirname(norm) === credHome);
  };
  const isForbidden = buildForbiddenChecker(
    opts.tmpDir,
    homeDir,
    extraSensitiveDirs,
  );

  const rawMounts = new Set<string>();
  const pathDirs: string[] = [];
  const seenPathDirs = new Set<string>();

  const addPathDir = (dir: string): void => {
    if (!seenPathDirs.has(dir)) {
      seenPathDirs.add(dir);
      pathDirs.push(dir);
    }
  };

  const systemSymlinkBinDirs = new Set(
    (opts.systemSymlinkBinDirs ?? ['/usr/local/bin', '/usr/local/sbin']).map(
      (d) => safeRealpath(d) ?? resolve(d),
    ),
  );
  const expandedSymlinkDirs = new Set<string>();

  const expandSymlinksInBinDir = (real: string): void => {
    if (expandedSymlinkDirs.has(real)) return;
    expandedSymlinkDirs.add(real);
    // R3-1: without a known trusted `$HOME`, refuse to widen mount prefixes
    // via external regular-file symlinks.
    if (homeDir === null) return;
    // Follow symlinks directly inside `real` (e.g. `~/.local/bin/mvn ->
    // ~/opt/apache-maven-3.9.11/bin/mvn` or `/usr/local/bin/pnpm ->
    // /opt/hostedtoolcache/...`) so wrapper symlinks resolve cleanly.
    try {
      const entries = readdirSync(real);
      let checked = 0;
      for (const name of entries) {
        if (checked >= MAX_SYMLINKS_PER_BIN_DIR) break;
        const entryPath = join(real, name);
        let st;
        try {
          st = lstatSync(entryPath);
        } catch {
          continue;
        }
        if (!st.isSymbolicLink()) continue;
        checked++;
        const target = safeRealpath(entryPath);
        if (!target) continue;
        try {
          if (!statSync(target).isFile()) continue;
        } catch {
          continue;
        }
        const targetDir = dirname(target);
        if (isWithinSystemRoot(targetDir)) continue;
        // Verify F1 (P2): never widen a bin-dir regular-file symlink into a
        // direct child of `$HOME` (e.g. `~/work`), any dot-directory under
        // `$HOME` (`~/.cargo`, `~/.m2`), or any descendant of a dot-directory
        // under `$HOME` (`~/.cargo/registry`, `~/.mytool/creds`).
        if (homeDir !== null && isSameOrWithin(homeDir, targetDir)) {
          const relFromHome = relative(homeDir, targetDir);
          const segs = relFromHome
            ? relFromHome.split(/[/\\]/).filter(Boolean)
            : [];
          if (segs.length <= 1 || segs.some((seg) => seg.startsWith('.'))) {
            continue;
          }
        }
        // R2-2 & Verify R4 Finding 3: never widen a bin-dir symlink into any
        // env-declared credential root (home or dedicated credential-file dir)
        // or any non-`bin` subdirectory inside it (e.g. `$CARGO_HOME/registry`,
        // `$AWS_CONFIG_FILE`'s `/opt/aws/sso/cache`). Because `addTrackedDir`
        // excludes `homeDir`, `FORBIDDEN_EXACT_DIRS`, and system roots, benign
        // settings such as `NPM_CONFIG_USERCONFIG=$HOME/.npmrc` never enter
        // `noPromoteRoots` and do not interfere with sibling toolchains.
        if (
          noPromoteRoots.some(
            (credRoot) =>
              targetDir === credRoot ||
              (isSameOrWithin(credRoot, targetDir) &&
                basename(targetDir) !== 'bin'),
          )
        ) {
          continue;
        }
        const targetPrefix = selectMountPrefixForBinDir(
          targetDir,
          isForbidden,
          homeDir,
          isNoPromoteRoot,
          isDirectChildOfCredentialHome,
        );
        if (targetPrefix) rawMounts.add(targetPrefix);
      }
    } catch {
      // Unreadable bin directory: skip symlink expansion.
    }
  };

  const considerBinDir = (dir: string): void => {
    const real = safeRealpath(dir);
    if (!real) return;
    try {
      if (!statSync(real).isDirectory()) return;
    } catch {
      return;
    }

    if (isWithinSystemRoot(real)) {
      addPathDir(real);
      if (systemSymlinkBinDirs.has(real)) {
        expandSymlinksInBinDir(real);
      }
      return;
    }

    const prefix = selectMountPrefixForBinDir(
      real,
      isForbidden,
      homeDir,
      isNoPromoteRoot,
      isDirectChildOfCredentialHome,
    );
    if (!prefix) return;
    rawMounts.add(prefix);
    addPathDir(real);
    expandSymlinksInBinDir(real);
  };

  for (const rawDir of (safeEnv['PATH'] ?? '').split(delimiter)) {
    const trimmed = rawDir.trim();
    if (!trimmed || !isAbsolute(trimmed)) continue;
    considerBinDir(trimmed);
  }

  // Ensure the active Node runtime directory is available even when the parent
  // process was invoked via an absolute path not present in `PATH`.
  const execPath = opts.execPath ?? process.execPath;
  if (execPath) {
    const realExec = safeRealpath(execPath);
    if (realExec) considerBinDir(dirname(realExec));
  }

  // Optional operator-supplied extra read-only prefixes (never from repo `.env`).
  const extraRaw = fileSourced(BWRAP_RO_PATHS_ENV)
    ? undefined
    : env[BWRAP_RO_PATHS_ENV]?.trim();
  if (extraRaw) {
    for (const rawEntry of extraRaw.split(delimiter)) {
      const trimmed = rawEntry.trim();
      if (!trimmed || !isAbsolute(trimmed)) continue;
      const real = safeRealpath(trimmed);
      if (
        !real ||
        isWithinSystemRoot(real) ||
        isForbidden(real) ||
        isNoPromoteRoot(real)
      ) {
        continue;
      }
      rawMounts.add(real);
    }
  }

  // Always retain standard system bin directories at the tail of `PATH`,
  // and still inspect configured local system bin dirs for external symlinks.
  for (const sysBin of ['/usr/local/bin', '/usr/bin', '/bin']) {
    if (existsSync(sysBin)) {
      addPathDir(sysBin);
      const realSys = safeRealpath(sysBin);
      if (realSys && systemSymlinkBinDirs.has(realSys)) {
        expandSymlinksInBinDir(realSys);
      }
    }
  }
  for (const configuredDir of systemSymlinkBinDirs) {
    if (existsSync(configuredDir)) {
      expandSymlinksInBinDir(configuredDir);
    }
  }

  return {
    roMounts: collapseNestedMounts(rawMounts),
    sandboxPath: pathDirs.join(':'),
  };
}

export interface BwrapCommandOptions {
  /** Canonical working directory inside `tmpDir`. */
  cwd: string;
  /** Canonical review temp dir (`<repo>/.qwen/tmp`). */
  tmpDir: string;
  kind: BwrapCommandKind;
  /** Absolute path to the verified `bwrap` binary. */
  bwrapPath: string;
  /** Build/install declared heap ceiling, ignored for `test`. */
  heapMb?: number;
  /** Tree-local npm `node-options` raised to `heapMb`, ignored for `test`. */
  npmNodeOptions?: string;
  /**
   * Optional host-owned, per-run corepack cache directory (outside `tmpDir`).
   * Mounted RW ONLY on `kind: 'install'` and RO on `build`/`test`.
   */
  corepackDir?: string;
  /**
   * Optional host-owned, per-run pnpm staging directory (outside `tmpDir`).
   * Mounted at `/qwen-review-pnpm` so Phase 1 (`pnpm fetch --ignore-scripts
   * --ignore-pnpmfile`) and Phase 2 (`pnpm install --frozen-lockfile --offline`)
   * share a throwaway store and metadata cache without cross-run persistence.
   */
  pnpmStageDir?: string;
  /** Operator env used only to derive read-only toolchain mounts and PATH. */
  hostEnv?: NodeJS.ProcessEnv;
  fileSourced?: (key: string) => boolean;
  homeDir?: string;
  execPath?: string;
}

/**
 * Build the `bwrap` invocation AND its credential-free allowlisted `env`.
 *
 * Callers MUST pass the returned `env` directly to `spawnSync(file, args, { env })`
 * so host credentials (`OPENAI_API_KEY`, `GH_TOKEN`, etc.) never cross into the
 * sandbox (compatible with `bwrap` 0.4.x, which lacks `--clearenv`).
 */
export function bwrapCommand(
  command: string,
  opts: BwrapCommandOptions,
): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const { roMounts, sandboxPath } = resolveBwrapToolchainMounts({
    tmpDir: opts.tmpDir,
    env: opts.hostEnv,
    fileSourced: opts.fileSourced,
    homeDir: opts.homeDir,
    execPath: opts.execPath,
  });

  const args: string[] = [];
  appendMinimalRootfsArgs(args);
  args.push(
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/var/tmp',
    '--tmpfs',
    CONTAINER_HOME,
  );
  if (opts.corepackDir) {
    args.push(
      opts.kind === 'install' ? '--bind' : '--ro-bind',
      opts.corepackDir,
      CONTAINER_COREPACK_HOME,
    );
  }
  if (opts.pnpmStageDir) {
    args.push('--bind', opts.pnpmStageDir, CONTAINER_PNPM_STAGE);
  }
  for (const mountPath of roMounts) {
    args.push('--ro-bind', mountPath, mountPath);
  }
  args.push('--bind', opts.tmpDir, opts.tmpDir);
  args.push('--remount-ro', '/');
  args.push(
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
  );
  if (opts.kind !== 'install') {
    args.push('--unshare-net');
  }
  args.push(
    '--cap-drop',
    'ALL',
    '--hostname',
    'qwen-review-sandbox',
    '--new-session',
    '--die-with-parent',
    '--chdir',
    opts.cwd,
    '--',
    '/bin/sh',
    '-c',
    command,
  );

  const env: NodeJS.ProcessEnv = {
    PATH: sandboxPath || '/usr/local/bin:/usr/bin:/bin',
    COREPACK_HOME: opts.corepackDir
      ? CONTAINER_COREPACK_HOME
      : EPHEMERAL_COREPACK_HOME,
    ...(opts.pnpmStageDir ? { XDG_CACHE_HOME: CONTAINER_PNPM_CACHE } : {}),
  };
  for (const entry of containerEnv(join(opts.tmpDir, '.npm-cache'))) {
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  if (opts.kind !== 'test' && opts.heapMb !== undefined) {
    env['NODE_OPTIONS'] = `--max-old-space-size=${opts.heapMb}`;
    if (opts.npmNodeOptions !== undefined) {
      env['npm_config_node_options'] = raiseNpmHeap(
        opts.npmNodeOptions,
        opts.heapMb,
      );
    }
  }

  return { file: opts.bwrapPath, args, env };
}
