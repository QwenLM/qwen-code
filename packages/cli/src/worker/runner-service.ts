/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import {
  isLoaderEnvKey,
  isUntrustedSubprocessEnvKey,
} from '@qwen-code/qwen-code-core/utils/untrusted-env-keys.js';
import {
  isPathWithinRoots,
  resolvePhysicalConfigPath,
  withPersonalWorkerLock,
} from './personal-worker-policy.js';
import {
  buildServicePathEnv,
  escapeSystemdArg,
  escapeSystemdEnvValue,
  getPersonalWorkerServiceTarget,
  serviceCommandEnv,
  serviceCommandError,
} from './personal-worker-service.js';
import {
  loginHome,
  runningRunners,
  runnerRegistryDir,
} from './runner-registry.js';

const unit = 'qwen-worker-runner.service';
const exec = promisify(execFile);

async function runSystemctl(args: string[], timeout: number) {
  try {
    const { stdout } = await exec('systemctl', ['--user', ...args], {
      env: serviceCommandEnv(),
      timeout,
    });
    return stdout.trim();
  } catch (cause) {
    if (
      cause instanceof Error &&
      (cause as NodeJS.ErrnoException).code === 'ENOENT'
    )
      throw serviceCommandError('systemctl', cause);
    const { killed, stderr } = cause as { killed?: boolean; stderr?: string };
    const failure = killed ? 'timed out' : 'failed';
    const detail =
      typeof stderr === 'string'
        ? stripVTControlCharacters(stderr).trim().slice(0, 1024)
        : '';
    throw new Error(
      `systemctl --user ${args[0]} ${failure}. ${detail ? detail + '\n' : ''}Check "systemctl --user status ${unit}" in the service owner's login session and verify the user bus is available.`,
      { cause },
    );
  }
}

function systemctl(...args: string[]) {
  return runSystemctl(args, args[0] === 'show' ? 5_000 : 30_000);
}

function marked(body: string) {
  const hash = createHash('sha256').update(body).digest('hex');
  return `# Managed by qwen worker runner: ${hash}\n${body}`;
}

function isManaged(text: string) {
  return text === marked(text.slice(text.indexOf('\n') + 1));
}

function render(args: string[], drainSeconds: number) {
  const env = buildServicePathEnv(args[0], process.env['PATH'], 'linux');
  return marked(`[Unit]
Description=Qwen Code worker runner

[Service]
Type=simple
ExecStart=${args.map(escapeSystemdArg).join(' ')}
Environment="PATH=${escapeSystemdEnvValue(env)}"
Restart=on-failure
RestartSec=10
KillMode=mixed
TimeoutStopSec=${Math.max(3600, Math.ceil(drainSeconds) + 300)}
SuccessExitStatus=143

[Install]
WantedBy=default.target
`);
}

async function readOwned(file: string, mode: 'manage' | 'inspect' = 'manage') {
  // A linked or edited unit can still depend on the pairing. Only inspect
  // its target for disconnect, never allow management through a symlink.
  const handle = await fs.open(
    mode === 'inspect' ? await fs.realpath(file) : file,
    constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    // A readable unit installed by an administrator can use this pairing too.
    if (
      stat.isFile() &&
      (mode === 'inspect' || stat.uid === process.getuid?.())
    ) {
      const text = await handle.readFile('utf8');
      if (mode === 'inspect' || isManaged(text)) return text;
    }
    if (mode === 'inspect') return '';
    throw new Error(`Refusing to manage a foreign or modified ${file}`);
  } finally {
    await handle.close();
  }
}

async function serviceState() {
  const output = await systemctl(
    'show',
    '--property=FragmentPath,DropInPaths,ActiveState,UnitFileState,LoadState,Result,NeedDaemonReload',
    unit,
  );
  const fields: Record<string, string> = {};
  for (const [, key, value] of output.matchAll(/^(\w+)=(.*)$/gm)) {
    fields[key] = value;
  }
  return fields;
}

// systemd may report a canonical FragmentPath even when XDG_CONFIG_HOME
// contains a symlink. Management still opens the unit itself with O_NOFOLLOW.
async function matchesFragment(fragment: string, files: Set<string>) {
  if (files.has(fragment)) return true;
  if (!fragment || !path.isAbsolute(fragment)) return false;
  for (const file of files) {
    if (fragment === (await fs.realpath(file).catch(() => undefined)))
      return true;
  }
  return false;
}

function requireCurrentUnit(fields?: Record<string, string>) {
  if (fields?.['NeedDaemonReload'] === 'yes')
    throw new Error(
      `The on-disk definition of ${unit} has changed. Review it and run "systemctl --user daemon-reload" before retrying.`,
    );
}

async function state(file: string) {
  const fields = await serviceState();
  requireCurrentUnit(fields);
  if (
    fields['LoadState'] !== 'loaded' ||
    !(await matchesFragment(fields['FragmentPath'], new Set([file]))) ||
    fields['DropInPaths']
  ) {
    throw new Error(
      `Expected ${file} without overrides; refusing to manage ${unit}`,
    );
  }
  return fields;
}

async function enableStartedService(file: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await systemctl('enable', unit);
  const status = await state(file);
  signal.throwIfAborted();
  if (
    status['ActiveState'] !== 'active' ||
    status['Result'] !== 'success' ||
    status['UnitFileState'] !== 'enabled'
  ) {
    throw new Error(
      `Runner startup not confirmed. Inspect journalctl --user -u ${unit} before retrying.`,
    );
  }
}

async function rollbackStart(
  error: unknown,
  undo: () => Promise<void>,
): Promise<never> {
  try {
    await undo();
  } catch (rollback) {
    const message = (cause: unknown) =>
      cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${message(error)} Rollback failed. ${message(rollback)}`, {
      cause: error,
    });
  }
  throw error;
}

async function stopService(
  file: string,
  status: Record<string, string>,
  text: string,
) {
  // Clear a previous failure before stopping so a new cleanup error still blocks removal.
  if (status['Result'] !== 'success') await systemctl('reset-failed', unit);
  // Allow the full stop deadline written by render(), including long drains.
  const seconds = Number(/^TimeoutStopSec=(\d+)$/m.exec(text)?.[1] ?? 3600);
  await runSystemctl(
    ['disable', '--now', unit],
    Math.min(2_147_483_647, (seconds + 30) * 1000),
  );
  const stopped = await state(file);
  if (
    stopped['ActiveState'] !== 'inactive' ||
    stopped['Result'] !== 'success' ||
    stopped['UnitFileState'] !== 'disabled'
  ) {
    throw new Error(
      `Runner cleanup not confirmed. Inspect journalctl --user -u ${unit} before resuming or removing the service.`,
    );
  }
}

function unitPath() {
  const { servicePath } = getPersonalWorkerServiceTarget();
  return path.join(path.dirname(servicePath), unit);
}

function refuseAmbiguousConfig(fragment = unit): never {
  throw new Error(
    `Cannot determine the pairing used by ${fragment}. Stop and remove the modified service before changing the pairing.`,
  );
}

const systemdEscapes: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  s: ' ',
  t: '\t',
  v: '\v',
  '\\': '\\',
  '"': '"',
  "'": "'",
};

// Read systemd command arguments without invoking a shell. Hex and octal
// escapes encode bytes, so decode UTF-8 only after assembling the whole word.
function systemdArguments(
  command: string,
  onUnclosedQuote: () => never = refuseAmbiguousConfig,
): string[] {
  const args: string[] = [];
  let quote: string | undefined;
  let word: Buffer[] = [];
  // systemd delimits words with ASCII space, tab, LF and CR only.
  const tokens =
    /\\(?:x[\da-fA-F]{2}|[0-7]{3}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)|["']|[ \t\n\r]+|[^ \t\n\r"'\\]+/gs;
  for (const [token] of (command + ' ').matchAll(tokens)) {
    if (!quote && /^[ \t\n\r]/.test(token)) {
      if (word.length) {
        args.push(Buffer.concat(word).toString());
        word = [];
      }
    } else if (token === quote) {
      quote = undefined;
    } else if (!quote && (token === '"' || token === "'")) {
      quote = token;
      word.push(Buffer.alloc(0));
    } else if (token.startsWith('\\x') && token.length === 4) {
      word.push(Buffer.from(token.slice(2), 'hex'));
    } else if (/^\\[0-7]{3}$/.test(token)) {
      word.push(Buffer.from([Number.parseInt(token.slice(1), 8)]));
    } else if (/^\\[uU]/.test(token) && token.length > 2) {
      const code = Number.parseInt(token.slice(2), 16);
      word.push(
        Buffer.from(code <= 0x10ffff ? String.fromCodePoint(code) : token),
      );
    } else if (token.startsWith('\\')) {
      word.push(Buffer.from(systemdEscapes[token[1]] ?? token));
    } else {
      word.push(Buffer.from(token));
    }
  }
  if (quote) onUnclosedQuote();
  return args;
}

function supportedLauncher(launcher: string[]) {
  if (!launcher.every((arg) => path.isAbsolute(arg))) return false;
  const [program, entry] = launcher.map((arg) => path.basename(arg));
  return (
    (launcher.length === 1 &&
      ['qwen', 'cli.js', 'index.js'].includes(program)) ||
    (launcher.length === 2 &&
      ['node', 'nodejs'].includes(program) &&
      ['cli.js', 'index.js'].includes(entry))
  );
}

function runnerArguments(
  command: string,
  managed: boolean,
  roots?: readonly string[],
) {
  const words = systemdArguments(command);
  // Only literal arguments can identify a pairing without evaluating the
  // manager's environment. Doubled percent and dollar signs are literals.
  const args = words.map((arg) =>
    arg.replace(/%%|\$\$|[%$]/g, (token) => {
      if (token.length === 1) refuseAmbiguousConfig();
      return token[0];
    }),
  );
  if (managed) {
    // The checksum detects edits, but does not authenticate the launcher.
    // Even a marked unit must have the exact command shape we install.
    const index = args.indexOf('worker');
    if (
      index < 1 ||
      !supportedLauncher(args.slice(0, index)) ||
      args[index + 1] !== 'runner' ||
      args[index + 2] !== 'start' ||
      args[index + 3] !== '--config' ||
      args[index + 5] !== '--manager-config' ||
      !args
        .slice(index + 7)
        .every((arg) => /^--(?:repo|slots|labels)=/.test(arg))
    ) {
      refuseAmbiguousConfig();
    }
  } else {
    // These systemd prefixes affect invocation, not the executable path.
    // A custom argv[0] or a shell changes how we must interpret the arguments.
    if (args.length) {
      args[0] = args[0].replace(/^[-+!:]+/, '');
      if (/^[@|]/.test(args[0])) refuseAmbiguousConfig();
    }
    // Only a direct invocation has runner arguments we can interpret.
    // Arbitrary wrappers can select a pairing without naming it here.
    if (
      !args.length ||
      (args.length === 1 && /^\/(?:usr\/)?bin\/true$/.test(args[0]))
    )
      return undefined;
    // A oneshot unit can contain multiple commands in a single directive.
    if (args.includes(';')) refuseAmbiguousConfig();
    let index = 0;
    if (path.basename(args[0]) === 'env') {
      index++;
      while (/^[A-Za-z_]\w*=/.test(args[index])) {
        const assignment = args[index++];
        // The explicit --config takes precedence over this one assignment.
        if (assignment.startsWith('QWEN_PERSONAL_WORKER_CONFIG=')) continue;
        if (!assignment.startsWith('PATH=')) refuseAmbiguousConfig();
        const search = assignment.slice(5);
        if (search.split(':').some((dir) => !path.isAbsolute(dir)))
          refuseAmbiguousConfig();
        if (roots) assertRunnerSearchPath(search, roots);
      }
    }
    const program = path.basename(args[index++] ?? '');
    if (program === 'node' || program === 'nodejs') {
      if (!['cli.js', 'index.js'].includes(path.basename(args[index++] ?? '')))
        refuseAmbiguousConfig();
    } else if (program !== 'qwen') refuseAmbiguousConfig();
    if (
      args[index] !== 'worker' ||
      args[index + 1] !== 'runner' ||
      args[index + 2] !== 'start'
    )
      refuseAmbiguousConfig();
  }
  return args;
}

function absoluteOption(args: string[], name: string) {
  const values = args.flatMap((arg, i) =>
    arg === name
      ? [args[i + 1]]
      : arg.startsWith(name + '=')
        ? [arg.slice(name.length + 1)]
        : [],
  );
  const value = values[0]?.trim();
  if (values.length !== 1 || !value || !path.isAbsolute(value))
    refuseAmbiguousConfig();
  return value;
}

export function assertRunnerPaths(
  configPath: string,
  managerPath: string,
  config: Record<string, unknown>,
  roots: readonly string[],
) {
  const privatePaths = [configPath, managerPath];
  for (const key of ['stateDir', 'logDir', 'dockerSocket']) {
    const value = config?.[key];
    if (key === 'dockerSocket' && value === undefined) {
      privatePaths.push('/var/run/docker.sock');
      continue;
    }
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      throw new Error(
        `Invalid runner manager configuration in ${managerPath}. Set ${key} to an absolute path.`,
      );
    }
    privatePaths.push(value);
  }
  assertPrivatePaths(privatePaths, roots);
  return privatePaths;
}

function assertPrivatePaths(
  privatePaths: readonly unknown[],
  roots: readonly string[],
  scope: 'path' | 'unit-tree' = 'path',
) {
  if (!roots.length) return;
  const tree = scope === 'unit-tree';
  const resolvePath = tree ? resolveUnitCandidate : resolvePhysicalConfigPath;
  const overlaps = (candidate: string, dirs: readonly string[]) =>
    isPathWithinRoots(candidate, dirs) ||
    (tree && dirs.some((dir) => isPathWithinRoots(dir, [candidate])));
  const canonicalRoots = roots.map(resolvePhysicalConfigPath);
  const lexicalRoots = roots.map((root) => path.resolve(root));
  if (
    privatePaths.some((p) => {
      if (typeof p !== 'string' || !path.isAbsolute(p)) return true;
      if (overlaps(path.resolve(p), lexicalRoots)) return true;
      try {
        return overlaps(resolvePath(p), canonicalRoots);
      } catch (cause) {
        throw new Error(
          `Cannot check runner path ${p}. Check permissions and symlinks before changing worker roots.`,
          { cause },
        );
      }
    })
  ) {
    throw new Error(
      'Keep runner code, systemd units and drop-ins, PATH entries, configuration, state, logs and the Docker socket outside worker roots.',
    );
  }
}

export function runnerRuntimeDir(moduleUrl = import.meta.url) {
  const dir = resolveBundleDir(moduleUrl);
  if (!['commands', 'worker'].includes(path.basename(dir)))
    return path.join(dir, 'ephemeral-runner');
  return moduleUrl.endsWith('.ts')
    ? path.resolve(dir, '../../../../scripts/ci/ephemeral-runner')
    : path.resolve(dir, '../../ephemeral-runner');
}

export function assertRunnerRuntime(runtime: string, roots: readonly string[]) {
  const paths = [
    runtime,
    path.join(runtime, 'fleet.mjs'),
    path.join(runtime, 'manager.mjs'),
  ];
  assertPrivatePaths(paths, roots);
  return paths;
}

export function assertRunnerLauncher(
  launcher: string[],
  roots: readonly string[],
) {
  if (!supportedLauncher(launcher))
    throw new Error(
      'Use an installed qwen launcher or Node.js with cli.js or index.js for runner enable.',
    );
  checkLauncherPaths(launcher, roots);
}

function checkLauncherPaths(
  launcher: string[],
  roots: readonly string[],
  file = unit,
) {
  const paths = launcher.filter((arg) => !/^[A-Za-z_]\w*=/.test(arg));
  if (!paths.length || paths.some((arg) => !path.isAbsolute(arg)))
    throw new Error(
      `Cannot determine the launcher in ${file}. Use absolute paths for the executable and CLI entry before adding worker roots.`,
    );
  assertPrivatePaths(paths, roots);
  const entry = paths[paths.length - 1];
  const dir = path.dirname(resolvePhysicalConfigPath(entry));
  assertRunnerRuntime(path.join(dir, 'ephemeral-runner'), roots);
}

export function assertRunnerSearchPath(
  value: string,
  roots: readonly string[],
) {
  const paths = value
    .split(path.delimiter)
    .map((dir) => (path.isAbsolute(dir) ? dir : path.resolve(dir)));
  assertPrivatePaths(paths, roots);
  return paths;
}

// This applies to edited and shared units too. A checksum only establishes
// whether we may manage the unit, not which PATH the service will use.
function checkInstalledSearchPath(
  lines: string[],
  roots: readonly string[],
  file: string,
) {
  let seen = false;
  let inService = false;
  for (const line of lines) {
    if (line.trimStart().startsWith('[')) {
      inService = line.trim() === '[Service]';
      continue;
    }
    if (!inService) continue;
    // A service-specific filesystem can give a validated absolute path a
    // different meaning than it has from the CLI's mount namespace.
    const remap =
      /^\s*(BindPaths|BindReadOnlyPaths|RootDirectory|RootImage|PrivateUsers|MountAPIVFS|MountImages|TemporaryFileSystem|ExtensionImages|ExtensionDirectories)\s*=/.exec(
        line,
      );
    if (remap) {
      throw new Error(
        `Cannot verify runner paths in ${file}. Check the ${remap[1]} directive and remove filesystem overrides before adding worker roots.`,
      );
    }
    const directive =
      /^\s*(Environment|EnvironmentFile|ExecSearchPath|PassEnvironment|UnsetEnvironment)\s*=(.*)$/s.exec(
        line,
      );
    if (!directive) continue;
    const [, name, value] = directive;
    const ambiguous = (): never => {
      throw new Error(
        `Cannot determine the executable search path in ${file}. Check the ${name} directive and use a single literal absolute PATH before adding worker roots.`,
      );
    };
    if (name === 'EnvironmentFile' || name === 'ExecSearchPath') ambiguous();
    if (name === 'Environment' && !value.trim()) ambiguous();
    for (const assignment of systemdArguments(value, ambiguous)) {
      const [key] = assignment.split('=', 1);
      // Loader options and Git's inline configuration are not path lists.
      // Even an absolute value cannot establish what they will execute.
      if (
        isLoaderEnvKey(key) ||
        /^(?:LD_\w+|ENV)$/.test(key) ||
        (key.startsWith('GIT_CONFIG_') &&
          key !== 'GIT_CONFIG_GLOBAL' &&
          key !== 'GIT_CONFIG_SYSTEM')
      )
        ambiguous();
      const raw = assignment.slice(key.length + 1);
      // A tool can consume a path list even if its name isn't in the shared
      // policy. Include absolute entries after a colon, but not URL schemes.
      const pathValue =
        name === 'Environment' &&
        (path.isAbsolute(raw) || /:\/(?!\/)/.test(raw));
      if (
        !pathValue &&
        !isUntrustedSubprocessEnvKey(key) &&
        !key.endsWith('PATH') &&
        !/^(?:HOME|XDG_(?:CONFIG_DIRS|DATA_HOME|DATA_DIRS|STATE_HOME|RUNTIME_DIR)|DOCKER_CONFIG|GIT_CONFIG)$/.test(
          key,
        )
      )
        continue;
      if (name !== 'Environment') ambiguous();
      if (key === 'PATH') {
        if (seen) ambiguous();
        seen = true;
      }
      if (raw.replaceAll('%%', '').includes('%')) ambiguous();
      const literal = raw.replaceAll('%%', '%');
      const paths = literal.split(':');
      if (paths.some((dir) => !path.isAbsolute(dir))) {
        // A real Linux filename can contain a colon. Never apply this
        // exception to search lists or ignore an absolute list entry.
        if (
          key.endsWith('PATH') ||
          key.endsWith('_DIRS') ||
          key === 'SSL_CERT_DIR' ||
          !path.isAbsolute(literal) ||
          !statSync(literal, { throwIfNoEntry: false })?.isFile()
        )
          ambiguous();
      }
      if (key !== 'PATH' && paths.length > 1) paths.push(literal);
      assertPrivatePaths(paths.filter(path.isAbsolute), roots);
    }
  }
  return seen;
}

export function assertRunnerDisconnected(configPath: string) {
  return checkRunnerPairing(configPath);
}

// The user manager may have a different HOME and XDG environment from the
// calling shell. Inspect both sets of paths, including shared installations.
function userUnitPaths() {
  const roots = [
    ...(process.env['XDG_CONFIG_DIRS'] ?? '').split(path.delimiter),
    '/etc/xdg',
    '/etc',
    '/run',
    process.env['XDG_DATA_HOME'],
    ...(process.env['XDG_DATA_DIRS'] ?? '').split(path.delimiter),
    '/usr/local/share',
    '/usr/share',
    '/usr/local/lib',
    '/usr/lib',
    '/lib',
  ];
  const target = unitPath();
  const files = new Set([target]);
  const control = (dir: string) =>
    files.add(path.join(dir, 'user.control', unit));
  control(path.dirname(path.dirname(target)));
  for (const home of [os.homedir(), loginHome()]) {
    if (!home) continue;
    roots.push(path.join(home, '.config'), path.join(home, '.local/share'));
  }
  const uid = process.getuid?.();
  for (const runtime of [
    process.env['XDG_RUNTIME_DIR'],
    uid === undefined ? undefined : `/run/user/${uid}`,
  ]) {
    if (!runtime || !path.isAbsolute(runtime)) continue;
    roots.push(runtime);
    for (const dir of [
      'transient',
      'generator.early',
      'generator',
      'generator.late',
    ]) {
      files.add(path.join(runtime, 'systemd', dir, unit));
    }
  }
  for (const root of roots) {
    if (!root || !path.isAbsolute(root)) continue;
    files.add(path.join(root, 'systemd', 'user', unit));
    control(path.join(root, 'systemd'));
  }
  return files;
}

// systemd also loads drop-ins for each dash-terminated prefix of the unit.
function dropInNames() {
  const names = [unit + '.d', 'service.d'];
  for (const dash of unit.matchAll(/-/g)) {
    names.push(unit.slice(0, dash.index + 1) + '.service.d');
  }
  return names;
}

// An inherited unit directory may be unsearchable. For candidate locations
// only, resolve the accessible prefix and reserve the remaining path by name.
// An existing but unreadable unit still fails inspection in handleUnitReadError.
function resolveUnitCandidate(file: string): string {
  try {
    return resolvePhysicalConfigPath(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const parent = path.dirname(file);
    if (parent === file || (code !== 'EACCES' && code !== 'EPERM')) throw error;
    return path.join(resolveUnitCandidate(parent), path.basename(file));
  }
}

// Protect all potential overrides, including paths which do not exist yet.
// A drop-in in the user's directory can change a unit installed elsewhere.
export function assertRunnerUnitPaths(
  roots: readonly string[],
  files = userUnitPaths(),
) {
  if (!roots.length) return;
  const locations = new Set([runnerRegistryDir()]);
  const overrides = dropInNames();
  for (const file of files) {
    const dir = path.dirname(file);
    locations.add(dir);
    locations.add(file);
    for (const name of overrides) locations.add(path.join(dir, name));
    // The user manager can supply the environment to edited or shared units.
    const systemd = path.dirname(dir);
    locations.add(path.join(systemd, 'user.conf'));
    locations.add(path.join(systemd, 'user.conf.d'));
    locations.add(path.join(systemd, 'user-environment-generators'));
    locations.add(path.join(path.dirname(systemd), 'environment.d'));
  }
  assertPrivatePaths([...locations], roots, 'unit-tree');
}

// A shell can inherit a foreign HOME or XDG path. A directory we cannot
// traverse cannot supply a unit for this user. If the entry itself exists
// but cannot be read, keep the pairing and report which path needs attention.
async function handleUnitReadError(file: string, error: NodeJS.ErrnoException) {
  if (
    error.code === 'ENOENT' ||
    error.code === 'ENOTDIR' ||
    error.code === 'ELOOP'
  )
    return;
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    try {
      await fs.lstat(file);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') return;
    }
  }
  throw new Error(
    `Cannot inspect ${file}. Check permissions in the service owner's login session before changing the pairing.`,
    { cause: error },
  );
}

export async function checkRunnerPairing(
  configPath: string,
  addedRoots?: readonly string[],
  requireDisconnected = false,
): Promise<void> {
  if (process.platform !== 'linux') return;
  const files = userUnitPaths();
  const inspected = new Set<string>();
  for (const file of files) {
    if (await inspectUnit(file, configPath, addedRoots, requireDisconnected))
      inspected.add(file);
  }
  const manager = await serviceState().catch(() => undefined);
  requireCurrentUnit(manager);
  if (manager?.['DropInPaths']) refuseDropIn();
  if (
    manager?.['LoadState'] === 'loaded' &&
    !(await matchesFragment(manager['FragmentPath'], inspected))
  ) {
    refuseAmbiguousConfig(manager['FragmentPath'] || unit);
  }

  // An override can supply the whole command even without a local fragment.
  const names = dropInNames();
  for (const file of files) {
    for (const name of names) {
      const dir = path.join(path.dirname(file), name);
      const entries = await fs
        .readdir(dir)
        .catch((error: NodeJS.ErrnoException) =>
          handleUnitReadError(dir, error),
        );
      if (entries?.some((entry) => entry.endsWith('.conf'))) refuseDropIn();
    }
  }
  for await (const active of runningRunners()) {
    if (
      (!addedRoots || requireDisconnected) &&
      usesPairing(active.pairing, configPath)
    ) {
      throw new Error(
        'Stop the foreground runner using this pairing first. For an installed service, run "qwen worker runner disable".',
      );
    }
    if (addedRoots) assertPrivatePaths(active.paths, addedRoots);
  }
  // A unit may be temporarily hidden by directory permissions. Reserve the
  // search locations even if the user bus is offline and no unit was readable.
  if (addedRoots) assertRunnerUnitPaths(addedRoots, files);
}

function refuseDropIn(): never {
  throw new Error(
    `A systemd drop-in can override the pairing used by ${unit}. Stop the service and remove its overrides before changing the pairing.`,
  );
}

function usesPairing(absolute: string, configPath: string) {
  if (absolute === configPath) return true;
  try {
    return resolvePhysicalConfigPath(absolute) === configPath;
  } catch (error) {
    // A shared unit may reference another user's private directory.
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EACCES' || code === 'EPERM') return false;
    throw error;
  }
}

async function inspectUnit(
  file: string,
  configPath: string,
  addedRoots: readonly string[] | undefined,
  requireDisconnected: boolean,
) {
  const text = await readOwned(file, 'inspect').catch(
    (error: NodeJS.ErrnoException) => handleUnitReadError(file, error),
  );
  if (!text) return false;
  const managed = isManaged(text);
  // systemd joins continued lines with a space, skipping intervening comments.
  const definition = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*[#;]/.test(line))
    .join('\n')
    .replace(/(?<!\\)(\\+)\n/g, (match, run: string) =>
      run.length % 2 === 1 ? run.slice(0, -1) + ' ' : match,
    );
  const lines = definition.split('\n');
  const hasPath =
    addedRoots?.length && checkInstalledSearchPath(lines, addedRoots, file);
  for (const line of lines) {
    const command =
      /^\s*Exec(?:Condition|Start(?:Pre|Post)?|Reload|Stop(?:Post)?)\s*=(.*)$/s.exec(
        line,
      )?.[1];
    if (!command) continue;
    const args = runnerArguments(command, managed, addedRoots);
    if (!args) continue;
    const absolute = absoluteOption(args, '--config');
    // Disconnect and incompatible changes concern only the pairing in use.
    // New roots, however, must protect every runner owned by this account.
    if (
      (!addedRoots || requireDisconnected) &&
      usesPairing(absolute, configPath)
    ) {
      throw new Error(
        `The runner in ${file} uses this pairing. For the local managed unit, run "qwen worker runner disable" first. For a shared, modified or linked unit, ask its owner to stop and remove it before disconnecting or changing the pairing.`,
      );
    }
    if (!addedRoots) continue;
    const managerPath = absoluteOption(args, '--manager-config');
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(await readOwned(managerPath, 'inspect'));
    } catch {
      throw new Error(
        `Cannot read the installed runner manager configuration at ${managerPath} referenced by ${file}. Check its permissions and JSON before adding worker roots.`,
      );
    }
    assertRunnerPaths(absolute, managerPath, config, addedRoots);
    // A stable QWEN_CODE_CLI launcher can be a shell shim in a separate
    // bin directory. Protect the actual runtime used by prepare() as well.
    assertRunnerRuntime(runnerRuntimeDir(), addedRoots);
    const launcher = args.slice(0, args.indexOf('worker'));
    checkLauncherPaths(launcher, addedRoots, file);
    if (
      addedRoots.length &&
      !hasPath &&
      !launcher.some((arg) => arg.startsWith('PATH='))
    ) {
      throw new Error(
        `Cannot determine the executable search path in ${file}. Set a literal absolute PATH before adding worker roots.`,
      );
    }
  }

  return true;
}

export async function manageRunnerService(
  action: 'status' | 'drain' | 'resume' | 'disable' | 'enable',
  startArgs?: string[],
  drainSeconds = 0,
  pairingLock?: AbortSignal,
): Promise<string> {
  if (process.platform !== 'linux') {
    throw new Error('Runner services require Linux systemd --user.');
  }
  const file = unitPath();
  if (action === 'enable') {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  } else if (
    !(await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }))
  ) {
    const manager = await serviceState().catch(() => undefined);
    if (manager?.['LoadState'] === 'loaded') {
      throw new Error(
        `systemd loaded ${manager['FragmentPath']} but ${file} is missing. Check HOME and XDG_CONFIG_HOME. For a shared unit, contact its owner to stop and remove it.`,
      );
    }
    if (action === 'resume') throw new Error(`Enable ${unit} first.`);
    return `${unit}: not installed`;
  }

  // A drain holds the writer lock until all jobs finish. Revalidate the
  // snapshot after querying systemd so status remains available throughout.
  if (action === 'status') {
    const text = await readOwned(file);
    const status = await state(file);
    const current = await readOwned(file).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      },
    );
    if (current !== text) throw new Error(`${file} changed`);
    return `${unit}: ${status['ActiveState']}, ${status['UnitFileState']}`;
  }

  return withPersonalWorkerLock(file, 'service', async (signal) => {
    if (action === 'enable') {
      if (!startArgs?.length)
        throw new Error('Missing runner start arguments.');
      const installLock = pairingLock
        ? AbortSignal.any([signal, pairingLock])
        : signal;
      const text = render(startArgs, drainSeconds);
      const tmp = await fs.mkdtemp(`${file}.`);
      try {
        const source = path.join(tmp, unit);
        await fs.writeFile(source, text, { mode: 0o600 });
        installLock.throwIfAborted();
        await fs.link(source, file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST') {
            error.message = `${unit} already exists. Run "qwen worker runner disable" before enabling with new settings.`;
          }
          throw error;
        });
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
      let started = false;
      try {
        await systemctl('daemon-reload');
        await state(file);
        installLock.throwIfAborted();
        started = true;
        await systemctl('start', unit);
        await enableStartedService(file, installLock);
        return `${unit}: enabled and started`;
      } catch (error) {
        return rollbackStart(error, async () => {
          if ((await readOwned(file)) !== text) return;
          if (started) await stopService(file, await state(file), text);
          if ((await readOwned(file)) === text) {
            await fs.unlink(file);
            await systemctl('daemon-reload');
          }
        });
      }
    }

    const text = await readOwned(file);
    const status = await state(file);
    signal.throwIfAborted();
    if ((await readOwned(file)) !== text) throw new Error(`${file} changed`);
    if (action === 'resume') {
      await systemctl('start', unit);
      try {
        await enableStartedService(file, signal);
      } catch (error) {
        return rollbackStart(error, async () => {
          if ((await readOwned(file)) === text) {
            await stopService(file, await state(file), text);
          }
        });
      }
      return `${unit}: resumed and enabled`;
    }
    await stopService(file, status, text);
    if (action === 'drain') return `${unit}: drained, autostart disabled`;
    signal.throwIfAborted();
    if ((await readOwned(file)) !== text) throw new Error(`${file} changed`);
    await fs.unlink(file);
    await systemctl('daemon-reload');
    return `${unit}: removed`;
  });
}
