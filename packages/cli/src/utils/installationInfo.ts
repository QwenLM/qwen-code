/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isGitRepository } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  isBunRuntime,
  type JsRuntime,
} from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { getNpmCliPackage, getNpmNodePath } from './npm-runtime.js';

export enum PackageManager {
  NPM = 'npm',
  YARN = 'yarn',
  PNPM = 'pnpm',
  PNPX = 'pnpx',
  BUN = 'bun',
  BUNX = 'bunx',
  HOMEBREW = 'homebrew',
  STANDALONE = 'standalone',
  NPX = 'npx',
  UNKNOWN = 'unknown',
}

export function getNpmCliPath(
  nodePath = getNpmNodePath(),
  platform = process.platform,
): string {
  if (platform === 'win32') {
    const bundledNpmCliJs = path.win32.join(
      path.win32.dirname(nodePath),
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
    // Prefer the npm the user actually runs over the copy bundled with Node.
    // `npm install -g npm` installs into npm's global prefix, which on Windows
    // is disjoint from the Node install directory (%APPDATA%\npm by default),
    // so the bundled copy can lag major versions behind `npm --version`
    // forever. The npm.cmd shim next to node.exe resolves that prefix and
    // prefers the same file; mirror that preference in-process, without a shell
    // and without a subprocess, because getNpmCliPath also runs on non-async
    // paths (handleAutoUpdate, managed-npm-update).
    //
    // Use only the default prefix. The project .env loader blocks
    // npm_config_prefix but allows npm_config_global_prefix. Ignore both
    // variables and avoid consulting project .npmrc when choosing the script
    // that Node runs for update checks and staged installs.
    //
    // APPDATA is the same class of input, so it is guarded twice rather than
    // trusted: it is a hardcoded project-.env rejection (shared-env-keys.ts
    // PROJECT_ENV_HARDCODED_EXCLUSIONS), and only a fully qualified drive or
    // UNC path can select a file here. UNC roots preserve roaming profiles;
    // drive-relative roots would depend on the caller's current drive, which
    // can differ between the probe and the spawn that follows it.
    //
    // A machine that never self-updated npm has no such file, so the probe falls
    // through to the bundled copy and behaviour is unchanged.
    const appData = process.env['APPDATA'];
    if (
      appData &&
      path.win32.isAbsolute(appData) &&
      path.win32.parse(appData).root.length > 1
    ) {
      const userNpmCliJs = path.win32.join(
        appData,
        'npm',
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js',
      );
      if (fs.existsSync(userNpmCliJs)) {
        debugLogger.debug(
          `getNpmCliPath: win32 using the npm in the global prefix at ${userNpmCliJs}`,
        );
        return userNpmCliJs;
      }
    }
    debugLogger.debug(
      `getNpmCliPath: win32 using the npm bundled with node at ${bundledNpmCliJs}`,
    );
    return bundledNpmCliJs;
  }
  // Prefer the npm symlink that sits next to the node binary and resolve it to
  // the real npm-cli.js. On split layouts where npm is not adjacent to node,
  // fall back to the conventional `<prefix>/lib/node_modules/npm` location
  // instead of throwing synchronously — getNpmCliPath is called from a
  // non-async site (handleAutoUpdate), and a returned best-effort path lets the
  // downstream spawn surface any failure through its 'error' handler.
  //
  // Node version managers (mise, asdf, proto) may replace bin/npm with a shell
  // wrapper instead of a symlink to npm-cli.js. Validate the resolved path is a
  // .js file before returning it; otherwise use the conventional fallback.
  //
  // This branch is POSIX-only; pin path.posix (not the host-default path) so the
  // separator stays correct even when a caller passes an explicit `platform`
  // that differs from the host, e.g. getNpmCliPath('/usr/bin/node', 'linux') on
  // a Windows host.
  const npmCliJs = path.posix.join(
    path.posix.dirname(nodePath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const adjacentNpm = path.posix.join(path.posix.dirname(nodePath), 'npm');
  try {
    const resolved = fs.realpathSync(adjacentNpm);
    if (resolved.endsWith('.js')) return resolved;
    return npmCliJs;
  } catch {
    return npmCliJs;
  }
}

const debugLogger = createDebugLogger('INSTALLATION_INFO');
const STANDALONE_UNIX_INSTALLER =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh';
const STANDALONE_WINDOWS_INSTALLER =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1';
// Both the detector message and the formatter's split read this one constant.
// The sentence must stay byte-identical to the i18n catalogue key in
// locales/*.js; the trailing space separates the interpolated command and is
// trimmed from the line handed to t().
const STANDALONE_UPDATE_PREFIX =
  'Standalone install detected. Please rerun the standalone installer to update: ';

function getStandaloneInstallerUrl(): string {
  return process.platform === 'win32'
    ? STANDALONE_WINDOWS_INSTALLER
    : STANDALONE_UNIX_INSTALLER;
}

export function resolveUpdateCommand(
  updateCommand: string,
  latestVersion: string,
): string {
  const isNightly = latestVersion.includes('nightly');
  return updateCommand.replace(
    '@latest',
    isNightly ? '@nightly' : `@${latestVersion}`,
  );
}

export function formatUpdateInstructions(
  installationInfo: InstallationInfo,
  latestVersion: string,
): string[] {
  const lines: string[] = [];

  if (installationInfo.updateMessage && !installationInfo.updateCommand) {
    lines.push(
      ...formatUpdateMessage(installationInfo.updateMessage, latestVersion),
    );
  }

  if (installationInfo.updateCommand) {
    const updateCmd = resolveUpdateCommand(
      installationInfo.updateCommand,
      latestVersion,
    );
    lines.push('Run the following to update:', `  ${updateCmd}`);
  } else if (!installationInfo.updateMessage) {
    lines.push('Manual update required. Please reinstall Qwen Code.');
  }

  return lines;
}

function formatUpdateMessage(
  updateMessage: string,
  latestVersion: string,
): string[] {
  const message = resolveUpdateCommand(updateMessage, latestVersion);

  const sudoPrefix = 'Update requires sudo. Please run: ';
  if (message.startsWith(sudoPrefix)) {
    return [
      'Update requires sudo. Please run:',
      `  ${message.slice(sudoPrefix.length)}`,
    ];
  }

  if (message.startsWith(STANDALONE_UPDATE_PREFIX)) {
    return [
      STANDALONE_UPDATE_PREFIX.trimEnd(),
      ` ${message.slice(STANDALONE_UPDATE_PREFIX.length)}`,
    ];
  }

  return [message];
}

export interface InstallationInfo {
  packageManager: PackageManager;
  isGlobal: boolean;
  isStandalone?: boolean;
  standaloneDir?: string;
  updateCommand?: string;
  updateMessage?: string;
}

const execFileAsync = promisify(childProcess.execFile);

// Slow hosts must not hang startup on this lookup.
const HOMEBREW_INFO_TIMEOUT_MS = 5000;

/**
 * Best-effort lookup of the newest formula version visible in local Homebrew
 * metadata. While the homebrew-core formula lags the npm `latest` tag,
 * `brew upgrade` is a no-op, and an npm-based "update available"
 * notification would repeat on every startup with no way to clear it
 * (#9493). Callers use this to decide whether a Homebrew install can
 * actually be updated before notifying.
 *
 * Returns null when the version cannot be determined (brew missing,
 * timeout, unexpected output); callers keep the legacy notify behavior in
 * that case rather than silently hiding a real update.
 */
export async function getHomebrewLatestVersion(
  formula = 'qwen-code',
  run: typeof execFileAsync = execFileAsync,
): Promise<string | null> {
  try {
    const { stdout } = await run(
      'brew',
      ['info', '--json=v2', '--formula', formula],
      { encoding: 'utf8', timeout: HOMEBREW_INFO_TIMEOUT_MS },
    );
    const parsed = JSON.parse(String(stdout)) as {
      formulae?: Array<{ versions?: { stable?: unknown } }>;
    };
    const stable = parsed.formulae?.[0]?.versions?.stable;
    return typeof stable === 'string' && stable.length > 0 ? stable : null;
  } catch (error) {
    debugLogger.warn('Failed to query Homebrew formula version:', error);
    return null;
  }
}

export function isAotPreview(): boolean {
  return process.execPath.endsWith('/lib/qwen-aot') && isBunRuntime();
}

export function getInstallationInfo(
  projectRoot: string,
  isAutoUpdateEnabled: boolean,
): InstallationInfo {
  if (isAotPreview()) {
    return (
      getStandaloneInstallInfo(process.execPath, isAutoUpdateEnabled) ?? {
        packageManager: PackageManager.UNKNOWN,
        isGlobal: false,
        updateMessage:
          'AOT installation is incomplete. Reinstall the preview archive.',
      }
    );
  }
  const cliPath = process.argv[1];
  if (!cliPath) {
    return { packageManager: PackageManager.UNKNOWN, isGlobal: false };
  }

  try {
    // Normalize path separators to forward slashes for consistent matching.
    const realPath = fs.realpathSync(cliPath).replace(/\\/g, '/');
    const normalizedProjectRoot = projectRoot?.replace(/\\/g, '/');
    const isGit = isGitRepository(process.cwd());

    // Check for local git clone first
    if (
      isGit &&
      normalizedProjectRoot &&
      isSamePathOrInside(realPath, normalizedProjectRoot) &&
      !realPath.includes('/node_modules/')
    ) {
      return {
        packageManager: PackageManager.UNKNOWN, // Not managed by a package manager in this sense
        isGlobal: false,
        updateMessage:
          'Running from a local git clone. Please update with "git pull".',
      };
    }

    // Check for npx/pnpx
    if (realPath.includes('/.npm/_npx') || realPath.includes('/npm/_npx')) {
      return {
        packageManager: PackageManager.NPX,
        isGlobal: false,
        updateMessage: 'Running via npx, update not applicable.',
      };
    }
    if (realPath.includes('/.pnpm/_pnpx')) {
      return {
        packageManager: PackageManager.PNPX,
        isGlobal: false,
        updateMessage: 'Running via pnpx, update not applicable.',
      };
    }

    const standaloneInfo = getStandaloneInstallInfo(
      realPath,
      isAutoUpdateEnabled,
    );
    if (standaloneInfo) {
      return standaloneInfo;
    }

    const npmCliPackage = getNpmCliPackage(realPath);
    const npmPackage = npmCliPackage?.name ?? '@qwen-code/qwen-code';
    const isDualEngine = npmCliPackage?.isDualEngine ?? false;

    // Check for Homebrew
    if (process.platform === 'darwin' && !isDualEngine) {
      try {
        // We do not support homebrew for now, keep forward compatibility for future use
        childProcess.execSync('brew list -1 | grep -q "^qwen-code$"', {
          stdio: 'ignore',
        });
        return {
          packageManager: PackageManager.HOMEBREW,
          isGlobal: true,
          updateMessage:
            'Installed via Homebrew. Please update with "brew upgrade".',
        };
      } catch (_error) {
        // continue to the next check
      }
    }

    // Check for pnpm
    if (realPath.includes('/.pnpm/global')) {
      const updateCommand = `pnpm add -g ${npmPackage}@latest`;
      return {
        packageManager: PackageManager.PNPM,
        isGlobal: true,
        updateCommand,
        updateMessage: isAutoUpdateEnabled
          ? 'Installed with pnpm. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
      };
    }

    // Check for yarn
    if (realPath.includes('/.yarn/global')) {
      const updateCommand = `yarn global add ${npmPackage}@latest`;
      return {
        packageManager: PackageManager.YARN,
        isGlobal: true,
        updateCommand,
        updateMessage: isAutoUpdateEnabled
          ? 'Installed with yarn. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
      };
    }

    // Check for bun
    if (realPath.includes('/.bun/install/cache')) {
      return {
        packageManager: PackageManager.BUNX,
        isGlobal: false,
        updateMessage: 'Running via bunx, update not applicable.',
      };
    }
    if (realPath.includes('/.bun/bin')) {
      const updateCommand = `bun add -g ${npmPackage}@latest`;
      return {
        packageManager: PackageManager.BUN,
        isGlobal: true,
        updateCommand,
        updateMessage: isAutoUpdateEnabled
          ? 'Installed with bun. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
      };
    }

    // Check for local install
    if (
      normalizedProjectRoot &&
      isSamePathOrInside(realPath, `${normalizedProjectRoot}/node_modules`)
    ) {
      let pm = PackageManager.NPM;
      if (fs.existsSync(path.join(projectRoot, 'yarn.lock'))) {
        pm = PackageManager.YARN;
      } else if (fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) {
        pm = PackageManager.PNPM;
      } else if (fs.existsSync(path.join(projectRoot, 'bun.lockb'))) {
        pm = PackageManager.BUN;
      }
      return {
        packageManager: pm,
        isGlobal: false,
        updateMessage:
          "Locally installed. Please update via your project's package.json.",
      };
    }

    // Check if the npm global package directory is writable to determine
    // whether `npm install -g` would require sudo.
    const npmPackageDir = path.dirname(path.dirname(realPath));
    let npmPrefixWritable = false;
    try {
      fs.accessSync(npmPackageDir, fs.constants.W_OK);
      npmPrefixWritable = true;
    } catch {
      // Not writable (e.g., /usr/local/lib/node_modules owned by root)
    }

    if (!npmPrefixWritable) {
      // The npm global prefix requires sudo. Do NOT silently migrate to the
      // standalone installer here: that swaps in a bundled Node runtime which
      // can be incompatible with the host (e.g. an older glibc), breaking users
      // who were updating fine via npm. Keep npm installs on npm and ask the
      // user to update with sudo instead. No updateCommand is returned so the
      // auto-updater does not attempt an unattended sudo.
      return {
        packageManager: PackageManager.NPM,
        isGlobal: true,
        updateMessage: `Update requires sudo. Please run: sudo npm install -g ${npmPackage}@latest`,
      };
    }

    const updateCommand = `npm install -g ${npmPackage}@latest`;
    return {
      packageManager: PackageManager.NPM,
      isGlobal: true,
      // The managed npm updater stages only the single-engine 0.x package.
      updateCommand: isDualEngine ? undefined : updateCommand,
      updateMessage:
        isAutoUpdateEnabled && !isDualEngine
          ? 'Installed with npm. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
    };
  } catch (error) {
    debugLogger.error('Failed to detect installation info:', error);
    return { packageManager: PackageManager.UNKNOWN, isGlobal: false };
  }
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '') || '/';
}

function isSamePathOrInside(candidate: string, parent: string): boolean {
  const normalizedCandidate = stripTrailingSlashes(candidate);
  const normalizedParent = stripTrailingSlashes(parent);
  if (normalizedParent === '/') {
    return normalizedCandidate === '/' || normalizedCandidate.startsWith('/');
  }
  return (
    normalizedCandidate === normalizedParent ||
    normalizedCandidate.startsWith(`${normalizedParent}/`)
  );
}

function getStandaloneInstallInfo(
  realPath: string,
  isAutoUpdateEnabled: boolean,
): InstallationInfo | null {
  const installDir = standaloneInstallDirForCliPath(realPath);
  if (
    !installDir ||
    !isStandaloneInstallDir(installDir, realPath.endsWith('/lib/qwen-aot'))
  ) {
    return null;
  }

  const installerUrl = getStandaloneInstallerUrl();
  const updateCommand =
    process.platform === 'win32'
      ? `powershell -ExecutionPolicy Bypass -c "irm ${installerUrl} | iex"`
      : `curl -fsSL ${installerUrl} | bash`;

  return {
    packageManager: PackageManager.STANDALONE,
    isGlobal: true,
    isStandalone: true,
    standaloneDir: installDir,
    updateMessage: realPath.endsWith('/lib/qwen-aot')
      ? isAutoUpdateEnabled
        ? 'Standalone install detected. Attempting to automatically update now...'
        : 'Use the preview bin/qwen update to update from the isolated Bun AOT preview channel.'
      : isAutoUpdateEnabled
        ? 'Standalone install detected. Attempting to automatically update now...'
        : `${STANDALONE_UPDATE_PREFIX}${updateCommand}`,
  };
}

function standaloneInstallDirForCliPath(realPath: string): string | null {
  const normalized = realPath.replace(/\\/g, '/');
  const suffix = normalized.endsWith('/lib/qwen-aot')
    ? '/lib/qwen-aot'
    : '/lib/cli.js';
  if (!normalized.endsWith(suffix)) {
    return null;
  }
  return realPath.slice(0, -suffix.length);
}

function isStandaloneInstallDir(installDir: string, aot: boolean): boolean {
  try {
    const manifestPath = path.join(installDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return false;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name?: unknown;
      target?: unknown;
      runtime?: unknown;
      flavor?: unknown;
    };
    // Manifest format is produced by writeManifest in create-standalone-package.js.
    if (
      manifest.name !== '@qwen-code/qwen-code' ||
      typeof manifest.target !== 'string' ||
      !isStandaloneTargetForCurrentPlatform(manifest.target)
    ) {
      return false;
    }

    if (aot || manifest.flavor === 'bun-aot-preview') {
      return (
        aot &&
        manifest.flavor === 'bun-aot-preview' &&
        manifest.runtime === 'bun' &&
        manifest.target === process.platform + '-' + process.arch &&
        hasStandaloneArchiveLayout(installDir, manifest.target, 'bun', true)
      );
    }
    const runtime: JsRuntime = manifest.runtime === 'bun' ? 'bun' : 'node';
    // Installs from before the v0.18.1 entry-point floor only have the
    // installer's launcher; later archives ship the entry point plus the
    // bundled runtime.
    return (
      hasStandaloneLauncherLayout(installDir, manifest.target, runtime) ||
      hasStandaloneArchiveLayout(installDir, manifest.target, runtime)
    );
  } catch (err) {
    debugLogger.error('Standalone detection failed:', installDir, err);
    return false;
  }
}

/**
 * Resolves the launcher, bundled-runtime and entry-point paths of a standalone
 * installation for the given target and runtime flavor. The layout is produced
 * by scripts/create-standalone-package.js (writeShims and the runtime
 * installer); keep this in sync when that layout changes.
 */
export function standaloneRuntimePaths(
  installDir: string,
  target: string,
  runtime: JsRuntime,
): { launcher: string; interpreter: string; entryPoint: string } {
  const isWindowsTarget = target.startsWith('win');
  return {
    launcher: isWindowsTarget
      ? path.join(installDir, 'bin', 'qwen.cmd')
      : path.join(installDir, 'bin', 'qwen'),
    interpreter: isWindowsTarget
      ? path.join(installDir, runtime, `${runtime}.exe`)
      : path.join(installDir, runtime, 'bin', runtime),
    entryPoint: path.join(installDir, 'lib', 'cli-entry.js'),
  };
}

function hasStandaloneLauncherLayout(
  installDir: string,
  target: string,
  runtime: JsRuntime,
): boolean {
  const { launcher, interpreter } = standaloneRuntimePaths(
    installDir,
    target,
    runtime,
  );
  return (
    fs.existsSync(launcher) &&
    fs.existsSync(interpreter) &&
    isStandaloneRuntimeFile(launcher) &&
    isStandaloneRuntimeFile(interpreter)
  );
}

/**
 * Checks the archive contract shared by the update gate and installation
 * detection: the CLI entry point plus the bundled runtime. The installer's
 * launcher is optional because the update gate accepts repacked archives that
 * ship only the entry point the launcher would exec.
 */
export function hasStandaloneArchiveLayout(
  installDir: string,
  target: string,
  runtime: JsRuntime,
  aot = false,
): boolean {
  const { entryPoint, interpreter, launcher } = standaloneRuntimePaths(
    installDir,
    target,
    runtime,
  );
  return (
    (!aot ||
      (fs.existsSync(launcher) &&
        isStandaloneRuntimeFile(launcher) &&
        fs.existsSync(path.join(installDir, 'lib', 'qwen-aot')) &&
        isStandaloneRuntimeFile(path.join(installDir, 'lib', 'qwen-aot')))) &&
    fs.existsSync(entryPoint) &&
    fs.existsSync(interpreter) &&
    isStandaloneRuntimeFile(interpreter)
  );
}

function isStandaloneTargetForCurrentPlatform(target: string): boolean {
  switch (process.platform) {
    case 'darwin':
      return /^darwin-(arm64|x64)$/.test(target);
    case 'linux':
      return /^linux-(arm64|x64)$/.test(target);
    case 'win32':
      return /^win-(arm64|x64)$/.test(target);
    default:
      return false;
  }
}

function isStandaloneRuntimeFile(filePath: string): boolean {
  const stats = fs.lstatSync(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return false;
  }
  return process.platform === 'win32' || (stats.mode & 0o111) !== 0;
}
