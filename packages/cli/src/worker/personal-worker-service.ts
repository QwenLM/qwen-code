/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUnusableScriptEntry } from '@qwen-code/qwen-code-core/services/shellContextEnv.js';
import { isCompiledBun } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  assertPersonalWorkerShellTransportSecure,
  defaultPersonalWorkerConfigPath,
  hasControlChars,
  loadPersonalWorkerConfig,
  resolveCanonicalMaybe,
  resolveExplicitConfigPath,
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
const MAX_LOG_TAIL_BYTES = 2 * 1024 * 1024;
const TS_ENTRY_RE = /\.tsx?$/i;
const BUNFS_RE = /^\/\$bunfs\//i;
const DEV_LAUNCHER_RE = /(?:^|[\\/])scripts[\\/]dev\.js$/i;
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
) => CommandRunResult;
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
  stdoutLogPath?: string;
  stderrLogPath?: string;
}

interface ServiceTarget extends ServiceIdentity {
  logDir?: string;
  stdoutLogPath?: string;
  stderrLogPath?: string;
  uid?: number;
}

const defaultRunCommand: CommandRunner = (command, args) => {
  const r = spawnSync(command, args, { encoding: 'utf8' });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? r.error?.message ?? '',
    error: r.error,
  };
};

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
  const explicit = resolveExplicitConfigPath(configPath);
  if (explicit) return path.resolve(explicit);
  return path.resolve(
    defaultPersonalWorkerConfigPath(
      serviceEnv.homedir ?? os.homedir(),
      serviceEnv.env ?? process.env,
    ),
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
  stdoutLogPath: string;
  stderrLogPath: string;
}): string {
  const args = spec.programArguments
    .map((arg) => `    <string>${escapePlistXml(arg)}</string>`)
    .join('\n');
  const kv = (k: string, v: string) =>
    `  <key>${k}</key>\n  <string>${escapePlistXml(v)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">\n<dict>',
    kv('Label', spec.label),
    `  <key>ProgramArguments</key>\n  <array>\n${args}\n  </array>`,
    `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>${escapePlistXml(spec.pathEnv)}</string>\n  </dict>`,
    '  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>5</integer>',
    kv('StandardOutPath', spec.stdoutLogPath),
    kv('StandardErrorPath', spec.stderrLogPath),
    '</dict>\n</plist>\n',
  ].join('\n');
}

export function buildSystemdUserUnit(spec: {
  programArguments: readonly string[];
  pathEnv: string;
}): string {
  return [
    '[Unit]\nDescription=Qwen Code Personal NAT Worker\nAfter=network-online.target\nWants=network-online.target',
    `[Service]\nType=simple\nExecStart=${spec.programArguments.map(escapeSystemdArg).join(' ')}\nEnvironment="PATH=${escapeSystemdEnvValue(spec.pathEnv)}"\nRestart=on-failure\nRestartSec=5\nSuccessExitStatus=143\nStandardOutput=journal\nStandardError=journal`,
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
  const standardDefault = path.resolve(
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

export function isPersonalWorkerServiceInstalled(
  serviceEnv: PersonalWorkerServiceEnv = {},
): boolean {
  const platform = serviceEnv.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') return false;
  try {
    return existsSync(getPersonalWorkerServiceTarget(serviceEnv).servicePath);
  } catch {
    return false;
  }
}

async function restoreOrRemove(
  filePath: string,
  previous: string | null,
): Promise<void> {
  if (previous !== null) {
    await writeFileAtomic(filePath, previous, 0o600).catch(() => {});
  } else {
    await fs.rm(filePath, { force: true }).catch(() => {});
  }
}

export async function installPersonalWorkerService(options?: {
  configPath?: string;
  env?: PersonalWorkerServiceEnv;
}): Promise<InstallPersonalWorkerServiceResult> {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const configPath = resolveServiceConfigPath(options?.configPath, serviceEnv);
  const config = await loadPersonalWorkerConfig(configPath);
  if (!config) {
    throw new Error(
      `No personal worker configuration found at ${configPath}. Run "qwen worker connect --server <url>" first.`,
    );
  }
  assertPersonalWorkerShellTransportSecure(config.serverUrl, config.allowShell);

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
  const previous = await fs
    .readFile(target.servicePath, 'utf8')
    .catch(() => null);

  if (target.platform === 'darwin') {
    const domain = `gui/${target.uid}`;
    const ref = `${domain}/${target.serviceName}`;
    await fs.mkdir(target.logDir!, { recursive: true, mode: 0o700 });
    const plist = buildLaunchAgentPlist({
      label: target.serviceName,
      programArguments,
      pathEnv,
      stdoutLogPath: target.stdoutLogPath!,
      stderrLogPath: target.stderrLogPath!,
    });
    const bootout = runLaunchctl(serviceEnv, ['bootout', ref]);
    if (bootout.error) ensureOk(bootout, 'launchctl bootout failed');
    let stillLoaded = false;
    for (let i = 0; i < BOOTOUT_POLL_ATTEMPTS; i++) {
      stillLoaded = runLaunchctl(serviceEnv, ['print', ref]).status === 0;
      if (!stillLoaded) break;
      await sleep(BOOTOUT_POLL_MS);
    }
    if (stillLoaded) {
      throw new Error(
        bootout.status === 0
          ? `Timed out waiting for launchd to unload ${ref} after bootout.`
          : `launchctl bootout did not unload ${ref}: ${formatFailure(bootout)}`,
      );
    }

    await writeFileAtomic(target.servicePath, plist, 0o600);
    let bootstrap: CommandRunResult = { status: 1, stdout: '', stderr: '' };
    for (let n = 1; n <= BOOTSTRAP_RETRIES; n++) {
      bootstrap = runLaunchctl(serviceEnv, [
        'bootstrap',
        domain,
        target.servicePath,
      ]);
      if (bootstrap.status === 0) break;
      if (n < BOOTSTRAP_RETRIES && isTransientBootstrapError(bootstrap)) {
        await sleep(BOOTSTRAP_RETRY_MS * n);
      } else {
        break;
      }
    }
    if (bootstrap.status !== 0) {
      await restoreOrRemove(target.servicePath, previous);
      ensureOk(bootstrap, 'launchctl bootstrap failed');
    }
    return {
      ...targetIdentity(target),
      configPath,
      stdoutLogPath: target.stdoutLogPath,
      stderrLogPath: target.stderrLogPath,
    };
  }

  await writeFileAtomic(
    target.servicePath,
    buildSystemdUserUnit({ programArguments, pathEnv }),
    0o600,
  );
  let enabled = false;
  for (const args of [
    ['daemon-reload'],
    ['enable', target.serviceName],
    ['restart', target.serviceName],
  ]) {
    const result = runSystemctl(serviceEnv, args);
    if (result.status !== 0) {
      if (enabled && previous === null) {
        runSystemctl(serviceEnv, ['disable', target.serviceName]);
      }
      await restoreOrRemove(target.servicePath, previous);
      runSystemctl(serviceEnv, ['daemon-reload']);
      ensureOk(result, `systemctl --user ${args[0]} failed`);
    }
    if (args[0] === 'enable') enabled = true;
  }
  return { ...targetIdentity(target), configPath };
}

export async function uninstallPersonalWorkerService(options?: {
  env?: PersonalWorkerServiceEnv;
}): Promise<ServiceIdentity & { removed: boolean }> {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const existed = existsSync(target.servicePath);

  if (target.platform === 'darwin') {
    const ref = `gui/${target.uid}/${target.serviceName}`;
    const bootout = runLaunchctl(serviceEnv, ['bootout', ref]);
    if (
      bootout.error ||
      (bootout.status !== 0 &&
        !isLaunchdNotFound(runLaunchctl(serviceEnv, ['print', ref])))
    ) {
      ensureOk(bootout, 'launchctl bootout failed');
    }
    if (existed) await fs.rm(target.servicePath, { force: true });
    return {
      ...targetIdentity(target),
      removed: existed || bootout.status === 0,
    };
  }

  const disable = runSystemctl(serviceEnv, [
    'disable',
    '--now',
    target.serviceName,
  ]);
  if (disable.error) ensureOk(disable, 'systemctl --user disable --now failed');
  if (disable.status !== 0) {
    const show = runSystemctl(serviceEnv, [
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
      runSystemctl(serviceEnv, ['daemon-reload']),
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
    const kickstart = runLaunchctl(serviceEnv, ['kickstart', '-k', ref]);
    if (kickstart.status !== 0) {
      const bootstrap = runLaunchctl(serviceEnv, [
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
      runSystemctl(serviceEnv, ['restart', target.serviceName]),
      'systemctl --user restart failed',
    );
  }
  return targetIdentity(target);
}

function parseLaunchctlPrint(stdout: string) {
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

export async function getPersonalWorkerServiceStatus(options?: {
  configPath?: string;
  env?: PersonalWorkerServiceEnv;
}) {
  const serviceEnv = options?.env ?? {};
  const target = getPersonalWorkerServiceTarget(serviceEnv);
  const installed = existsSync(target.servicePath);
  const configPath = resolveServiceConfigPath(options?.configPath, serviceEnv);
  const cfg = await loadPersonalWorkerConfig(configPath).catch(() => null);
  const worker = cfg
    ? {
        nodeId: cfg.nodeId,
        displayName: cfg.displayName,
        serverUrl: cfg.serverUrl,
        allowedRoots: cfg.allowedRoots,
        allowShell: cfg.allowShell,
      }
    : undefined;
  const base = {
    ...targetIdentity(target),
    installed,
    configPath,
    configPresent: cfg !== null,
    ...(worker ? { worker } : {}),
  };

  if (target.platform === 'darwin') {
    const res = runLaunchctl(serviceEnv, [
      'print',
      `gui/${target.uid}/${target.serviceName}`,
    ]);
    const loaded = res.status === 0;
    const parsed = loaded ? parseLaunchctlPrint(res.stdout) : null;
    return {
      ...base,
      loaded,
      running: loaded && (parsed?.state === 'running' || parsed?.pid !== null),
      state: loaded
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
  const show = runSystemctl(serviceEnv, [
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
  const props = parseKeyValueLines(show.stdout);
  const active = props['ActiveState'] ?? '';
  const sub = props['SubState'] ?? '';
  const pidRaw = Number.parseInt(props['MainPID'] ?? '0', 10);
  const pid = Number.isFinite(pidRaw) && pidRaw > 0 ? pidRaw : null;
  const loaded = props['LoadState'] === 'loaded';
  return {
    ...base,
    loaded,
    running: active === 'active' && (sub === 'running' || pid !== null),
    state:
      !installed && !loaded
        ? 'not_installed'
        : sub
          ? `${active || 'unknown'} (${sub})`
          : active || 'unknown',
    pid,
    unitFileState: props['UnitFileState'] || null,
    logCommand,
  };
}

async function readFileTailWindow(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return '';
    const readSize = Math.min(size, MAX_LOG_TAIL_BYTES);
    const offset = size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buffer, 0, readSize, offset);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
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
      const raw = await readFileTailWindow(filePath);
      const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
      if (trimmed) {
        sections.push([
          filePath,
          `${trimmed.split('\n').slice(-lines).join('\n')}\n`,
        ]);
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
  const res = (serviceEnv.runCommand ?? defaultRunCommand)('journalctl', args);
  ensureOk(res, 'journalctl failed');
  const output = res.stdout.trim()
    ? res.stdout.replace(/\n?$/, '\n')
    : `No journal logs found for ${target.serviceName}.\n`;
  return { output, streamed: false };
}
