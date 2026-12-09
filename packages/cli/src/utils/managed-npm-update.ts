/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  nativePlatformPackageName,
  resolveNativePlatformPackageRoot,
} from '@qwen-code/qwen-code-core/utils/native-platform-package.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import semver from 'semver';
import { getNpmCliPath } from './installationInfo.js';
import { getNpmNodePath } from './npm-runtime.js';

const PACKAGE_NAME = '@qwen-code/qwen-code';
const debugLogger = createDebugLogger('MANAGED_NPM_UPDATE');
const execFileAsync = promisify(execFile);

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

function processDoesNotExist(pidText: string): boolean {
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function readDirectoryEntries(directory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

function cleanupOrphanedManagedNpmUpdateArtifacts(
  launcherRoot: string,
  versionsDir: string,
): void {
  for (const entry of readDirectoryEntries(versionsDir)) {
    const match = /^\.(.+)-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      !match ||
      semver.valid(match[1]) !== match[1] ||
      !processDoesNotExist(match[2])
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
    const match = /^active\.json\.([1-9]\d*)$/.exec(entry.name);
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !match ||
      !processDoesNotExist(match[1])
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

const HOST_REPLACE_FLAG = '--replace-registry-host=never';

// npm's `replace-registry-host=npmjs` default rewrites `registry.npmjs.org`
// tarball URLs onto the top-level registry. A pass-through proxy relies on that
// rewrite to keep downloads inside the network, so `never` may only be forced
// when a scoped registry actually routes this scope elsewhere.
// The install runs in stagingDir, so a relative userconfig must be pinned to
// the launcher's cwd before either the probe or the install reads it.
function resolveUserConfigEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of ['NPM_CONFIG_USERCONFIG', 'npm_config_userconfig']) {
    const configured = env[key];
    if (configured) env[key] = path.resolve(configured);
  }
  return env;
}

function hasScopedQwenRegistry(cwd: string): boolean {
  const fromEnv = Object.entries(process.env)
    .find(
      ([key]) => key.toLowerCase() === 'npm_config_@qwen-code:registry',
    )?.[1]
    ?.trim();
  // An empty env value does not override npmrc, so only a non-empty one settles
  // the question without asking npm.
  if (fromEnv) return true;
  try {
    const nodePath = getNpmNodePath();
    const output = execFileSync(
      nodePath,
      [
        getNpmCliPath(nodePath, process.platform),
        'config',
        'get',
        '@qwen-code:registry',
        // `config get` aborts with ENOWORKSPACES when the cwd resolves inside
        // an npm workspace, which would silently disable the scoped fix.
        '--no-workspaces',
      ],
      {
        // npm reads project config from the cwd it runs in, so the probe must
        // resolve in the install's directory — a project `.npmrc` next to the
        // CLI is not config the install will ever see.
        cwd,
        env: resolveUserConfigEnv({ ...process.env }),
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim();
    return output !== '' && output !== 'undefined' && output !== 'null';
  } catch {
    // Undeterminable: keep npm's default rewrite rather than rerouting a
    // mirror the operator configured.
    return false;
  }
}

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

async function readInstalledManifest(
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
        `Installed package is missing platform native package ${nativeSpec.packageName}@${nativeSpec.version}`,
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
      // With a scoped `@qwen-code:registry`, npm's default host replacement
      // pulls this scope's tarballs back onto the top-level mirror, which 404s
      // while that mirror has not synced the version. Decided here, before the
      // spec, so the `--prefer-online` retry inherits the same choice.
      ...(hasScopedQwenRegistry(stagingDir) ? [HOST_REPLACE_FLAG] : []),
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
  const env = resolveUserConfigEnv({ ...process.env });
  let installArgs: readonly string[] = update.installArgs;
  try {
    try {
      await runNpmInstall(installArgs, update.stagingDir, env, spawnFn);
    } catch (error) {
      if (!installArgs.includes(HOST_REPLACE_FLAG)) throw error;
      // A scoped registry that is itself a pass-through proxy relies on npm's
      // default rewrite to keep tarballs on that proxy. Retry once without the
      // override instead of failing closed on an egress-restricted network.
      debugLogger.warn(
        `Managed update install failed with ${HOST_REPLACE_FLAG}; retrying once with npm's default registry-host rewrite`,
      );
      installArgs = installArgs.filter((arg) => arg !== HOST_REPLACE_FLAG);
      await runNpmInstall(installArgs, update.stagingDir, env, spawnFn);
    }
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
        ...installArgs.slice(0, -1),
        '--prefer-online',
        `${PACKAGE_NAME}@${version}`,
        `${nativeSpec.packageName}@${nativeSpec.version}`,
      ];
      try {
        await runNpmInstall(retryArgs, update.stagingDir, env, spawnFn);
      } catch (error) {
        throw new Error(
          `Platform native package ${nativeSpec.packageName}@${nativeSpec.version} could not be installed (your npm registry mirror may not have synced it yet; wait for the mirror to sync, or configure \`@qwen-code:registry=https://registry.npmjs.org\` in ~/.npmrc): ${error instanceof Error ? error.message : String(error)}`,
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

    const temporaryActivePath = `${activeFile}.${process.pid}`;
    try {
      await fsPromises.writeFile(
        temporaryActivePath,
        JSON.stringify({
          version,
          bootstrap: resolvedBootstrapPath,
          baseVersion: base.version,
          bootstrapCtimeMs: base.ctimeMs,
        }),
        { mode: 0o600 },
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

// ponytail: immutable versions are retained because a live older session may
// still import them; add measured, lease-based GC only if disk use warrants it.
