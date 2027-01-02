/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  isPidAlive,
  isSameProcess,
  readLocalBootId,
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import {
  nativePlatformPackageName,
  resolveNativePlatformPackageRoot,
} from '@qwen-code/qwen-code-core/utils/native-platform-package.js';
import { DEFAULT_MANAGED_NPM_KEEP_VERSIONS } from '@qwen-code/settings/config/serve-cleanup-defaults.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import semver from 'semver';
import { getNpmCliPath } from './installationInfo.js';
import {
  readManagedRuntimeTarget,
  type ManagedRuntimeTarget,
} from './managed-runtime-target.js';
import { getNpmNodePath } from './npm-runtime.js';

const PACKAGE_NAME = '@qwen-code/qwen-code';
const debugLogger = createDebugLogger('MANAGED_NPM_UPDATE');
const execFileAsync = promisify(execFile);

const MAX_MEASURE_DEPTH = 32;

// Best-effort recursive size of a file or directory without following
// symlinks; unreadable or missing entries contribute 0. Only the managed
// update pruner reports reclaimed bytes, so the helper lives with its caller.
async function measurePathBytes(
  targetPath: string,
  maxDepth = MAX_MEASURE_DEPTH,
): Promise<number> {
  let st;
  try {
    st = await fsPromises.lstat(targetPath);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory() || maxDepth <= 0) return 0;

  let total = 0;
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: targetPath, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fsPromises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth + 1 < maxDepth) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        try {
          const entryStat = await fsPromises.lstat(fullPath);
          if (entryStat.isFile()) total += entryStat.size;
        } catch {
          // Best-effort accounting; vanished files contribute 0.
        }
      }
    }
  }
  return total;
}

export interface ManagedNpmUpdate {
  stagingDir: string;
  versionDir: string;
  launcherRoot: string;
  baseVersion: string;
  bootstrapCtimeMs: number;
  installArgs: string[];
}

function assertVersion(version: string): void {
  if (semver.valid(version) !== version) {
    throw new Error(`Invalid update version: ${version}`);
  }
}

function packageDir(prefix: string): string {
  return path.join(prefix, 'node_modules', '@qwen-code', 'qwen-code');
}

function resolveBootstrapPath(bootstrapPath?: string): string {
  if (!bootstrapPath) {
    throw new Error('Unable to identify the Qwen Code npm launcher');
  }
  return fs.realpathSync(bootstrapPath);
}

function launcherId(bootstrapPath: string): string {
  return createHash('sha256').update(bootstrapPath).digest('hex').slice(0, 16);
}

function readDirectoryEntries(directory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

const TEMP_ACTIVE_FILE_RE = /^active\.json\.([1-9]\d*)(?:-[0-9a-f]{8})?$/;

function cleanupOrphanedManagedNpmUpdateArtifacts(
  launcherRoot: string,
  versionsDir: string,
  nowMs: number = Date.now(),
): void {
  for (const entry of readDirectoryEntries(versionsDir)) {
    const match = /^\.(.+)-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      !match ||
      semver.valid(match[1]) !== match[1] ||
      !canReclaimStagingDirectory(
        path.join(versionsDir, entry.name),
        match[1],
        Number(match[2]),
        nowMs,
        DEFAULT_MANAGED_NPM_MIN_AGE_MS,
      )
    ) {
      continue;
    }
    try {
      fs.rmSync(path.join(versionsDir, entry.name), {
        recursive: true,
        force: true,
      });
    } catch {
      continue;
    }
  }

  for (const entry of readDirectoryEntries(launcherRoot)) {
    const match = TEMP_ACTIVE_FILE_RE.exec(entry.name);
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !match ||
      !canReclaimTemporaryActiveFile(
        path.join(launcherRoot, entry.name),
        Number(match[1]),
        nowMs,
        DEFAULT_MANAGED_NPM_MIN_AGE_MS,
      )
    ) {
      continue;
    }
    try {
      fs.rmSync(path.join(launcherRoot, entry.name), { force: true });
    } catch {
      continue;
    }
  }
}

function resolveNpmGlobalConfigPath(): string {
  const configured = process.env['NPM_CONFIG_GLOBALCONFIG'];
  if (configured) return path.resolve(configured);
  const nodePath = getNpmNodePath();
  const npmCliPath = getNpmCliPath(nodePath, process.platform);
  const runNpm = (args: string[]) =>
    execFileSync(nodePath, [npmCliPath, ...args], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  let output: string;
  try {
    output = runNpm(['config', 'get', 'globalconfig', '--global']);
  } catch {
    // npm refuses to print a value that looks like a secret, such as a prefix
    // path containing a UUID, and redacts it from other commands' output. Its
    // child processes still receive the resolved configuration.
    output =
      runNpm([
        'exec',
        '--offline',
        '-c',
        `"${nodePath}" -p "process.env.npm_config_globalconfig || require('path').resolve(process.env.npm_config_global_prefix, 'etc', 'npmrc')"`,
      ])
        .split(/\r?\n/)
        .at(-1) ?? '';
  }
  if (!output || output === 'null' || output === 'undefined') {
    throw new Error('Unable to resolve the global npm configuration');
  }
  return output;
}

// Both mirror-lag paths (a failed explicit retry, and npm silently skipping an
// unsynced optional dependency) must name the same remedy. The remedy must not
// recommend persisting a host-wide option: this file refuses to pass that same
// option to its own install because pacote applies it to every package.
const NATIVE_MIRROR_GUIDANCE =
  'your npm registry mirror may not have synced it yet; wait for the mirror to sync, or point the scope at a registry that has it (`@qwen-code:registry=https://registry.npmjs.org`). If its packuments still name public tarball hosts, `replace-registry-host=never` is host-wide — it reroutes every package you install, not just @qwen-code — so prefer a single-install `npm_config_replace_registry_host=never` over persisting it in ~/.npmrc';

function readBaseInstallation(bootstrapPath: string): {
  version: string;
  ctimeMs: number;
} {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(path.dirname(bootstrapPath), 'package.json'),
      'utf8',
    ),
  ) as { name?: unknown; version?: unknown };
  if (manifest.name !== PACKAGE_NAME || typeof manifest.version !== 'string') {
    throw new Error('Unable to identify the base Qwen Code npm installation');
  }
  return {
    version: manifest.version,
    ctimeMs: fs.statSync(bootstrapPath).ctimeMs,
  };
}

interface InstalledPackageManifest {
  managedRuntimeAdoption?: number;
  name?: unknown;
  version?: unknown;
  optionalDependencies?: unknown;
}

interface DeclaredNativePlatformPackage {
  packageName: string;
  version: string;
}

function declaredNativePlatformPackage(
  manifest: InstalledPackageManifest,
): DeclaredNativePlatformPackage | null {
  const packageName = nativePlatformPackageName();
  if (!packageName) return null;
  const optionalDeps = manifest.optionalDependencies;
  if (
    !optionalDeps ||
    typeof optionalDeps !== 'object' ||
    Array.isArray(optionalDeps)
  ) {
    return null;
  }
  const expectedVersion = (optionalDeps as Record<string, unknown>)[
    packageName
  ];
  if (
    typeof expectedVersion !== 'string' ||
    semver.valid(expectedVersion) !== expectedVersion
  ) {
    return null;
  }
  return { packageName, version: expectedVersion };
}

export async function readInstalledManifest(
  prefix: string,
): Promise<InstalledPackageManifest> {
  return JSON.parse(
    await fsPromises.readFile(
      path.join(packageDir(prefix), 'package.json'),
      'utf8',
    ),
  ) as InstalledPackageManifest;
}

async function validateInstallation(
  prefix: string,
  version: string,
  options?: { requireNativePackage?: boolean },
): Promise<InstalledPackageManifest> {
  const root = packageDir(prefix);
  const manifest = await readInstalledManifest(prefix);
  if (manifest.name !== PACKAGE_NAME || manifest.version !== version) {
    throw new Error(
      `Installed package did not match ${PACKAGE_NAME}@${version}`,
    );
  }
  await fsPromises.access(path.join(root, 'cli.js'));
  if (options?.requireNativePackage !== false) {
    const nativeSpec = declaredNativePlatformPackage(manifest);
    if (nativeSpec && resolveNativePlatformPackageRoot(root) === null) {
      throw new Error(
        `Installed package is missing platform native package ${nativeSpec.packageName}@${nativeSpec.version} (${NATIVE_MIRROR_GUIDANCE})`,
      );
    }
  }
  return manifest;
}

async function adoptMissingNativePlatformPackage(
  fromPrefix: string,
  toPrefix: string,
): Promise<void> {
  const toRoot = packageDir(toPrefix);
  if (resolveNativePlatformPackageRoot(toRoot) !== null) return;
  let toSpec: DeclaredNativePlatformPackage | null;
  try {
    toSpec = declaredNativePlatformPackage(
      await readInstalledManifest(toPrefix),
    );
  } catch {
    return;
  }
  if (!toSpec) return;

  const sourceRoot = resolveNativePlatformPackageRoot(packageDir(fromPrefix));
  if (!sourceRoot) return;
  try {
    const sourceManifest = JSON.parse(
      await fsPromises.readFile(path.join(sourceRoot, 'package.json'), 'utf8'),
    ) as { name?: unknown; version?: unknown };
    if (
      sourceManifest.name !== toSpec.packageName ||
      sourceManifest.version !== toSpec.version
    ) {
      return;
    }
  } catch {
    return;
  }

  // Only adds the previously absent native package directory under `node_modules`,
  // leaving the running `qwen-code/` files untouched for live sessions.
  const destDir = path.join(
    toPrefix,
    'node_modules',
    ...toSpec.packageName.split('/'),
  );
  await fsPromises.mkdir(path.dirname(destDir), { recursive: true });
  try {
    await fsPromises.rename(sourceRoot, destDir);
  } catch (error) {
    if (!fs.existsSync(destDir)) {
      throw error;
    }
  }
}

async function runNpmInstall(
  installArgs: readonly string[],
  stagingDir: string,
  env: NodeJS.ProcessEnv,
  spawnFn: typeof spawn,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawnFn(
      getNpmNodePath(),
      [getNpmCliPath(getNpmNodePath(), process.platform), ...installArgs],
      {
        cwd: stagingDir,
        env,
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: 10 * 60_000,
        windowsHide: true,
      },
    );
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm install exited with code ${code}`));
    });
  });
}

async function smokeTest(prefix: string): Promise<void> {
  const env = { ...process.env };
  delete env['CLI_VERSION'];
  delete env['QWEN_CODE_RELAUNCH_ARGS'];
  await execFileAsync(
    getNpmNodePath(),
    [path.join(packageDir(prefix), 'cli-entry.js'), '--help'],
    { encoding: 'utf8', env, timeout: 10_000 },
  );
}

// pnpm pack preserves the exec bit only for `bin` entries, so the published
// tarball ships every `vendor/ripgrep/*/rg` as 0644 (#12668). The published
// manifest intentionally carries no postinstall to restore it (#6164 removed
// that surface), so heal the install here instead. Best-effort like the
// source-tree postinstall: a failure must not block the update — the runtime
// ripgrep probe still falls back to a system rg or the JS grep tool. It is
// metadata-only (chmod, never copies or replaces a binary), so it is also safe
// on a version directory a live older session may still be importing.
async function restoreVendoredRipgrepExecBits(prefix: string): Promise<void> {
  const vendorRoots = [path.join(packageDir(prefix), 'vendor')];
  const nativePkg = nativePlatformPackageName();
  if (nativePkg) {
    vendorRoots.push(
      path.join(prefix, 'node_modules', nativePkg, 'vendor'),
      path.join(packageDir(prefix), 'node_modules', nativePkg, 'vendor'),
    );
  }
  const tools = [
    { dir: 'ripgrep', binary: 'rg' },
    { dir: 'session-scan', binary: 'qwen-session-scan' },
    { dir: 'landlock-run', binary: 'qwen-landlock-run' },
  ];
  for (const vendorRoot of vendorRoots) {
    for (const tool of tools) {
      const targetDir = path.join(vendorRoot, tool.dir);
      let names: string[];
      try {
        names = await fsPromises.readdir(targetDir);
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          await fsPromises.chmod(
            path.join(targetDir, name, tool.binary),
            0o755,
          );
        } catch {
          // Expected wherever `name` is not a platform directory holding a unix
          // binary (e.g. COPYING, src/, or x64-win32 .exe), and no other failure
          // may block the update either — the runtime probe handles a still-broken
          // binary.
        }
      }
    }
  }
}

async function readActiveVersion(
  activeFile: string,
  expected: {
    bootstrap: string;
    baseVersion: string;
    bootstrapCtimeMs: number;
  },
): Promise<string | null> {
  try {
    const active = JSON.parse(
      await fsPromises.readFile(activeFile, 'utf8'),
    ) as {
      version?: unknown;
      bootstrap?: unknown;
      baseVersion?: unknown;
      bootstrapCtimeMs?: unknown;
    };
    return typeof active.version === 'string' &&
      semver.valid(active.version) !== null &&
      active.bootstrap === expected.bootstrap &&
      active.baseVersion === expected.baseVersion &&
      active.bootstrapCtimeMs === expected.bootstrapCtimeMs
      ? active.version
      : null;
  } catch {
    return null;
  }
}

export function prepareManagedNpmUpdate(
  version: string,
  bootstrapPath = process.env['QWEN_CODE_CLI'],
  updateRoot = process.env['QWEN_CODE_MANAGED_NPM_ROOT'] ??
    path.join(Storage.getGlobalQwenDir(), 'updates', 'npm'),
): ManagedNpmUpdate {
  assertVersion(version);
  const resolvedBootstrapPath = resolveBootstrapPath(bootstrapPath);
  const base = readBaseInstallation(resolvedBootstrapPath);
  const npmGlobalConfigPath = resolveNpmGlobalConfigPath();
  const launcherRoot = path.join(updateRoot, launcherId(resolvedBootstrapPath));
  const versionsDir = path.join(launcherRoot, 'versions');
  fs.mkdirSync(versionsDir, { recursive: true });
  cleanupOrphanedManagedNpmUpdateArtifacts(launcherRoot, versionsDir);
  const stagingDir = fs.mkdtempSync(
    path.join(versionsDir, `.${version}-${process.pid}-`),
  );
  writeManagedNpmStagingOwner(stagingDir, version);
  return {
    stagingDir,
    versionDir: path.join(versionsDir, version),
    launcherRoot,
    baseVersion: base.version,
    bootstrapCtimeMs: base.ctimeMs,
    installArgs: [
      'install',
      '--globalconfig',
      npmGlobalConfigPath,
      '--prefix',
      stagingDir,
      '--global=false',
      '--no-save',
      '--package-lock=false',
      '--no-audit',
      '--no-fund',
      // No `--replace-registry-host` override: pacote applies that option
      // host-wide, so forcing it would reroute every non-@qwen-code tarball
      // off a pass-through mirror.
      `${PACKAGE_NAME}@${version}`,
    ],
  };
}

export async function installManagedNpmUpdate(
  version: string,
  bootstrapPath = process.env['QWEN_CODE_CLI'],
  updateRoot = process.env['QWEN_CODE_MANAGED_NPM_ROOT'] ??
    path.join(Storage.getGlobalQwenDir(), 'updates', 'npm'),
  spawnFn: typeof spawn = spawn,
): Promise<void> {
  const update = await stageManagedNpmUpdate(
    version,
    bootstrapPath,
    updateRoot,
    spawnFn,
  );
  try {
    await activateManagedNpmUpdate(update, version, bootstrapPath);
  } catch (error) {
    await cleanupManagedNpmUpdate(update);
    throw error;
  }
}

export async function stageManagedNpmUpdate(
  version: string,
  bootstrapPath = process.env['QWEN_CODE_CLI'],
  updateRoot = process.env['QWEN_CODE_MANAGED_NPM_ROOT'] ??
    path.join(Storage.getGlobalQwenDir(), 'updates', 'npm'),
  spawnFn: typeof spawn = spawn,
): Promise<ManagedNpmUpdate> {
  const update = prepareManagedNpmUpdate(version, bootstrapPath, updateRoot);
  const env = { ...process.env };
  for (const key of ['NPM_CONFIG_USERCONFIG', 'npm_config_userconfig']) {
    const configured = env[key];
    if (configured) env[key] = path.resolve(configured);
  }
  try {
    await runNpmInstall(update.installArgs, update.stagingDir, env, spawnFn);
    const manifest = await validateInstallation(update.stagingDir, version, {
      requireNativePackage: false,
    });
    const nativeSpec = declaredNativePlatformPackage(manifest);
    if (
      nativeSpec &&
      resolveNativePlatformPackageRoot(packageDir(update.stagingDir)) === null
    ) {
      debugLogger.warn(
        `Optional platform native package ${nativeSpec.packageName}@${nativeSpec.version} missing after update install; retrying explicitly with --prefer-online`,
      );
      // Include the main package alongside the native package: in a prefix
      // without a root package.json, npm prunes unlisted packages from
      // node_modules when `--no-save` installs a different top-level spec.
      const retryArgs = [
        ...update.installArgs.slice(0, -1),
        '--prefer-online',
        `${PACKAGE_NAME}@${version}`,
        `${nativeSpec.packageName}@${nativeSpec.version}`,
      ];
      try {
        await runNpmInstall(retryArgs, update.stagingDir, env, spawnFn);
      } catch (error) {
        throw new Error(
          `Platform native package ${nativeSpec.packageName}@${nativeSpec.version} could not be installed (${NATIVE_MIRROR_GUIDANCE}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    await validateInstallation(update.stagingDir, version);
    return update;
  } catch (error) {
    await cleanupManagedNpmUpdate(update);
    throw error;
  }
}

export async function activateManagedNpmUpdate(
  update: ManagedNpmUpdate,
  version: string,
  bootstrapPath = process.env['QWEN_CODE_CLI'],
  managedRuntime?: 'installed' | 'explicit',
  expectedManagedRuntimeTarget?: ManagedRuntimeTarget,
): Promise<void> {
  assertVersion(version);
  const resolvedBootstrapPath = resolveBootstrapPath(bootstrapPath);
  if (
    path.join(
      path.dirname(update.launcherRoot),
      launcherId(resolvedBootstrapPath),
    ) !== update.launcherRoot
  ) {
    throw new Error('The npm update does not match the active launcher');
  }

  await validateInstallation(update.stagingDir, version);
  await smokeTest(update.stagingDir);
  await restoreVendoredRipgrepExecBits(update.stagingDir);
  const stagedManagedRuntime = managedRuntime
    ? readManagedRuntimeTarget(
        await readInstalledManifest(update.stagingDir),
        version,
      )
    : undefined;
  if (
    stagedManagedRuntime &&
    expectedManagedRuntimeTarget &&
    (stagedManagedRuntime.runtimeVersion !==
      expectedManagedRuntimeTarget.runtimeVersion ||
      stagedManagedRuntime.serverSha256 !==
        expectedManagedRuntimeTarget.serverSha256)
  ) {
    throw new Error(
      'Staged target CLI does not match the prepared Managed runtime.',
    );
  }

  const activeFile = path.join(update.launcherRoot, 'active.json');
  const release = await lockfile.lock(activeFile, {
    realpath: false,
    stale: 30_000,
    retries: { retries: 50, minTimeout: 20, maxTimeout: 100 },
    onCompromised: (err) => {
      debugLogger.warn('managed npm update lock compromised:', err);
    },
  });
  try {
    const base = readBaseInstallation(resolvedBootstrapPath);
    if (
      base.version !== update.baseVersion ||
      base.ctimeMs !== update.bootstrapCtimeMs
    ) {
      throw new Error(
        'The base Qwen Code npm installation changed during update',
      );
    }

    const activeVersion = await readActiveVersion(activeFile, {
      bootstrap: resolvedBootstrapPath,
      baseVersion: base.version,
      bootstrapCtimeMs: base.ctimeMs,
    });
    if (activeVersion && semver.gt(activeVersion, version)) {
      if (managedRuntime)
        throw new Error(
          'A newer CLI is active. Prepare its Managed runtime before restarting.',
        );
      try {
        const activeDir = path.join(
          update.launcherRoot,
          'versions',
          activeVersion,
        );
        await validateInstallation(activeDir, activeVersion, {
          requireNativePackage: false,
        });
        // Heal the payload that stays active, not only the staged one: the
        // existing pointer keeps this version in use, and it may have been
        // activated by a build without the heal.
        await restoreVendoredRipgrepExecBits(activeDir);
        await cleanupManagedNpmUpdate(update);
        return;
      } catch {
        // Replace a pointer whose payload is missing or incomplete.
      }
    }

    try {
      await fsPromises.rename(update.stagingDir, update.versionDir);
    } catch (error) {
      if (!fs.existsSync(update.versionDir)) throw error;
      await adoptMissingNativePlatformPackage(
        update.stagingDir,
        update.versionDir,
      );
      await validateInstallation(update.versionDir, version);
      // The healed staging tree is discarded here, so heal the payload that
      // survives the collision instead.
      await restoreVendoredRipgrepExecBits(update.versionDir);
      await cleanupManagedNpmUpdate(update);
    }

    if (managedRuntime && stagedManagedRuntime) {
      const activatedManifest = await readInstalledManifest(update.versionDir);
      if (
        managedRuntime === 'explicit' &&
        activatedManifest.managedRuntimeAdoption !== 1
      )
        throw new Error(
          'Active target CLI does not support Managed runtime adoption.',
        );
      const activatedRuntime = readManagedRuntimeTarget(
        activatedManifest,
        version,
      );
      if (
        activatedRuntime.runtimeVersion !==
          stagedManagedRuntime.runtimeVersion ||
        activatedRuntime.serverSha256 !== stagedManagedRuntime.serverSha256
      )
        throw new Error(
          'Active target CLI does not match the prepared Managed runtime.',
        );
    }
    const temporaryActivePath = `${activeFile}.${process.pid}-${randomBytes(4).toString('hex')}`;
    const activationPayload = {
      version,
      bootstrap: resolvedBootstrapPath,
      baseVersion: base.version,
      bootstrapCtimeMs: base.ctimeMs,
    };
    try {
      await fsPromises.writeFile(
        temporaryActivePath,
        JSON.stringify({
          ...activationPayload,
          pid: process.pid,
          pidNs: readPidNamespaceId(),
          procStart: readProcStartToken(process.pid),
        }),
        { mode: 0o600 },
      );
      // Only temporary cleanup needs the owner identity. The final active
      // pointer keeps its existing four-field payload.
      await fsPromises.writeFile(
        temporaryActivePath,
        JSON.stringify(activationPayload),
      );
      await fsPromises.rename(temporaryActivePath, activeFile);
    } finally {
      await fsPromises.rm(temporaryActivePath, { force: true });
    }
  } finally {
    try {
      await release();
    } catch (error) {
      debugLogger.warn('Failed to release managed npm update lock:', error);
    }
  }
}

export async function cleanupManagedNpmUpdate(
  update: ManagedNpmUpdate,
): Promise<void> {
  await fsPromises
    .rm(update.stagingDir, { recursive: true, force: true })
    .catch(() => {});
}

export { DEFAULT_MANAGED_NPM_KEEP_VERSIONS };
export const DEFAULT_MANAGED_NPM_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const LAUNCHER_ID_RE = /^[0-9a-f]{16}$/;
const ORPHAN_STAGING_RE = /^\.(.+)-([1-9]\d*)-[A-Za-z0-9]{6}$/;
const LEASE_FILE_RE = /^([1-9]\d*)(?:-[0-9a-f]{8})?\.json$/;
const LEASES_DIR_NAME = 'leases';

// Shared only by the same version's short lease-publication and prune phases.
// proper-lockfile appends its own .lock suffix to this key.
const HARD_LINK_UNSUPPORTED_CODES = new Set([
  'EPERM',
  'EOPNOTSUPP',
  'ENOTSUP',
  'ENOSYS',
  'EXDEV',
]);

async function installExclusiveLeaseFile(
  tmpPath: string,
  targetPath: string,
  payload: string,
): Promise<void> {
  try {
    await fsPromises.link(tmpPath, targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === undefined || !HARD_LINK_UNSUPPORTED_CODES.has(code)) {
      throw error;
    }
    // Filesystems without hard-link support (CIFS/SMB, FAT/exFAT, some FUSE
    // mounts) fall back to atomic exclusive creation (`wx`), preserving the
    // EEXIST retry semantics without overwriting a competing claimant.
    try {
      await fsPromises.writeFile(targetPath, payload, {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') {
        // Remove any 0-byte/truncated file created before a mid-write failure
        // (e.g. ENOSPC) so it cannot wedge future prune passes as unreadable.
        await fsPromises.unlink(targetPath).catch(() => {});
      }
      throw writeError;
    }
  }
}

function managedNpmVersionPruneLockPath(
  launcherRoot: string,
  version: string,
): string {
  return path.join(launcherRoot, LEASES_DIR_NAME, `.prune-${version}`);
}

export interface ManagedNpmVersionLease {
  leasePath: string;
  version: string;
  release: () => Promise<void>;
}

export interface AcquireManagedNpmVersionLeaseOptions {
  updateRoot?: string;
  launcherId?: string;
  version?: string;
  pid?: number;
  registerExitHandler?: boolean;
}

function readPinnedLauncherInfo(): {
  launcherId: string;
  version: string;
  updateRoot?: string;
} | null {
  const raw = process.env['QWEN_CODE_MANAGED_NPM_PIN'];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      bootstrap?: unknown;
      version?: unknown;
      updateRoot?: unknown;
    };
    if (
      typeof parsed.bootstrap !== 'string' ||
      typeof parsed.version !== 'string' ||
      semver.valid(parsed.version) !== parsed.version
    ) {
      return null;
    }
    let resolvedBootstrap = parsed.bootstrap;
    try {
      resolvedBootstrap = fs.realpathSync(parsed.bootstrap);
    } catch {
      // Fall back to the recorded bootstrap string if the entry moved.
    }
    return {
      launcherId: launcherId(resolvedBootstrap),
      version: parsed.version,
      ...(typeof parsed.updateRoot === 'string' && parsed.updateRoot.length > 0
        ? { updateRoot: parsed.updateRoot }
        : {}),
    };
  } catch {
    return null;
  }
}

interface ManagedNpmLeaseRecord {
  version: string;
  pid: number;
  pidNs: number | null;
  procStart: string | null;
}

function parseManagedNpmLeaseRecord(
  value: unknown,
  filenamePid: number,
): ManagedNpmLeaseRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['version'] !== 'string' ||
    semver.valid(record['version']) !== record['version'] ||
    record['pid'] !== filenamePid ||
    !Number.isSafeInteger(filenamePid)
  ) {
    return undefined;
  }
  const pidNs = record['pidNs'];
  const procStart = record['procStart'];
  return {
    version: record['version'],
    pid: filenamePid,
    pidNs: typeof pidNs === 'number' && Number.isFinite(pidNs) ? pidNs : null,
    procStart: typeof procStart === 'string' ? procStart : null,
  };
}

type ManagedNpmOwnerState = 'stale' | 'live' | 'unproven';

function classifyManagedNpmOwnerRecord(
  record: ManagedNpmLeaseRecord,
): ManagedNpmOwnerState {
  const ownNamespace = readPidNamespaceId();
  if (
    record.pidNs !== ownNamespace ||
    (process.platform === 'linux' && ownNamespace === null)
  ) {
    return 'unproven';
  }
  if (process.platform !== 'linux') {
    return isSameProcess(record.pid, record.procStart) ? 'live' : 'stale';
  }
  if (
    record.procStart === null ||
    record.procStart.split(':', 1)[0] !== readLocalBootId()
  ) {
    return 'unproven';
  }
  if (!isPidAlive(record.pid)) return 'stale';
  const current = readProcStartToken(record.pid);
  if (current === null) return 'unproven';
  return current !== record.procStart ? 'stale' : 'live';
}

function canReclaimManagedNpmLease(record: ManagedNpmLeaseRecord): boolean {
  return classifyManagedNpmOwnerRecord(record) === 'stale';
}

const STAGING_OWNER_FILE = '.qwen-owner.json';

function writeManagedNpmStagingOwner(
  stagingDir: string,
  version: string,
): void {
  const pidNs = readPidNamespaceId();
  const procStart = readProcStartToken(process.pid);
  if (process.platform === 'linux' && (pidNs === null || procStart === null)) {
    debugLogger.warn(
      'Cannot prove staging ownership without a PID namespace and start token; orphaned staging will be preserved',
    );
    return;
  }
  try {
    fs.writeFileSync(
      path.join(stagingDir, STAGING_OWNER_FILE),
      JSON.stringify({
        version,
        pid: process.pid,
        pidNs,
        procStart,
      }),
      { mode: 0o600, flag: 'wx' },
    );
  } catch (error) {
    debugLogger.warn(
      'Could not record staging owner; pruning will preserve it:',
      error,
    );
  }
}

function inspectStagingOwnerState(
  ownerFile: string,
  filenamePid: number,
  version?: string,
): ManagedNpmOwnerState {
  try {
    const stat = fs.lstatSync(ownerFile);
    if (!stat.isFile() || stat.isSymbolicLink()) return 'unproven';
    const owner = parseManagedNpmLeaseRecord(
      JSON.parse(fs.readFileSync(ownerFile, 'utf8')),
      filenamePid,
    );
    if (!owner || (version !== undefined && owner.version !== version)) {
      return 'unproven';
    }
    return classifyManagedNpmOwnerRecord(owner);
  } catch {
    return 'unproven';
  }
}

function latestStagingMtimeMs(stagingDir: string): number | null {
  try {
    const dirStat = fs.lstatSync(stagingDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    let latest = dirStat.mtimeMs;
    for (const child of [STAGING_OWNER_FILE, 'node_modules', 'package.json']) {
      try {
        const childStat = fs.lstatSync(path.join(stagingDir, child));
        if (childStat.mtimeMs > latest) latest = childStat.mtimeMs;
      } catch {
        // Optional child absent.
      }
    }
    return latest;
  } catch {
    return null;
  }
}

function canReclaimStagingDirectory(
  stagingDir: string,
  version: string,
  filenamePid: number,
  nowMs: number,
  unprovenMinAgeMs: number,
): boolean {
  const state = inspectStagingOwnerState(
    path.join(stagingDir, STAGING_OWNER_FILE),
    filenamePid,
    version,
  );
  if (state === 'stale') return true;
  if (state === 'live') return false;
  // Unproven owners (previous boot, destroyed container, or pre-owner legacy
  // staging) stay protected while fresh and are reclaimed once older than the
  // conservative age bound — well past runNpmInstall's 10-minute hard timeout.
  const latestMtime = latestStagingMtimeMs(stagingDir);
  return latestMtime !== null && nowMs - latestMtime >= unprovenMinAgeMs;
}

function canReclaimTemporaryActiveFile(
  tempActivePath: string,
  filenamePid: number,
  nowMs: number,
  unprovenMinAgeMs: number,
): boolean {
  const state = inspectStagingOwnerState(tempActivePath, filenamePid);
  if (state === 'stale') return true;
  if (state === 'live') return false;
  try {
    const stat = fs.lstatSync(tempActivePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    return nowMs - stat.mtimeMs >= unprovenMinAgeMs;
  } catch {
    return false;
  }
}

async function selectManagedNpmLeaseTarget(
  realLeasesDir: string,
  pid: number,
): Promise<{ path: string; replaceOwned: boolean }> {
  const suffixed = () => ({
    path: path.join(
      realLeasesDir,
      `${pid}-${randomBytes(4).toString('hex')}.json`,
    ),
    replaceOwned: false,
  });
  const bare = path.join(realLeasesDir, `${pid}.json`);
  try {
    const stats = await fsPromises.lstat(bare);
    if (!stats.isFile() || stats.isSymbolicLink()) return suffixed();
    const existing = JSON.parse(
      await fsPromises.readFile(bare, 'utf8'),
    ) as Record<string, unknown>;
    const pidNs = readPidNamespaceId();
    const procStart = readProcStartToken(pid);
    if (
      process.platform === 'linux' &&
      (pidNs === null || procStart === null)
    ) {
      return suffixed();
    }
    if (
      existing['pid'] === pid &&
      existing['pidNs'] === pidNs &&
      existing['procStart'] === procStart
    ) {
      return { path: bare, replaceOwned: true };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path: bare, replaceOwned: false };
    }
  }
  // Never replace a record whose owning process identity cannot be proven.
  return suffixed();
}

/**
 * Registers a lease at `<updateRoot>/<launcherId>/leases/<pid>[-<8hex>].json`
 * with this writer's PID namespace and start token so pruning can preserve
 * live writers in other hosts/namespaces and reclaim only a proven predecessor.
 */
export async function acquireManagedNpmVersionLease(
  options: AcquireManagedNpmVersionLeaseOptions = {},
): Promise<ManagedNpmVersionLease | null> {
  const pin =
    options.launcherId && options.version
      ? {
          launcherId: options.launcherId,
          version: options.version,
          updateRoot: options.updateRoot,
        }
      : readPinnedLauncherInfo();
  if (
    !pin ||
    !LAUNCHER_ID_RE.test(pin.launcherId) ||
    semver.valid(pin.version) !== pin.version
  ) {
    return null;
  }

  const pid =
    typeof options.pid === 'number' &&
    Number.isInteger(options.pid) &&
    options.pid > 0
      ? options.pid
      : process.pid;
  const updateRoot =
    options.updateRoot ??
    pin.updateRoot ??
    process.env['QWEN_CODE_MANAGED_NPM_ROOT'] ??
    path.join(Storage.getGlobalQwenDir(), 'updates', 'npm');
  const launcherRoot = path.join(updateRoot, pin.launcherId);
  const leasesDir = path.join(launcherRoot, LEASES_DIR_NAME);
  let leasePath = '';
  let tmpPath = '';
  let releaseLeaseCreationLock: (() => Promise<void>) | undefined;
  const pidNs = readPidNamespaceId();
  const procStart = readProcStartToken(pid);
  if (process.platform === 'linux' && (pidNs === null || procStart === null)) {
    return null;
  }

  try {
    await fsPromises.mkdir(launcherRoot, { recursive: true, mode: 0o700 });
    const realLauncherRoot = await fsPromises.realpath(launcherRoot);
    const versionDir = path.join(realLauncherRoot, 'versions', pin.version);
    let observedVersionDir:
      | { realPath: string; dev: bigint; ino: bigint }
      | undefined;
    try {
      const stat = await fsPromises.lstat(versionDir, { bigint: true });
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const realVersionDir = await fsPromises.realpath(versionDir);
        if (isStrictlyWithin(realLauncherRoot, realVersionDir)) {
          observedVersionDir = {
            realPath: realVersionDir,
            dev: stat.dev,
            ino: stat.ino,
          };
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
    try {
      const existing = await fsPromises.lstat(leasesDir);
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        return null;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return null;
      }
      // recursive: a concurrent acquirer may have created leases/ between the
      // lstat and this mkdir. A non-recursive mkdir would throw EEXIST for the
      // loser; the outer catch returns null, which the caller may retry after
      // clearing its failed-attempt memo.
      await fs.promises.mkdir(leasesDir, { recursive: true, mode: 0o700 });
    }
    // Re-verify after the (possibly racing) mkdir: leases/ must be a real
    // directory, never a symlink a racer planted to redirect lease writes.
    const leasesStat = await fsPromises.lstat(leasesDir);
    if (!leasesStat.isDirectory() || leasesStat.isSymbolicLink()) {
      return null;
    }
    const realLeasesDir = await fsPromises.realpath(leasesDir);
    if (!isStrictlyWithin(realLauncherRoot, realLeasesDir)) {
      return null;
    }
    const target = await selectManagedNpmLeaseTarget(realLeasesDir, pid);
    leasePath = target.path;
    tmpPath = path.join(
      realLeasesDir,
      `.tmp-${pid}-${randomBytes(4).toString('hex')}`,
    );
    const payload = JSON.stringify({
      version: pin.version,
      pid,
      pidNs,
      procStart,
      startedAt: new Date().toISOString(),
    });
    await fsPromises.writeFile(tmpPath, payload, { mode: 0o600 });
    // This is a same-version lock, so unrelated versions can still start or
    // be pruned concurrently. Do not substitute the launcher-wide active lock.
    releaseLeaseCreationLock = await lockfile.lock(
      managedNpmVersionPruneLockPath(realLauncherRoot, pin.version),
      {
        realpath: false,
        stale: 30_000,
        retries: { retries: 3, minTimeout: 20, maxTimeout: 100 },
        onCompromised: (error) => {
          debugLogger.warn(
            'Managed npm lease creation lock compromised:',
            error,
          );
        },
      },
    );
    // A directory observed before preparation must still be the same object
    // when shared exclusion is acquired and the lease is about to publish.
    if (observedVersionDir) {
      const stat = await fsPromises.lstat(versionDir, { bigint: true });
      const realVersionDir = await fsPromises.realpath(versionDir);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        realVersionDir !== observedVersionDir.realPath ||
        stat.dev !== observedVersionDir.dev ||
        stat.ino !== observedVersionDir.ino
      ) {
        throw new Error(
          'Managed version directory changed before lease publication',
        );
      }
    }
    if (target.replaceOwned) {
      await fsPromises.rename(tmpPath, leasePath);
    } else {
      try {
        await installExclusiveLeaseFile(tmpPath, leasePath, payload);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        leasePath = path.join(
          realLeasesDir,
          `${pid}-${randomBytes(4).toString('hex')}.json`,
        );
        await installExclusiveLeaseFile(tmpPath, leasePath, payload);
      }
      await fsPromises.unlink(tmpPath).catch(() => {});
    }
    tmpPath = '';
  } catch (error) {
    if (tmpPath) {
      await fsPromises.unlink(tmpPath).catch(() => {});
    }
    debugLogger.debug(`Failed to write managed npm version lease:`, error);
    return null;
  } finally {
    if (releaseLeaseCreationLock) {
      await releaseLeaseCreationLock().catch((error) => {
        debugLogger.warn(
          'Failed to release managed npm lease creation lock:',
          error,
        );
      });
    }
  }

  let released = false;
  const onExit = () => {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(leasePath);
    } catch {
      // Best-effort exit cleanup; prune reclaims identity-proven stale leases.
    }
  };
  if (options.registerExitHandler !== false) {
    process.once('exit', onExit);
  }

  return {
    leasePath,
    version: pin.version,
    release: async () => {
      if (released) return;
      released = true;
      if (options.registerExitHandler !== false) {
        process.off('exit', onExit);
      }
      await fsPromises.unlink(leasePath).catch(() => {});
      if (processLeasePath === leasePath) {
        // A released lease must not stay memoized; the next caller may
        // legitimately need to re-acquire protection.
        processLeasePromise = undefined;
        processLeasePath = undefined;
      }
    },
  };
}

let processLeasePromise: Promise<ManagedNpmVersionLease | null> | undefined;
let processLeasePath: string | undefined;

/**
 * Ensures the current process holds at most one managed npm version lease.
 */
export function ensureProcessManagedNpmVersionLease(): Promise<ManagedNpmVersionLease | null> {
  if (!processLeasePromise) {
    processLeasePromise = acquireManagedNpmVersionLease()
      .catch(() => null)
      .then((lease) => {
        // Only a successful lease may stay memoized. Caching a transient
        // failure forever would leave this process unprotected against prune
        // for its whole lifetime with no chance to retry.
        if (!lease) {
          processLeasePromise = undefined;
          return null;
        }
        processLeasePath = lease.leasePath;
        return lease;
      });
  }
  return processLeasePromise;
}

export interface PruneManagedNpmUpdatesOptions {
  /** Managed npm updates root; defaults to `QWEN_CODE_MANAGED_NPM_ROOT` or `~/.qwen/updates/npm`. */
  updateRoot?: string;
  /** Minimum number of newest semver versions to keep per launcher (clamped to >= 1). Default 2. */
  keepVersions?: number;
  /** Minimum age in ms before an unreferenced older version can be pruned. Default 24h. */
  minAgeMs?: number;
  /** When true, report what would be removed without deleting anything. */
  dryRun?: boolean;
  /** Clock seam for tests. */
  now?: () => number;
  /** Override for the running process's pinned launcher/version (defaults to `QWEN_CODE_MANAGED_NPM_PIN`). */
  pinned?: { launcherId: string; version: string } | null;
  /**
   * Diagnostic sink for conditions that hold the pass incomplete. The module's
   * debug logger is a no-op without an active session, which is exactly the
   * daemon cleanup context, so a caller that owns a durable log must inject it
   * or the operator sees a permanently skipped category with no cause.
   */
  onWarning?: (message: string) => void;
}

export interface PruneManagedNpmUpdatesResult {
  removed: number;
  kept: number;
  orphanedStagingRemoved: number;
  reclaimedBytes: number;
  errors: number;
  removedVersions: string[];
  /** True when contention or unreadable state prevented inspecting/pruning every launcher or candidate. */
  incomplete?: boolean;
  incompleteReason?: string;
}

function isStrictlyWithin(parentReal: string, childReal: string): boolean {
  const rel = path.relative(parentReal, childReal);
  return Boolean(
    rel &&
      rel !== '.' &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel),
  );
}

function readPinnedLauncherVersion(): {
  launcherId: string;
  version: string;
} | null {
  const info = readPinnedLauncherInfo();
  if (!info) return null;
  return { launcherId: info.launcherId, version: info.version };
}

interface PruneLeasesResult {
  status: 'ok';
  versions: string[];
}

const LEASE_TMP_FILE_RE = /^\.tmp-([1-9]\d*)-[0-9a-f]{8}$/;
const LEASE_TMP_MAX_AGE_MS = 5 * 60 * 1000;

async function readActiveLeasesForPrune(
  realLauncherRoot: string,
  dryRun: boolean,
  nowMs: number,
  onWarning?: (message: string) => void,
): Promise<PruneLeasesResult | { status: 'unreadable' }> {
  const leasesDir = path.join(realLauncherRoot, LEASES_DIR_NAME);
  let dirStat: fs.Stats;
  try {
    dirStat = await fsPromises.lstat(leasesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        status: 'ok',
        versions: [],
      };
    }
    return { status: 'unreadable' };
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { status: 'unreadable' };
  }
  let realLeasesDir: string;
  try {
    realLeasesDir = await fsPromises.realpath(leasesDir);
  } catch {
    return { status: 'unreadable' };
  }
  if (!isStrictlyWithin(realLauncherRoot, realLeasesDir)) {
    return { status: 'unreadable' };
  }

  let entries: fs.Dirent[];
  try {
    entries = await fsPromises.readdir(realLeasesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        status: 'ok',
        versions: [],
      };
    }
    return { status: 'unreadable' };
  }

  const versions: string[] = [];
  // A lease that cannot be parsed proves nothing about its owner, so it keeps
  // protecting its version (a foreign-namespace process may hold it). That
  // holds the whole launcher's pass incomplete for as long as the file exists,
  // so name the file and the reason: without this the operator sees a
  // permanently skipped updates category with no way to find the cause.
  const unreadableLease = (name: string, reason: string) => {
    const message = `Managed npm lease ${path.join(realLeasesDir, name)} cannot be verified (${reason}); its launcher's versions are preserved and the updates pass stays incomplete until the file is repaired or removed.`;
    debugLogger.warn(message);
    onWarning?.(message);
    return { status: 'unreadable' } as const;
  };
  for (const entry of entries) {
    if (LEASE_TMP_FILE_RE.test(entry.name)) {
      if (!dryRun && entry.isFile() && !entry.isSymbolicLink()) {
        const tmpFilePath = path.join(realLeasesDir, entry.name);
        try {
          const st = await fsPromises.lstat(tmpFilePath);
          if (
            st.isFile() &&
            !st.isSymbolicLink() &&
            nowMs - st.mtimeMs >= LEASE_TMP_MAX_AGE_MS
          ) {
            await fsPromises.unlink(tmpFilePath).catch(() => {});
          }
        } catch {
          // Vanished or transiently unreadable; do not block lease enumeration.
        }
      }
      continue;
    }
    const match = LEASE_FILE_RE.exec(entry.name);
    if (!match) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      return unreadableLease(entry.name, 'not a regular file');
    }
    const leasePath = path.join(realLeasesDir, entry.name);
    let realLeasePath: string;
    try {
      realLeasePath = await fsPromises.realpath(leasePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return unreadableLease(entry.name, 'cannot resolve path');
    }
    if (!isStrictlyWithin(realLeasesDir, realLeasePath)) {
      return unreadableLease(entry.name, 'resolves outside leases/');
    }

    let raw: string;
    try {
      raw = await fsPromises.readFile(realLeasePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return unreadableLease(entry.name, 'cannot read');
    }
    let record: ManagedNpmLeaseRecord | undefined;
    try {
      record = parseManagedNpmLeaseRecord(JSON.parse(raw), Number(match[1]));
    } catch {
      return unreadableLease(entry.name, 'unparseable record');
    }
    if (!record) return unreadableLease(entry.name, 'invalid record');
    if (canReclaimManagedNpmLease(record)) {
      if (!dryRun) {
        await fsPromises.unlink(realLeasePath).catch(() => {});
      }
      continue;
    }
    // Anything that cannot be proven dead protects its version, including
    // foreign namespaces and records that predate identity metadata.
    versions.push(record.version);
  }

  return { status: 'ok', versions };
}

async function readActiveVersionForPrune(
  activeFile: string,
): Promise<
  | { status: 'active'; version: string }
  | { status: 'missing' }
  | { status: 'unreadable' }
> {
  let raw: string;
  try {
    raw = await fsPromises.readFile(activeFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'unreadable' };
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (
      typeof parsed.version === 'string' &&
      semver.valid(parsed.version) === parsed.version
    ) {
      return { status: 'active', version: parsed.version };
    }
    return { status: 'unreadable' };
  } catch {
    return { status: 'unreadable' };
  }
}

/**
 * Reclaims old immutable managed npm update version directories under
 * `~/.qwen/updates/npm/<launcherId>/versions/`.
 *
 * Fail-closed guarantees:
 * - Always protects the active pointer in `active.json`, the currently pinned
 *   running version (`QWEN_CODE_MANAGED_NPM_PIN`), the newest `keepVersions`
 *   versions (at least 1), and any version directory modified within `minAgeMs`.
 * - If `active.json` exists on disk but cannot be read or parsed, skips that
 *   launcher rather than risking deletion of the live version.
 * - Acquires the same `active.json` lock as `activateManagedNpmUpdate` before
 *   deleting so pruning never races with an in-flight activation.
 * - Verifies `realpath` containment under `updateRoot` and `versionsDir` before
 *   every removal.
 */
export async function pruneManagedNpmUpdateVersions(
  options: PruneManagedNpmUpdatesOptions = {},
): Promise<PruneManagedNpmUpdatesResult> {
  const result: PruneManagedNpmUpdatesResult = {
    removed: 0,
    kept: 0,
    orphanedStagingRemoved: 0,
    reclaimedBytes: 0,
    errors: 0,
    removedVersions: [],
  };
  const markIncomplete = (reason: string) => {
    const first = result.incompleteReason === undefined;
    result.incomplete = true;
    result.incompleteReason ??= reason;
    // The daemon's injected log is the only operator-visible sink in this
    // context (the module's debug logger is a no-op without a live session),
    // so every reason must reach it, not only the two call sites that warn.
    if (first) {
      const message = `Managed npm update prune incomplete: ${reason}`;
      debugLogger.warn(message);
      options.onWarning?.(message);
    }
  };
  const warn = (message: string) => {
    debugLogger.warn(message);
    options.onWarning?.(message);
  };

  const dryRun = options.dryRun === true;
  const keepVersions =
    typeof options.keepVersions === 'number' &&
    Number.isFinite(options.keepVersions)
      ? Math.max(1, Math.floor(options.keepVersions))
      : DEFAULT_MANAGED_NPM_KEEP_VERSIONS;
  const minAgeMs =
    typeof options.minAgeMs === 'number' &&
    Number.isFinite(options.minAgeMs) &&
    options.minAgeMs >= 0
      ? options.minAgeMs
      : DEFAULT_MANAGED_NPM_MIN_AGE_MS;
  const orphanMinAgeMs = Math.max(minAgeMs, DEFAULT_MANAGED_NPM_MIN_AGE_MS);
  const nowMs = (options.now ?? Date.now)();
  const updateRoot =
    options.updateRoot ??
    process.env['QWEN_CODE_MANAGED_NPM_ROOT'] ??
    path.join(Storage.getGlobalQwenDir(), 'updates', 'npm');
  const pinned =
    options.pinned !== undefined ? options.pinned : readPinnedLauncherVersion();

  let realUpdateRoot: string;
  try {
    realUpdateRoot = await fsPromises.realpath(updateRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return result;
    }
    debugLogger.warn(
      `Cannot resolve managed npm update root ${updateRoot}:`,
      error,
    );
    result.errors++;
    markIncomplete('managed_updates_unreadable');
    return result;
  }

  let launcherEntries: fs.Dirent[];
  try {
    launcherEntries = await fsPromises.readdir(realUpdateRoot, {
      withFileTypes: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return result;
    }
    debugLogger.warn(
      `Cannot read managed npm update root ${realUpdateRoot}:`,
      error,
    );
    result.errors++;
    markIncomplete('managed_updates_unreadable');
    return result;
  }

  for (const launcherEntry of launcherEntries) {
    if (
      !launcherEntry.isDirectory() ||
      launcherEntry.isSymbolicLink() ||
      !LAUNCHER_ID_RE.test(launcherEntry.name)
    ) {
      continue;
    }

    const launcherRoot = path.join(realUpdateRoot, launcherEntry.name);
    let realLauncherRoot: string;
    try {
      realLauncherRoot = await fsPromises.realpath(launcherRoot);
    } catch (error) {
      // A vanished launcher is ordinary; anything else means this launcher was
      // never examined, so the sweep must not be certified as complete.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.warn(
          `Cannot resolve managed npm launcher ${launcherEntry.name}:`,
          error,
        );
        result.errors++;
        markIncomplete('managed_updates_unreadable');
      }
      continue;
    }
    if (!isStrictlyWithin(realUpdateRoot, realLauncherRoot)) {
      // A well-formed launcher whose real path leaves the update root was never
      // examined; certifying the pass would seal the retry for a full interval.
      result.errors++;
      markIncomplete('managed_updates_unreadable');
      continue;
    }

    const versionsDir = path.join(realLauncherRoot, 'versions');
    let versionsStat: fs.Stats;
    try {
      versionsStat = await fsPromises.lstat(versionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.warn(
          `Cannot stat managed npm versions directory ${versionsDir}:`,
          error,
        );
        result.errors++;
        markIncomplete('managed_updates_unreadable');
      }
      continue;
    }
    if (!versionsStat.isDirectory() || versionsStat.isSymbolicLink()) {
      // The versions tree of a well-formed launcher is not a real directory, so
      // none of its versions were examined. Same rule as the read failures
      // above: an unexamined launcher must not certify the pass.
      warn(`Managed npm versions path is not a real directory: ${versionsDir}`);
      result.errors++;
      markIncomplete('managed_updates_unreadable');
      continue;
    }
    let realVersionsDir: string;
    try {
      realVersionsDir = await fsPromises.realpath(versionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.warn(
          `Cannot resolve managed npm versions directory ${versionsDir}:`,
          error,
        );
        result.errors++;
        markIncomplete('managed_updates_unreadable');
      }
      continue;
    }
    if (!isStrictlyWithin(realLauncherRoot, realVersionsDir)) {
      result.errors++;
      markIncomplete('managed_updates_unreadable');
      continue;
    }

    const activeFile = path.join(realLauncherRoot, 'active.json');
    let release: (() => Promise<void>) | undefined;
    let lockCompromised = false;
    if (!dryRun) {
      try {
        release = await lockfile.lock(activeFile, {
          realpath: false,
          stale: 30_000,
          retries: { retries: 3, minTimeout: 20, maxTimeout: 100 },
          onCompromised: (err) => {
            lockCompromised = true;
            markIncomplete('managed_updates_busy');
            debugLogger.warn('managed npm update prune lock compromised:', err);
          },
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
          debugLogger.debug(
            `Skipping managed npm update prune for ${launcherEntry.name}: lock held`,
          );
          markIncomplete('managed_updates_busy');
          continue;
        }
        debugLogger.warn(
          `Failed to acquire prune lock for ${launcherEntry.name}:`,
          error,
        );
        result.errors++;
        markIncomplete('managed_updates_unreadable');
        continue;
      }
    }

    try {
      const activeRead = await readActiveVersionForPrune(activeFile);
      if (activeRead.status === 'unreadable') {
        debugLogger.warn(
          `Skipping managed npm update prune for ${launcherEntry.name}: unreadable active.json`,
        );
        markIncomplete('managed_updates_unreadable');
        continue;
      }

      const leasesRead = await readActiveLeasesForPrune(
        realLauncherRoot,
        dryRun,
        nowMs,
        options.onWarning,
      );
      if (leasesRead.status === 'unreadable') {
        warn(
          `Skipping managed npm update prune for ${launcherEntry.name}: unreadable live lease`,
        );
        markIncomplete('managed_updates_unreadable');
        continue;
      }

      // Reclaim orphaned temporary activation payloads (`active.json.<pid>[-<8hex>]`).
      try {
        const launcherDirEntries = await fsPromises.readdir(realLauncherRoot, {
          withFileTypes: true,
        });
        for (const launcherChild of launcherDirEntries) {
          const tempActiveMatch = TEMP_ACTIVE_FILE_RE.exec(launcherChild.name);
          if (
            !launcherChild.isFile() ||
            launcherChild.isSymbolicLink() ||
            !tempActiveMatch
          ) {
            continue;
          }
          const tempActivePath = path.join(
            realLauncherRoot,
            launcherChild.name,
          );
          if (
            !canReclaimTemporaryActiveFile(
              tempActivePath,
              Number(tempActiveMatch[1]),
              nowMs,
              orphanMinAgeMs,
            )
          ) {
            continue;
          }
          try {
            const realTempActive = await fsPromises.realpath(tempActivePath);
            if (!isStrictlyWithin(realLauncherRoot, realTempActive)) {
              continue;
            }
            const bytes = await measurePathBytes(realTempActive);
            if (!dryRun) {
              await fsPromises.unlink(realTempActive);
            }
            result.orphanedStagingRemoved++;
            result.reclaimedBytes += bytes;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
              debugLogger.warn(
                `Failed to prune orphaned temporary active file ${tempActivePath}:`,
                error,
              );
              result.errors++;
            }
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          debugLogger.warn(
            `Cannot scan launcher root ${realLauncherRoot} for temporary active files:`,
            error,
          );
          result.errors++;
        }
      }

      let entries: fs.Dirent[];
      try {
        entries = await fsPromises.readdir(realVersionsDir, {
          withFileTypes: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          result.errors++;
          markIncomplete('managed_updates_unreadable');
        }
        continue;
      }

      const validVersions: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          continue;
        }
        const stagingMatch = ORPHAN_STAGING_RE.exec(entry.name);
        const stagingPid = stagingMatch ? Number(stagingMatch[2]) : 0;
        // A same-PID lease elsewhere cannot prove this directory's creator.
        if (
          stagingMatch &&
          semver.valid(stagingMatch[1]) === stagingMatch[1] &&
          canReclaimStagingDirectory(
            path.join(realVersionsDir, entry.name),
            stagingMatch[1],
            stagingPid,
            nowMs,
            orphanMinAgeMs,
          )
        ) {
          const stagingPath = path.join(realVersionsDir, entry.name);
          try {
            const realStaging = await fsPromises.realpath(stagingPath);
            if (!isStrictlyWithin(realVersionsDir, realStaging)) {
              continue;
            }
            const bytes = await measurePathBytes(realStaging);
            if (!dryRun) {
              await fsPromises.rm(realStaging, {
                recursive: true,
                force: true,
              });
            }
            result.orphanedStagingRemoved++;
            result.reclaimedBytes += bytes;
          } catch (error) {
            debugLogger.warn(
              `Failed to prune orphaned staging dir ${stagingPath}:`,
              error,
            );
            result.errors++;
          }
          continue;
        }

        if (semver.valid(entry.name) === entry.name) {
          validVersions.push(entry.name);
        }
      }

      validVersions.sort((a, b) => semver.rcompare(a, b));

      const protectedVersions = new Set<string>(
        validVersions.slice(0, keepVersions),
      );
      if (activeRead.status === 'active') {
        protectedVersions.add(activeRead.version);
      }
      if (pinned && pinned.launcherId === launcherEntry.name) {
        protectedVersions.add(pinned.version);
      }
      for (const leasedVersion of leasesRead.versions) {
        protectedVersions.add(leasedVersion);
      }

      for (const version of validVersions) {
        if (lockCompromised) {
          markIncomplete('managed_updates_busy');
          break;
        }
        if (protectedVersions.has(version)) {
          result.kept++;
          continue;
        }
        const versionDir = path.join(realVersionsDir, version);
        let realVersionDir: string;
        let versionStat: fs.Stats;
        try {
          const lst = await fsPromises.lstat(versionDir);
          if (!lst.isDirectory() || lst.isSymbolicLink()) {
            continue;
          }
          realVersionDir = await fsPromises.realpath(versionDir);
          if (!isStrictlyWithin(realVersionsDir, realVersionDir)) {
            continue;
          }
          versionStat = await fsPromises.stat(realVersionDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            result.errors++;
          }
          continue;
        }

        if (nowMs - versionStat.mtimeMs < minAgeMs) {
          result.kept++;
          continue;
        }

        try {
          const bytes = await measurePathBytes(realVersionDir);
          if (!dryRun) {
            const leasesDir = path.join(realLauncherRoot, LEASES_DIR_NAME);
            try {
              await fsPromises.mkdir(leasesDir, {
                recursive: true,
                mode: 0o700,
              });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
              }
            }
            const leasesStat = await fsPromises.lstat(leasesDir);
            if (!leasesStat.isDirectory() || leasesStat.isSymbolicLink()) {
              markIncomplete('managed_updates_unreadable');
              result.kept++;
              continue;
            }
            const realLeasesDir = await fsPromises.realpath(leasesDir);
            if (!isStrictlyWithin(realLauncherRoot, realLeasesDir)) {
              markIncomplete('managed_updates_unreadable');
              result.kept++;
              continue;
            }
            let releaseVersionPruneLock: (() => Promise<void>) | undefined;
            try {
              releaseVersionPruneLock = await lockfile.lock(
                managedNpmVersionPruneLockPath(realLauncherRoot, version),
                {
                  realpath: false,
                  stale: 30_000,
                  retries: { retries: 3, minTimeout: 20, maxTimeout: 100 },
                  onCompromised: (error) => {
                    lockCompromised = true;
                    markIncomplete('managed_updates_busy');
                    debugLogger.warn(
                      `Managed npm prune lock for ${version} compromised:`,
                      error,
                    );
                  },
                },
              );
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
                debugLogger.debug(
                  `Deferring managed npm update prune for ${version}: version lock is held`,
                );
                markIncomplete('managed_updates_busy');
                result.kept++;
                continue;
              }
              debugLogger.warn(
                `Failed to acquire prune lock for ${version}:`,
                error,
              );
              result.errors++;
              markIncomplete('managed_updates_unreadable');
              continue;
            }
            try {
              const [freshActive, freshLeases] = await Promise.all([
                readActiveVersionForPrune(activeFile),
                readActiveLeasesForPrune(
                  realLauncherRoot,
                  false,
                  nowMs,
                  options.onWarning,
                ),
              ]);
              if (
                freshActive.status === 'unreadable' ||
                freshLeases.status === 'unreadable' ||
                lockCompromised
              ) {
                debugLogger.warn(
                  `Stopping managed npm update prune for ${launcherEntry.name}: protection state unavailable before removing ${version}`,
                );
                markIncomplete(
                  lockCompromised
                    ? 'managed_updates_busy'
                    : 'managed_updates_unreadable',
                );
                break;
              }
              if (
                (freshActive.status === 'active' &&
                  freshActive.version === version) ||
                freshLeases.versions.includes(version)
              ) {
                protectedVersions.add(version);
                result.kept++;
                continue;
              }
              await fs.promises.rm(realVersionDir, {
                recursive: true,
                force: true,
              });
            } finally {
              if (releaseVersionPruneLock) {
                await releaseVersionPruneLock().catch((error) => {
                  debugLogger.warn(
                    `Failed to release prune lock for ${version}:`,
                    error,
                  );
                });
              }
            }
          }
          result.removed++;
          result.reclaimedBytes += bytes;
          result.removedVersions.push(version);
        } catch (error) {
          debugLogger.warn(
            `Failed to prune managed npm update version ${versionDir}:`,
            error,
          );
          result.errors++;
        }
      }
    } finally {
      if (release) {
        await release().catch((error) => {
          debugLogger.warn('Failed to release managed npm prune lock:', error);
        });
      }
    }
  }

  // Any per-item failure means the sweep did not finish cleanly, so the caller
  // must not stamp its throttle marker on the strength of a partial pass.
  if (result.errors > 0) {
    markIncomplete('managed_updates_removal_failed');
  }

  return result;
}
