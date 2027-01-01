/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { constants, existsSync, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isUnusableScriptEntry } from '@qwen-code/qwen-code-core/services/shellContextEnv.js';
import { isCompiledBun } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { getCliVersion } from '../utils/version.js';
import { PERSONAL_WORKER_PROTOCOL_VERSION } from './personal-worker-agent.js';
import {
  assertPersonalWorkerShellTransportSecure,
  defaultPersonalWorkerConfigPath,
  hasControlChars,
  loadPersonalWorkerConfig,
  resolveCanonicalMaybe,
  resolvePersonalWorkerConfigPath,
  resolvePhysicalConfigPath,
  withExistingWorkerConfig,
  withPersonalWorkerLock,
  writeFileAtomic,
} from './personal-worker-policy.js';

export const LAUNCHD_LABEL = 'com.qwen.personal-worker';
export const SYSTEMD_UNIT_NAME = 'qwen-personal-worker.service';
export const DEFAULT_SERVICE_LOG_LINES = 50;
const MAX_SERVICE_LOG_LINES = 10_000;
const BOOTOUT_POLL_ATTEMPTS = 30;
const BOOTOUT_POLL_MS = 100;
const BOOTSTRAP_RETRIES = 3;
const BOOTSTRAP_RETRY_MS = 200;
const POST_BOOTSTRAP_POLL_ATTEMPTS = 4;
const POST_BOOTSTRAP_POLL_MS = 250;
const MAX_LOG_TAIL_BYTES = 2 * 1024 * 1024;
const TS_ENTRY_RE = /\.tsx?$/i;
const BUNFS_RE = /^\/\$bunfs\//i;
const DEV_LAUNCHER_RE = /(?:^|[\\/])scripts[\\/](?:dev|start)\.js$/i;
const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};
const COMMON_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

export type SupportedServicePlatform = 'darwin' | 'linux';
export interface CommandRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}
export type CommandRunner = (
  command: string,
  args: readonly string[],
) => CommandRunResult | Promise<CommandRunResult>;
export type StreamingCommandRunner = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<number>;

export interface PersonalWorkerServiceEnv {
  platform?: NodeJS.Platform;
  homedir?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  cliEntry?: string | null;
  isCompiledBun?: boolean;
  runCommand?: CommandRunner;
  runStreamingCommand?: StreamingCommandRunner;
  sleep?: (ms: number) => Promise<void>;
}

export interface ServiceIdentity {
  platform: SupportedServicePlatform;
  manager: 'launchd' | 'systemd';
  serviceName: string;
  servicePath: string;
}

export interface InstallPersonalWorkerServiceResult extends ServiceIdentity {
  configPath: string;
  running?: boolean;
  stdoutLogPath?: string;
  stderrLogPath?: string;
}

interface ServiceTarget extends ServiceIdentity {
  logDir?: string;
  stdoutLogPath?: string;
  stderrLogPath?: string;
  uid?: number;
}

const COMMAND_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

const defaultRunCommand: CommandRunner = (command, args) =>
  new Promise<CommandRunResult>((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', maxBuffer: COMMAND_MAX_BUFFER_BYTES },
      (error, stdout, stderr) => {
        const code = error ? error.code : 0;
        resolve({
          status: typeof code === 'number' ? code : null,
          stdout,
          stderr,
          error: typeof code === 'number' ? undefined : (error ?? undefined),
        });
      },
    );
  });

const defaultRunStreamingCommand: StreamingCommandRunner = (
  command,
  args,
  signal,
) =>
  new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    const onAbort = () => !child.killed && child.kill('SIGTERM');
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const settle = (fn: () => void) => {
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    child.once('error', (error) => settle(() => reject(error)));
    child.once('exit', (code, sig) =>
      settle(() => resolve(signal?.aborted ? 0 : (code ?? (sig ? 128 : 1)))),
    );
  });

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const targetIdentity = (t: ServiceTarget): ServiceIdentity => ({
  platform: t.platform,
  manager: t.manager,
  serviceName: t.serviceName,
  servicePath: t.servicePath,
});

const runLaunchctl = (env: PersonalWorkerServiceEnv, args: readonly string[]) =>
  (env.runCommand ?? defaultRunCommand)('/bin/launchctl', args);
const runSystemctl = (env: PersonalWorkerServiceEnv, args: readonly string[]) =>
  (env.runCommand ?? defaultRunCommand)('systemctl', ['--user', ...args]);

const formatFailure = (r: CommandRunResult): string =>
  r.stderr.trim() ||
  r.error?.message?.trim() ||
  `exit ${String(r.status ?? 'unknown')}`;

const isTransientBootstrapError = (r: CommandRunResult): boolean =>
  r.status === 5 ||
  r.status === 37 ||
  /Input\/output error|already in progress/i.test(r.stderr);

const isLaunchdNotFound = (r: CommandRunResult): boolean =>
  !r.error && (r.status === 113 || /Could not find service/i.test(r.stderr));

function ensureOk(res: CommandRunResult, context: string): void {
  if (res.error || res.status !== 0) {
    throw new Error(`${context}: ${formatFailure(res)}`);
  }
}

function assertNoControlChars(value: string, label: string): void {
  if (hasControlChars(value)) {
    throw new Error(`${label} contains invalid control characters.`);
  }
}

function resolveServiceConfigPath(
  configPath: string | undefined,
  serviceEnv: PersonalWorkerServiceEnv,
): string {
  return resolvePersonalWorkerConfigPath(
    configPath,
    serviceEnv.homedir,
    serviceEnv.env,
  );
}

export function escapePlistXml(value: string): string {
  assertNoControlChars(value, 'LaunchAgent plist value');
  return value.replace(/[&<>"']/g, (ch) => XML_ESCAPES[ch]);
}

function escapeSystemdDoubleQuoted(
  value: string,
  escapeDollar: boolean,
): string {
  const base = value
    .replace(/\\/g, () => '\\\\')
    .replace(/"/g, () => '\\"')
    .replace(/%/g, () => '%%');
  return escapeDollar ? base.replace(/\$/g, () => '$$') : base;
}

export function escapeSystemdArg(value: string): string {
  assertNoControlChars(value, 'systemd ExecStart argument');
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) return value;
  return `"${escapeSystemdDoubleQuoted(value, true)}"`;
}

export function escapeSystemdEnvValue(value: string): string {
  assertNoControlChars(value, 'systemd Environment value');
  return escapeSystemdDoubleQuoted(value, false);
}

export function buildServicePathEnv(
  execPath: string,
  currentPath: string | undefined,
  platform: SupportedServicePlatform,
  extraDirs: readonly string[] = [],
): string {
  const defaults =
    platform === 'darwin' ? `/opt/homebrew/bin:${COMMON_PATH}` : COMMON_PATH;
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const raw of [
    path.dirname(path.resolve(execPath)),
    ...extraDirs,
    ...(currentPath ? currentPath.split(':') : []),
    ...defaults.split(':'),
  ]) {
    const t = raw.trim();
    if (t && !hasControlChars(t) && path.isAbsolute(t) && !seen.has(t)) {
      seen.add(t);
      entries.push(t);
    }
  }
  return entries.join(':');
}

export function buildLaunchAgentPlist(spec: {
  label: string;
  programArguments: readonly string[];
  pathEnv: string;
  extraEnv?: Record<string, string>;
  stdoutLogPath: string;
  stderrLogPath: string;
}): string {
  const args = spec.programArguments
    .map((arg) => `    <string>${escapePlistXml(arg)}</string>`)
    .join('\n');
  const kv = (k: string, v: string) =>
    `  <key>${k}</key>\n  <string>${escapePlistXml(v)}</string>`;
  const env = [['PATH', spec.pathEnv], ...Object.entries(spec.extraEnv ?? {})]
    .map(
      ([key, value]) =>
        `    <key>${escapePlistXml(key)}</key>\n    <string>${escapePlistXml(value)}</string>`,
    )
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">\n<dict>',
    kv('Label', spec.label),
    `  <key>ProgramArguments</key>\n  <array>\n${args}\n  </array>`,
    `  <key>EnvironmentVariables</key>\n  <dict>\n${env}\n  </dict>`,
    '  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>5</integer>',
    kv('StandardOutPath', spec.stdoutLogPath),
    kv('StandardErrorPath', spec.stderrLogPath),
    '</dict>\n</plist>\n',
  ].join('\n');
}

export function buildSystemdUserUnit(spec: {
  programArguments: readonly string[];
  pathEnv: string;
  extraEnv?: Record<string, string>;
}): string {
  const env = [['PATH', spec.pathEnv], ...Object.entries(spec.extraEnv ?? {})]
    .map(
      ([key, value]) =>
        `Environment="${escapeSystemdEnvValue(key)}=${escapeSystemdEnvValue(value)}"`,
    )
    .join('\n');
  return [
    '[Unit]\nDescription=Qwen Code Personal NAT Worker\nAfter=network-online.target\nWants=network-online.target',
    `[Service]\nType=simple\nExecStart=${spec.programArguments.map(escapeSystemdArg).join(' ')}\n${env}\nRestart=on-failure\nRestartSec=5\nSuccessExitStatus=143\nStandardOutput=journal\nStandardError=journal`,
    '[Install]\nWantedBy=default.target\n',
  ].join('\n\n');
}

export function resolveWorkerProgramArguments(options?: {
  configPath?: string;
  env?: PersonalWorkerServiceEnv;
}): string[] {
  const serviceEnv = options?.env ?? {};
  const procEnv = serviceEnv.env ?? process.env;
  const homedir = serviceEnv.homedir ?? os.homedir();
  const configPath = resolveServiceConfigPath(options?.configPath, serviceEnv);
  const standardDefault = resolvePhysicalConfigPath(
    path.join(homedir, '.qwen', 'personal-worker.json'),
  );
  const configArgs =
    configPath !== standardDefault ? ['--config', configPath] : [];

  const compiledBun = serviceEnv.isCompiledBun ?? isCompiledBun();
  const rawCliEntry = (
    serviceEnv.cliEntry !== undefined ? serviceEnv.cliEntry : process.argv[1]
  )?.trim();
  if (!compiledBun && rawCliEntry && !BUNFS_RE.test(rawCliEntry)) {
    const resolvedCli = resolveCanonicalMaybe(rawCliEntry);
    if (
      DEV_LAUNCHER_RE.test(rawCliEntry) ||
      DEV_LAUNCHER_RE.test(resolvedCli)
    ) {
      throw new Error(
        `Refusing to install background service using dev launcher "${resolvedCli}". Use an installed "qwen" CLI.`,
      );
    }
    if (TS_ENTRY_RE.test(rawCliEntry) || TS_ENTRY_RE.test(resolvedCli)) {
      throw new Error(
        `Refusing to install background service from TypeScript dev entry "${resolvedCli}". Build and run the compiled "qwen" CLI before running "qwen worker service install".`,
      );
    }
  }

  // Prefer the stable QWEN_CODE_CLI launcher when it is directly executable
  // (regular file with X_OK and `#!` for script extensions) so background
  // services survive managed-npm version pruning.
  const rawLauncher = procEnv['QWEN_CODE_CLI']?.trim();
  if (
    rawLauncher &&
    !hasControlChars(rawLauncher) &&
    path.isAbsolute(rawLauncher)
  ) {
    const resolvedLauncher = path.resolve(rawLauncher);
    const canonicalLauncher = resolveCanonicalMaybe(resolvedLauncher);
    if (
      DEV_LAUNCHER_RE.test(resolvedLauncher) ||
      DEV_LAUNCHER_RE.test(canonicalLauncher)
    ) {
      throw new Error(
        `Refusing to install background service using dev launcher "${canonicalLauncher}". Build and run an installed "qwen" CLI before running "qwen worker service install".`,
      );
    }
    if (
      !TS_ENTRY_RE.test(rawLauncher) &&
      !TS_ENTRY_RE.test(canonicalLauncher) &&
      !isUnusableScriptEntry(resolvedLauncher) &&
      !isUnusableScriptEntry(canonicalLauncher)
    ) {
      return [resolvedLauncher, 'worker', 'start', ...configArgs];
    }
  }

  const execPath = path.resolve(serviceEnv.execPath ?? process.execPath);
  if (compiledBun) {
    return [execPath, 'worker', 'start', ...configArgs];
  }
  if (!rawCliEntry || BUNFS_RE.test(rawCliEntry)) {
    throw new Error(
      'Cannot determine a runnable Qwen Code CLI entry point for background service installation. Run "qwen worker service install" using an installed "qwen" CLI binary or set QWEN_CODE_CLI.',
    );
  }
  const resolvedEntry = resolveCanonicalMaybe(rawCliEntry);
  return resolvedEntry === resolveCanonicalMaybe(execPath)
    ? [execPath, 'worker', 'start', ...configArgs]
    : [execPath, resolvedEntry, 'worker', 'start', ...configArgs];
}

export function getPersonalWorkerServiceTarget(
  serviceEnv: PersonalWorkerServiceEnv = {},
): ServiceTarget {
  const platform = serviceEnv.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(
      `Background service management is supported on macOS (launchd) and Linux (systemd --user). On ${platform}, run "qwen worker start" using your platform service manager (such as Task Scheduler or NSSM).`,
    );
  }
  const homedir = serviceEnv.homedir ?? os.homedir();
  if (platform === 'darwin') {
    const uid =
      serviceEnv.uid ??
      (typeof process.getuid === 'function' ? process.getuid() : undefined);
    if (uid === undefined) {
      throw new Error(
        'Unable to determine current user ID for macOS launchd domain.',
      );
    }
    const logDir = path.join(homedir, '.qwen', 'logs');
    return {
      platform: 'darwin',
      manager: 'launchd',
      serviceName: LAUNCHD_LABEL,
      servicePath: path.join(
        homedir,
        'Library',
        'LaunchAgents',
        `${LAUNCHD_LABEL}.plist`,
      ),
      logDir,
      stdoutLogPath: path.join(logDir, 'personal-worker.out.log'),
      stderrLogPath: path.join(logDir, 'personal-worker.err.log'),
      uid,
    };
  }
  const rawXdg = (serviceEnv.env ?? process.env)['XDG_CONFIG_HOME']?.trim();
  const configRoot =
    rawXdg && path.isAbsolute(rawXdg) ? rawXdg : path.join(homedir, '.config');
  return {
    platform: 'linux',
    manager: 'systemd',
    serviceName: SYSTEMD_UNIT_NAME,
    servicePath: path.join(configRoot, 'systemd', 'user', SYSTEMD_UNIT_NAME),
  };
}

async function readServiceDefinition(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// Undefined means absent. Null means the installed command is unreadable or
// unrecognized, so we cannot attribute it to a config or safely restart it.
export async function getInstalledWorkerConfigPath(
  env: PersonalWorkerServiceEnv = {},
): Promise<string | null | undefined> {
  const platform = env.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') return undefined;
  const target = getPersonalWorkerServiceTarget(env);
  let definition: string | null;
  try {
    definition = await readServiceDefinition(target.servicePath);
  } catch {
    // Installed but unreadable: report unidentifiable, never "absent", so
    // disconnect refuses instead of deleting a config the supervisor needs.
    return null;
  }
  if (definition === null) return undefined;
  if (!definition) return null;
  let config: string | undefined;
  if (platform === 'darwin') {
    const match =
      /<string>worker<\/string>\s*<string>start<\/string>\s*(?:<string>--config<\/string>\s*<string>([^<]+)<\/string>\s*)?<\/array>/.exec(
        definition,
      );
    if (!match) return null;
    config = match[1]?.replace(
      /&(?:amp|lt|gt|quot|apos);/g,
      (entity) =>
        Object.keys(XML_ESCAPES).find((key) => XML_ESCAPES[key] === entity)!,
    );
  } else {
    const match =
      /^ExecStart=.+? worker start(?: --config ("(?:[^"\\]|\\.)*"|[^"\s]+))?$/m.exec(
        definition,
      );
    if (!match) return null;
    const arg = match[1];
    config = arg?.startsWith('"')
      ? arg.slice(1, -1).replace(/\\(["\\])|%%|\$\$/g, (pair) => pair[1])
      : arg;
  }
  if (config && !path.isAbsolute(config)) return null;
  try {
    return resolvePhysicalConfigPath(
      config ?? defaultPersonalWorkerConfigPath(env.homedir, {}),
    );
  } catch {
    return null;
  }
}

// The caller holds the config lock. A reinstall using another config can
// temporarily replace this definition and then restore it during rollback.
export async function getServiceConfigForDisconnect(
  env: PersonalWorkerServiceEnv = {},
): Promise<string | null | undefined> {
  const platform = env.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') return undefined;
  const { servicePath } = getPersonalWorkerServiceTarget(env);
  try {
    await fs.access(path.dirname(servicePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return withPersonalWorkerLock(servicePath, 'service', () =>
    getInstalledWorkerConfigPath(env),
  );
}

async function restoreOrRemove(
  filePath: string,
  previous: string | null,
): Promise<void> {
  if (previous !== null) {
    await writeFileAtomic(filePath, previous);
  } else {
    await fs.rm(filePath, { force: true });
  }
}

async function capDarwinLogFile(filePath: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.size <= MAX_LOG_TAIL_BYTES) return;
    handle = await fs.open(filePath, constants.O_RDWR | constants.O_NOFOLLOW);
    const { size, nlink } = await handle.stat();
    if (size <= MAX_LOG_TAIL_BYTES || nlink !== 1) return;
    const buffer = Buffer.allocUnsafe(MAX_LOG_TAIL_BYTES);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      buffer.length,
      size - buffer.length,
    );
    if (bytesRead !== buffer.length || (await handle.stat()).size !== size)
      return;
    // Keep tail -f attached to this inode. Truncating first would replay the tail.
    await handle.chmod(0o600);
    await handle.writeFile(buffer);
    if ((await handle.stat()).size === size)
      await handle.truncate(buffer.length);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(
        `Warning: could not trim ${filePath}: ${String(error)}\n`,
      );
    }
  } finally {
    await handle?.close().catch((error: unknown) => {
      process.stderr.write(
        `Warning: could not close log file ${filePath}: ${String(error)}\n`,
      );
    });
  }
}

async function unloadLaunchAgent(env: PersonalWorkerServiceEnv, ref: string) {
  const bootout = await runLaunchctl(env, ['bootout', ref]);
  if (bootout.error) ensureOk(bootout, 'launchctl bootout failed');
  for (let i = 0; i < BOOTOUT_POLL_ATTEMPTS; i++) {
    const probe = await runLaunchctl(env, ['print', ref]);
    if (isLaunchdNotFound(probe)) return bootout.status === 0;
    ensureOk(bootout, 'launchctl bootout failed');
    await (env.sleep ?? defaultSleep)(BOOTOUT_POLL_MS);
  }
  throw new Error(
    `Timed out waiting for launchd to unload ${ref} after bootout.`,
  );
}

export async function installPersonalWorkerService(options?: {
  configPath?: string;
  signal?: AbortSignal;
  env?: PersonalWorkerServiceEnv;
}): Promise<InstallPersonalWorkerServiceResult> {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const configPath = resolveServiceConfigPath(options?.configPath, serviceEnv);
  return withExistingWorkerConfig(configPath, async (config, lockSignal) => {
    options?.signal?.throwIfAborted();
    assertPersonalWorkerShellTransportSecure(
      config.serverUrl,
      config.allowShell,
    );
    await fs.mkdir(path.dirname(target.servicePath), {
      recursive: true,
      mode: 0o700,
    });
    return withPersonalWorkerLock(
      target.servicePath,
      'service',
      (serviceSignal) =>
        installLockedService(
          serviceEnv,
          target,
          configPath,
          AbortSignal.any([
            lockSignal,
            serviceSignal,
            ...(options?.signal ? [options.signal] : []),
          ]),
        ),
    );
  });
}

async function installLockedService(
  serviceEnv: PersonalWorkerServiceEnv,
  target: ServiceTarget,
  configPath: string,
  signal: AbortSignal,
): Promise<InstallPersonalWorkerServiceResult> {
  const sleep = serviceEnv.sleep ?? defaultSleep;
  const execPath = path.resolve(serviceEnv.execPath ?? process.execPath);
  const procEnv = serviceEnv.env ?? process.env;
  const programArguments = resolveWorkerProgramArguments({
    configPath,
    env: serviceEnv,
  });
  const pathEnv = buildServicePathEnv(
    execPath,
    procEnv['PATH'],
    target.platform,
    [path.dirname(programArguments[0])],
  );
  // A published 0.x launcher rejects unknown arguments, so the engine selection
  // travels as service environment instead of in the saved argv.
  const extraEnv =
    procEnv['QWEN_ENGINE'] === 'legacy' ? { QWEN_ENGINE: 'legacy' } : undefined;
  const previous = await readServiceDefinition(target.servicePath);
  signal.throwIfAborted();

  if (target.platform === 'darwin') {
    const domain = `gui/${target.uid}`;
    const ref = `${domain}/${target.serviceName}`;
    await fs.mkdir(target.logDir!, { recursive: true, mode: 0o700 });
    try {
      if ((await fs.lstat(target.logDir!)).isDirectory()) {
        await fs.chmod(target.logDir!, 0o700);
      }
    } catch (error) {
      process.stderr.write(
        `Warning: could not tighten permissions on ${target.logDir!}: ${String(error)}\n`,
      );
    }
    const plist = buildLaunchAgentPlist({
      label: target.serviceName,
      programArguments,
      pathEnv,
      extraEnv,
      stdoutLogPath: target.stdoutLogPath!,
      stderrLogPath: target.stderrLogPath!,
    });
    signal.throwIfAborted();
    const wasLoaded = await unloadLaunchAgent(serviceEnv, ref);
    const bootstrap = () =>
      runLaunchctl(serviceEnv, ['bootstrap', domain, target.servicePath]);
    let written = false;
    try {
      signal.throwIfAborted();
      await writeFileAtomic(target.servicePath, plist, signal);
      written = true;
      await capDarwinLogFile(target.stdoutLogPath!);
      await capDarwinLogFile(target.stderrLogPath!);
      for (let n = 1; ; n++) {
        signal.throwIfAborted();
        const result = await bootstrap();
        if (result.status === 0 && !result.error) break;
        if (
          signal.aborted ||
          n >= BOOTSTRAP_RETRIES ||
          !isTransientBootstrapError(result)
        ) {
          ensureOk(result, 'launchctl bootstrap failed');
        }
        await sleep(BOOTSTRAP_RETRY_MS * n);
      }
    } catch (error) {
      try {
        if (written) await restoreOrRemove(target.servicePath, previous);
        if (previous !== null && wasLoaded) {
          ensureOk(await bootstrap(), 'launchctl bootstrap failed');
        }
      } catch (rollbackError) {
        throw new Error(
          `${String(error)}; restoring previous launchd service also failed: ${String(rollbackError)}`,
        );
      }
      throw error;
    }
    // launchd spawns RunAtLoad jobs asynchronously after bootstrap returns;
    // poll briefly so a healthy install is not reported as exited.
    let running: boolean | undefined;
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) break;
      const post = await runLaunchctl(serviceEnv, ['print', ref]);
      running = isLaunchdNotFound(post)
        ? false
        : parseLaunchctlPrint(post)?.running;
      if (
        running === true ||
        signal.aborted ||
        attempt >= POST_BOOTSTRAP_POLL_ATTEMPTS
      )
        break;
      await sleep(POST_BOOTSTRAP_POLL_MS);
    }
    return {
      ...targetIdentity(target),
      configPath,
      running,
      stdoutLogPath: target.stdoutLogPath,
      stderrLogPath: target.stderrLogPath,
    };
  }

  const systemctl = async (...args: string[]) => {
    const result = await runSystemctl(serviceEnv, args);
    ensureOk(result, `systemctl --user ${args[0]} failed`);
    return result.stdout;
  };
  const unit = target.serviceName;
  let priorActive = false;
  let priorEnabled = false;
  if (previous !== null) {
    const props = parseKeyValueLines(
      await systemctl('show', unit, '--property=ActiveState,UnitFileState'),
    );
    if (!props['ActiveState'] || !props['UnitFileState']) {
      throw new Error(`Cannot determine the previous state of ${unit}.`);
    }
    priorActive = /^(active|activating|reloading)$/.test(props['ActiveState']);
    priorEnabled = /^(enabled|enabled-runtime)$/.test(props['UnitFileState']);
  }
  await writeFileAtomic(
    target.servicePath,
    buildSystemdUserUnit({ programArguments, pathEnv, extraEnv }),
    signal,
  );
  let enableAttempted = false;
  let restartAttempted = false;
  try {
    signal.throwIfAborted();
    await systemctl('daemon-reload');
    signal.throwIfAborted();
    enableAttempted = true;
    await systemctl('enable', unit);
    signal.throwIfAborted();
    restartAttempted = true;
    await systemctl('restart', unit);
  } catch (error) {
    try {
      // A failed disable must not leave the new definition on disk.
      const disable =
        enableAttempted && previous === null
          ? await runSystemctl(serviceEnv, ['disable', '--now', unit])
          : undefined;
      await restoreOrRemove(target.servicePath, previous);
      await systemctl('daemon-reload');
      if (disable) ensureOk(disable, 'systemctl --user disable --now failed');
      if (previous !== null) {
        if (enableAttempted && !priorEnabled) await systemctl('disable', unit);
        if (restartAttempted)
          await systemctl(priorActive ? 'restart' : 'stop', unit);
      }
    } catch (rollbackError) {
      throw new Error(
        `${String(error)}; restoring previous systemd service also failed: ${String(rollbackError)}`,
      );
    }
    throw error;
  }
  const post = await runSystemctl(serviceEnv, [
    'show',
    unit,
    '--property=ActiveState,SubState,MainPID',
    '--no-pager',
  ]);
  return {
    ...targetIdentity(target),
    configPath,
    running:
      post.status === 0 && !post.error
        ? parseSystemdState(post.stdout).running
        : undefined,
  };
}

export async function uninstallPersonalWorkerService(options?: {
  env?: PersonalWorkerServiceEnv;
}): Promise<ServiceIdentity & { removed: boolean }> {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const existed = existsSync(target.servicePath);

  if (target.platform === 'darwin') {
    const ref = `gui/${target.uid}/${target.serviceName}`;
    const wasLoaded = await unloadLaunchAgent(serviceEnv, ref);
    if (existed) await fs.rm(target.servicePath, { force: true });
    return {
      ...targetIdentity(target),
      removed: existed || wasLoaded,
    };
  }

  const disable = await runSystemctl(serviceEnv, [
    'disable',
    '--now',
    target.serviceName,
  ]);
  if (disable.error) ensureOk(disable, 'systemctl --user disable --now failed');
  if (disable.status !== 0) {
    const show = await runSystemctl(serviceEnv, [
      'show',
      target.serviceName,
      '--property=LoadState,ActiveState',
      '--no-pager',
    ]);
    if (show.error || show.status !== 0) {
      throw new Error(
        `systemctl --user disable --now failed: ${formatFailure(disable)} (unable to verify unit state: ${formatFailure(show)})`,
      );
    }
    const props = parseKeyValueLines(show.stdout);
    const active = props['ActiveState'] ?? '';
    if (
      props['LoadState'] !== 'not-found' &&
      active !== 'inactive' &&
      active !== 'failed'
    ) {
      throw new Error(
        `systemctl --user disable --now failed: unit is still ${active || 'active'} (${formatFailure(disable)})`,
      );
    }
  }
  if (existed) {
    await fs.rm(target.servicePath, { force: true });
    ensureOk(
      await runSystemctl(serviceEnv, ['daemon-reload']),
      `Removed unit file ${target.servicePath}, but systemctl --user daemon-reload failed`,
    );
  }
  return { ...targetIdentity(target), removed: existed };
}

export async function restartPersonalWorkerService(options?: {
  env?: PersonalWorkerServiceEnv;
}): Promise<ServiceIdentity> {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  if (!existsSync(target.servicePath)) {
    throw new Error(
      `Personal worker service is not installed (${target.servicePath}). Run "qwen worker service install" first.`,
    );
  }
  if (target.platform === 'darwin') {
    const domain = `gui/${target.uid}`;
    const ref = `${domain}/${target.serviceName}`;
    await capDarwinLogFile(target.stdoutLogPath!);
    await capDarwinLogFile(target.stderrLogPath!);
    const kickstart = await runLaunchctl(serviceEnv, ['kickstart', '-k', ref]);
    if (kickstart.status !== 0) {
      const bootstrap = await runLaunchctl(serviceEnv, [
        'bootstrap',
        domain,
        target.servicePath,
      ]);
      if (bootstrap.status !== 0) {
        throw new Error(
          `Failed to restart launchd service ${ref}: ${formatFailure(kickstart)}; bootstrap fallback failed: ${formatFailure(bootstrap)}`,
        );
      }
    }
  } else {
    ensureOk(
      await runSystemctl(serviceEnv, ['restart', target.serviceName]),
      'systemctl --user restart failed',
    );
  }
  return targetIdentity(target);
}

function parseLaunchctlPrint(result: CommandRunResult) {
  if (result.status !== 0 || result.error) return null;
  const { stdout } = result;
  const state = /^\s*state\s*=\s*(.+)$/m.exec(stdout)?.[1]?.trim() || 'loaded';
  const pid = Number.parseInt(
    /^\s*pid\s*=\s*(\d+)/m.exec(stdout)?.[1] ?? '',
    10,
  );
  const exit = Number.parseInt(
    /^\s*last exit code\s*=\s*(-?\d+)/m.exec(stdout)?.[1] ?? '',
    10,
  );
  return {
    state,
    running: state === 'running' || pid > 0,
    pid: Number.isFinite(pid) && pid > 0 ? pid : null,
    lastExitCode: Number.isFinite(exit) ? exit : null,
  };
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return props;
}

function parseSystemdState(stdout: string) {
  const props = parseKeyValueLines(stdout);
  const active = props['ActiveState'] ?? '';
  const sub = props['SubState'] ?? '';
  const pidRaw = Number.parseInt(props['MainPID'] ?? '0', 10);
  const pid = Number.isFinite(pidRaw) && pidRaw > 0 ? pidRaw : null;
  return {
    active,
    sub,
    pid,
    loaded: props['LoadState'] === 'loaded',
    running: active === 'active' && (sub === 'running' || pid !== null),
    unitFileState: props['UnitFileState'] || null,
  };
}

export interface PersonalWorkerServiceStatus extends ServiceIdentity {
  installed: boolean;
  loaded: boolean;
  running: boolean;
  state: string;
  pid: number | null;
  configPath: string | null;
  serviceConfigPath?: string | null;
  configPresent: boolean | null;
  configError?: string;
  serviceConfigError?: string;
  managerError?: string;
  worker?: {
    nodeId: string;
    displayName: string;
    serverUrl: string;
    clientVersion: string;
    protocolVersion: number;
    allowedRoots: string[];
    allowShell: boolean;
  };
  lastExitCode?: number | null;
  logPaths?: { stdout: string; stderr: string };
  unitFileState?: string | null;
  logCommand?: string;
}

export async function getPersonalWorkerServiceStatus(options?: {
  configPath?: string;
  env?: PersonalWorkerServiceEnv;
}): Promise<PersonalWorkerServiceStatus> {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const serviceConfigPath = await getInstalledWorkerConfigPath(serviceEnv);
  const installed = serviceConfigPath !== undefined;
  const configPath =
    options?.configPath !== undefined || !installed
      ? resolveServiceConfigPath(options?.configPath, serviceEnv)
      : serviceConfigPath;
  let configError: string | undefined;
  const cfg = configPath
    ? await loadPersonalWorkerConfig(configPath).catch(() => {
        configError = 'Cannot read or parse personal worker config.';
        return null;
      })
    : null;
  const clientVersion = cfg
    ? await getCliVersion().catch(() => 'unknown')
    : undefined;
  const worker = cfg
    ? {
        nodeId: cfg.nodeId,
        displayName: cfg.displayName,
        serverUrl: cfg.serverUrl,
        clientVersion: clientVersion ?? 'unknown',
        protocolVersion: PERSONAL_WORKER_PROTOCOL_VERSION,
        allowedRoots: cfg.allowedRoots,
        allowShell: cfg.allowShell,
      }
    : undefined;
  const base = {
    ...targetIdentity(target),
    installed,
    configPath,
    serviceConfigPath,
    configPresent: configPath ? cfg !== null || !!configError : null,
    ...(configError ? { configError } : {}),
    ...(serviceConfigPath === null
      ? { serviceConfigError: 'Cannot identify the installed worker config.' }
      : {}),
    ...(worker ? { worker } : {}),
  };

  if (target.platform === 'darwin') {
    const res = await runLaunchctl(serviceEnv, [
      'print',
      `gui/${target.uid}/${target.serviceName}`,
    ]);
    const parsed = parseLaunchctlPrint(res);
    const loaded = parsed !== null;
    const failed = !loaded && !isLaunchdNotFound(res);
    return {
      ...base,
      loaded,
      running: parsed?.running ?? false,
      ...(failed ? { managerError: formatFailure(res) } : {}),
      state: failed
        ? 'unknown'
        : loaded
          ? (parsed?.state ?? 'loaded')
          : installed
            ? 'stopped'
            : 'not_installed',
      pid: parsed?.pid ?? null,
      lastExitCode: parsed?.lastExitCode ?? null,
      logPaths: {
        stdout: target.stdoutLogPath!,
        stderr: target.stderrLogPath!,
      },
    };
  }

  const logCommand = `journalctl --user -u ${target.serviceName} -n ${DEFAULT_SERVICE_LOG_LINES} --no-pager`;
  const show = await runSystemctl(serviceEnv, [
    'show',
    target.serviceName,
    '--property=LoadState,ActiveState,SubState,MainPID,UnitFileState',
    '--no-pager',
  ]);
  if (show.status !== 0) {
    return {
      ...base,
      loaded: false,
      running: false,
      state: installed ? 'unknown' : 'not_installed',
      pid: null,
      logCommand,
      managerError: formatFailure(show),
    };
  }
  const { active, sub, ...state } = parseSystemdState(show.stdout);
  return {
    ...base,
    ...state,
    state:
      !installed && !state.loaded
        ? 'not_installed'
        : sub
          ? `${active || 'unknown'} (${sub})`
          : active || 'unknown',
    logCommand,
  };
}

async function readFileTailWindow(filePath: string) {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const readSize = Math.min(size, MAX_LOG_TAIL_BYTES);
    const offset = size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buffer, 0, readSize, offset);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
    }
    return { text, truncated: offset > 0 };
  } finally {
    await handle.close();
  }
}

async function streamOrThrow(
  serviceEnv: PersonalWorkerServiceEnv,
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ output: string; streamed: boolean }> {
  const code = await (
    serviceEnv.runStreamingCommand ?? defaultRunStreamingCommand
  )(command, args, signal);
  if (code !== 0 && !signal?.aborted) {
    throw new Error(`${command} exited with code ${code}.`);
  }
  return { output: '', streamed: true };
}

export async function readPersonalWorkerServiceLogs(options?: {
  lines?: number;
  follow?: boolean;
  signal?: AbortSignal;
  env?: PersonalWorkerServiceEnv;
}): Promise<{ output: string; streamed: boolean }> {
  const lines = options?.lines ?? DEFAULT_SERVICE_LOG_LINES;
  if (!Number.isInteger(lines) || lines < 1 || lines > MAX_SERVICE_LOG_LINES) {
    throw new Error(
      `--lines must be an integer between 1 and ${MAX_SERVICE_LOG_LINES}.`,
    );
  }
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const follow = options?.follow === true;

  if (target.platform === 'darwin') {
    const candidates = [target.stdoutLogPath!, target.stderrLogPath!];
    const existing = candidates.filter((p) => existsSync(p));
    if (existing.length === 0) {
      return {
        output: `No personal worker service log files found yet (${candidates.join(', ')}).\n`,
        streamed: false,
      };
    }
    if (follow) {
      return streamOrThrow(
        serviceEnv,
        'tail',
        ['-n', String(lines), '-f', '--', ...existing],
        options?.signal,
      );
    }
    const sections: Array<[string, string]> = [];
    for (const filePath of existing) {
      const { text: raw, truncated } = await readFileTailWindow(filePath);
      const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
      if (trimmed) {
        const tail = trimmed.split('\n').slice(-lines);
        const notice =
          truncated && tail.length < lines
            ? '[Log truncated to the last 2 MiB]\n'
            : '';
        sections.push([filePath, `${notice}${tail.join('\n')}\n`]);
      }
    }
    const output =
      sections.length === 0
        ? `Personal worker service log files are empty (${existing.join(', ')}).\n`
        : sections.length === 1
          ? sections[0][1]
          : sections.map(([p, c]) => `==> ${p} <==\n${c}`).join('\n');
    return { output, streamed: false };
  }

  const args = [
    '--user',
    '-u',
    target.serviceName,
    '-n',
    String(lines),
    '--no-pager',
  ];
  if (follow) {
    return streamOrThrow(
      serviceEnv,
      'journalctl',
      [...args, '-f'],
      options?.signal,
    );
  }
  const res = await (serviceEnv.runCommand ?? defaultRunCommand)(
    'journalctl',
    args,
  );
  ensureOk(res, 'journalctl failed');
  const output = res.stdout.trim()
    ? res.stdout.replace(/\n?$/, '\n')
    : `No journal logs found for ${target.serviceName}.\n`;
  return { output, streamed: false };
}
