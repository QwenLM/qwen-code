/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import {
  getPlugin,
  isBuiltinChannelType,
} from '@qwen-code/serve/support/commands/channel/channel-registry.js';
import {
  loadChannelsConfig,
  loadChannelsFromExtensions,
  parseConfiguredChannels,
} from '../commands/channel/runtime.js';
import {
  isManagedLocalDatabaseEnvKey,
  type ManagedLocalDatabaseConfig,
} from './managed-local-database.js';
import { signedManagedHeaders } from './managed-local-web.js';
import type { ServeChannelSelection } from './types.js';

const WORKSPACE_CREATE_ROUTE = '/api/agent/web-shell/v1/workspaces/create';
const CHANNEL_READY_TIMEOUT_MS = 30_000;
const CHANNEL_RESTART_WINDOW_MS = 60_000;
const CHANNEL_MAX_RESTARTS_IN_WINDOW = 3;
const CHANNEL_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000] as const;
const MAX_READINESS_LOG_SCAN_BYTES = 64 * 1024;
const MAX_READINESS_SCAN_PER_POLL_BYTES = 1024 * 1024;
const MAX_READINESS_CARRY_CHARS = 4 * 1024;
const MAX_FAILURE_TAIL_BYTES = 4 * 1024;

const ENABLED_MANAGED_CHANNEL_ADAPTERS: ReadonlySet<string> = new Set(
  MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS,
);

export interface ResolvedManagedLocalChannel {
  readonly name: string;
  readonly type: string;
  readonly cwd: string;
  readonly explicitCwd: boolean;
}

export interface ManagedLocalWorkspaceBinding {
  readonly workspaceId: string;
  readonly cwdRelative: string;
}

export interface ManagedLocalChannelSupervisorHandle {
  readonly names: readonly string[];
  stopAll(): Promise<void>;
}

export interface BindManagedLocalChannelWorkspacesInput {
  readonly javaUrl: string;
  readonly signingKey: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly defaultWorkspace: ManagedLocalWorkspaceBinding;
  readonly channels: readonly ResolvedManagedLocalChannel[];
  readonly managedOnly: boolean;
  readonly explicitServeWorkspace: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly realpathImpl?: (targetPath: string) => Promise<string>;
}

export interface StartManagedLocalChannelsInput {
  readonly channels: readonly ResolvedManagedLocalChannel[];
  readonly bindings: ReadonlyMap<string, ManagedLocalWorkspaceBinding>;
  readonly cliEntry: string;
  readonly internalUrl: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly configCwd: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly database: ManagedLocalDatabaseConfig;
  readonly logsDirectory: string;
  readonly shutdownSignal: AbortSignal;
  readonly spawnLoggedChild: (
    name: string,
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => { child: ChildProcess; logPath: string };
  readonly stopChild: (child: ChildProcess, group: boolean) => Promise<void>;
  readonly getStartupFailure?: () => Error | undefined;
  readonly readyTimeoutMs?: number;
  readonly restartBackoffMs?: readonly number[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// Must stay in sync with the running line emitted in
// `packages/cli/src/commands/channel/managed-channel-command.ts`.
function hasChannelReadyLine(logDelta: string, channelName: string): boolean {
  const pattern = new RegExp(
    `^Managed .+ channel "${escapeRegExp(channelName)}" is running \\(generation \\d+\\)\\.$`,
    'mu',
  );
  return pattern.test(logDelta);
}

export function channelChildLogName(channelName: string): string {
  const safe =
    channelName.replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 32) || 'channel';
  const digest = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 8);
  return `channel-${safe}-${digest}`;
}

const MANAGED_CHANNEL_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,128}$/u;

export function managedChannelIdForName(channelName: string): string {
  if (MANAGED_CHANNEL_ID_PATTERN.test(channelName)) return channelName;
  const sanitized = channelName
    .replace(/[^A-Za-z0-9._:@+-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 96);
  const digest = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 16);
  return `${sanitized.length > 0 ? sanitized : 'channel'}-${digest}`;
}

export function buildManagedChannelChildArgs(
  channel: Pick<ResolvedManagedLocalChannel, 'name'>,
  binding: ManagedLocalWorkspaceBinding,
  input: {
    readonly cliEntry: string;
    readonly internalUrl: string;
    readonly tenantId: string;
    readonly actorId: string;
    readonly configCwd: string;
  },
): string[] {
  return [
    input.cliEntry,
    'channel',
    'managed',
    channel.name,
    '--channel-id',
    managedChannelIdForName(channel.name),
    '--control-plane',
    input.internalUrl,
    '--tenant',
    input.tenantId,
    '--actor',
    input.actorId,
    '--workspace',
    binding.workspaceId,
    '--cwd-relative',
    binding.cwdRelative,
    '--cwd',
    input.configCwd,
  ];
}

export function buildManagedChannelChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  database: ManagedLocalDatabaseConfig,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(baseEnv).filter(([name]) => {
      const normalized = name.replace(/\./gu, '_').toUpperCase();
      return (
        !normalized.startsWith('SPRING_') &&
        !normalized.startsWith('SERVER_') &&
        !normalized.startsWith('MANAGEMENT_') &&
        !normalized.startsWith('QWEN_MANAGED_LOCAL_DB_') &&
        !normalized.startsWith('QWEN_MANAGED_AGENT_') &&
        !normalized.startsWith('QWEN_HOSTED_') &&
        normalized !== 'QWEN_SERVER_TOKEN' &&
        !isManagedLocalDatabaseEnvKey(name, database)
      );
    }),
  );
}

export async function resolveManagedLocalChannels(
  selection: ServeChannelSelection,
  configCwd: string,
): Promise<ResolvedManagedLocalChannel[]> {
  await loadChannelsFromExtensions(configCwd);
  const channelsConfig = loadChannelsConfig(configCwd);
  const names =
    selection.mode === 'all' ? Object.keys(channelsConfig) : selection.names;
  if (names.length === 0) {
    throw new Error('No channels configured in settings.json.');
  }
  for (const name of names) {
    const raw = Object.hasOwn(channelsConfig, name)
      ? channelsConfig[name]
      : undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(
        `Error in channel "${name}": channel is not configured. Add a "${name}" entry under "channels" in settings.json.`,
      );
    }
  }
  const parsed = await parseConfiguredChannels(channelsConfig, names, {
    defaultCwd: configCwd,
  });
  const supportedLabel = [...ENABLED_MANAGED_CHANNEL_ADAPTERS].join(', ');
  const resolved: ResolvedManagedLocalChannel[] = [];
  for (const channel of parsed) {
    const channelType = channel.config.type;
    const plugin = await getPlugin(channelType);
    const extensionManaged = typeof plugin?.createManagedAdapter === 'function';
    const builtInManaged =
      (await isBuiltinChannelType(channelType)) &&
      ENABLED_MANAGED_CHANNEL_ADAPTERS.has(channelType);
    if (!extensionManaged && !builtInManaged) {
      throw new Error(
        `Channel "${channel.name}" has type "${channelType}", which is not enabled on the managed path (supported: ${supportedLabel}).`,
      );
    }
    const rawCwd = channel.rawConfig?.['cwd'];
    const explicitCwd = typeof rawCwd === 'string' && rawCwd.trim().length > 0;
    resolved.push({
      name: channel.name,
      type: channelType,
      cwd: channel.config.cwd,
      explicitCwd,
    });
  }
  return resolved;
}

export function parseManagedLocalWorkspaceSummary(
  raw: unknown,
): ManagedLocalWorkspaceBinding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Workspace admission returned an invalid response body.');
  }
  const record = raw as Record<string, unknown>;
  const workspaceId = record['workspaceId'];
  if (typeof workspaceId !== 'string' || workspaceId.trim().length === 0) {
    throw new Error('Workspace admission response is missing workspaceId.');
  }
  const rawRelative = record['defaultCwdRelative'];
  const cwdRelative =
    typeof rawRelative === 'string' && rawRelative.trim().length > 0
      ? rawRelative
      : '.';
  return { workspaceId, cwdRelative };
}

function sanitizeWorkspaceDisplayName(directoryPath: string): string {
  const base = path.basename(directoryPath);
  const cleaned = [...base]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim()
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : 'Channel workspace';
}

function isInvalidLocalDirectoryError(
  status: number,
  bodyText: string,
): boolean {
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(bodyText) as {
      code?: unknown;
      error?: { code?: unknown };
    };
    const code = parsed?.code ?? parsed?.error?.code;
    return code === 'invalid_local_directory';
  } catch {
    return bodyText.includes('invalid_local_directory');
  }
}

export async function bindManagedLocalChannelWorkspaces(
  input: BindManagedLocalChannelWorkspacesInput,
): Promise<Map<string, ManagedLocalWorkspaceBinding>> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const realpathImpl = input.realpathImpl ?? realpath;
  const byChannel = new Map<string, ManagedLocalWorkspaceBinding>();
  const byCanonicalPath = new Map<string, ManagedLocalWorkspaceBinding>();

  for (const channel of input.channels) {
    if (
      !channel.explicitCwd &&
      !input.explicitServeWorkspace &&
      input.managedOnly
    ) {
      byChannel.set(channel.name, input.defaultWorkspace);
      continue;
    }
    const mustBindLocalPath =
      channel.explicitCwd || input.explicitServeWorkspace;
    let canonicalCwd: string;
    try {
      canonicalCwd = await realpathImpl(channel.cwd);
    } catch (error) {
      if (!mustBindLocalPath) {
        writeStderrLine(
          `qwen serve --managed: channel "${channel.name}" cwd "${channel.cwd}" is inaccessible; binding to the default Managed workspace.`,
        );
        byChannel.set(channel.name, input.defaultWorkspace);
        continue;
      }
      throw new Error(
        `Channel "${channel.name}" workspace "${channel.cwd}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const cached = byCanonicalPath.get(canonicalCwd);
    if (cached) {
      byChannel.set(channel.name, cached);
      continue;
    }
    const body = Buffer.from(
      JSON.stringify({
        displayName: sanitizeWorkspaceDisplayName(canonicalCwd),
        idempotencyKey: `managed-local-channel-ws-${createHash('sha256')
          .update(canonicalCwd)
          .digest('hex')
          .slice(0, 32)}`,
        localPath: canonicalCwd,
      }),
    );
    const response = await fetchImpl(
      `${input.javaUrl}${WORKSPACE_CREATE_ROUTE}`,
      {
        method: 'POST',
        headers: {
          ...signedManagedHeaders({
            method: 'POST',
            path: WORKSPACE_CREATE_ROUTE,
            body,
            signingKey: input.signingKey,
            tenantId: input.tenantId,
            actorId: input.actorId,
          }),
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(30_000),
      },
    );
    const text = (await response.text()).slice(0, 2000);
    if (!response.ok) {
      if (
        !mustBindLocalPath &&
        isInvalidLocalDirectoryError(response.status, text)
      ) {
        writeStderrLine(
          `qwen serve --managed: channel "${channel.name}" launch directory "${canonicalCwd}" is outside Managed local-import roots; binding to the default Managed workspace.`,
        );
        byChannel.set(channel.name, input.defaultWorkspace);
        continue;
      }
      throw new Error(
        `Channel "${channel.name}" workspace admission for "${canonicalCwd}" failed (${response.status}): ${text}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `Channel "${channel.name}" workspace admission returned invalid JSON.`,
      );
    }
    const binding = parseManagedLocalWorkspaceSummary(parsed);
    byCanonicalPath.set(canonicalCwd, binding);
    byChannel.set(channel.name, binding);
  }
  return byChannel;
}

async function readLogDelta(
  logPath: string,
  offset: number,
  maxBytes: number,
): Promise<string> {
  try {
    const info = await stat(logPath);
    if (info.size <= offset) return '';
    const unread = info.size - offset;
    const readLength = Math.min(unread, maxBytes);
    const startPosition = unread > maxBytes ? info.size - readLength : offset;
    const handle = await open(logPath, 'r');
    try {
      const buffer = Buffer.alloc(readLength);
      const { bytesRead } = await handle.read(
        buffer,
        0,
        readLength,
        startPosition,
      );
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}

interface ReadinessLogCursor {
  offset: number;
  carry: string;
  carryTruncated: boolean;
  decoder: StringDecoder;
}

async function scanLogForChannelReadyLine(
  logPath: string,
  channelName: string,
  cursor: ReadinessLogCursor,
): Promise<boolean> {
  let info;
  try {
    info = await stat(logPath);
  } catch {
    return false;
  }
  if (info.size < cursor.offset) {
    cursor.offset = 0;
    cursor.carry = '';
    cursor.carryTruncated = false;
    cursor.decoder = new StringDecoder('utf8');
  }
  if (info.size <= cursor.offset) return false;
  let handle;
  try {
    handle = await open(logPath, 'r');
  } catch {
    return false;
  }
  try {
    let scanned = 0;
    const buffer = Buffer.allocUnsafe(
      Math.min(MAX_READINESS_LOG_SCAN_BYTES, info.size - cursor.offset),
    );
    while (
      cursor.offset < info.size &&
      scanned < MAX_READINESS_SCAN_PER_POLL_BYTES
    ) {
      const remaining = info.size - cursor.offset;
      const toRead = Math.min(buffer.length, remaining);
      const { bytesRead } = await handle.read(buffer, 0, toRead, cursor.offset);
      if (bytesRead <= 0) break;
      cursor.offset += bytesRead;
      scanned += bytesRead;
      const decoded = cursor.decoder.write(buffer.subarray(0, bytesRead));
      const segments = decoded.split(/\r?\n/u);
      if (segments.length === 1) {
        if (!cursor.carryTruncated) {
          const nextCarry = cursor.carry + segments[0]!;
          if (nextCarry.length > MAX_READINESS_CARRY_CHARS) {
            cursor.carry = '';
            cursor.carryTruncated = true;
          } else {
            cursor.carry = nextCarry;
            if (
              hasChannelReadyLine(cursor.carry.replace(/\r$/u, ''), channelName)
            ) {
              return true;
            }
          }
        }
        continue;
      }
      if (!cursor.carryTruncated) {
        const firstLine = (cursor.carry + segments[0]!).replace(/\r$/u, '');
        if (hasChannelReadyLine(firstLine, channelName)) return true;
      }
      cursor.carry = '';
      cursor.carryTruncated = false;
      for (let i = 1; i < segments.length - 1; i += 1) {
        if (hasChannelReadyLine(segments[i]!, channelName)) return true;
      }
      const trailing = segments[segments.length - 1]!;
      if (trailing.length > MAX_READINESS_CARRY_CHARS) {
        cursor.carry = '';
        cursor.carryTruncated = true;
      } else {
        cursor.carry = trailing;
        if (
          hasChannelReadyLine(cursor.carry.replace(/\r$/u, ''), channelName)
        ) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

async function captureLogSize(logPath: string): Promise<number> {
  try {
    return (await stat(logPath)).size;
  } catch {
    return 0;
  }
}

async function waitForBackoff(
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  try {
    await delay(ms, undefined, { signal });
    return !signal.aborted;
  } catch {
    return false;
  }
}

export async function startManagedLocalChannelChildren(
  input: StartManagedLocalChannelsInput,
): Promise<ManagedLocalChannelSupervisorHandle> {
  const childEnv = buildManagedChannelChildEnv(input.baseEnv, input.database);
  const readyTimeoutMs = input.readyTimeoutMs ?? CHANNEL_READY_TIMEOUT_MS;
  const restartBackoffMs = input.restartBackoffMs ?? CHANNEL_RESTART_BACKOFF_MS;
  const stopAbort = new AbortController();
  const combinedSignal = AbortSignal.any([
    input.shutdownSignal,
    stopAbort.signal,
  ]);
  const activeEntries = new Map<
    string,
    { process: ChildProcess; logPath: string }
  >();
  let stopping = false;
  let stopPromise: Promise<void> | undefined;

  const stopAll = (): Promise<void> => {
    stopPromise ??= (async () => {
      stopping = true;
      stopAbort.abort();
      const entries = [...activeEntries.values()];
      activeEntries.clear();
      await Promise.all(
        entries.map((entry) =>
          input.stopChild(entry.process, true).catch(() => undefined),
        ),
      );
    })();
    return stopPromise;
  };

  const spawnAndSupervise = async (
    channel: ResolvedManagedLocalChannel,
    binding: ManagedLocalWorkspaceBinding,
  ): Promise<void> => {
    const logName = channelChildLogName(channel.name);
    const expectedLogPath = path.join(input.logsDirectory, `${logName}.log`);
    const args = buildManagedChannelChildArgs(channel, binding, {
      cliEntry: input.cliEntry,
      internalUrl: input.internalUrl,
      tenantId: input.tenantId,
      actorId: input.actorId,
      configCwd: input.configCwd,
    });
    const restartTimestamps: number[] = [];

    const launchAttempt = async (isRestart: boolean): Promise<void> => {
      if (stopping || combinedSignal.aborted) return;
      const logOffset = await captureLogSize(expectedLogPath);
      const { child, logPath } = input.spawnLoggedChild(
        logName,
        process.execPath,
        args,
        childEnv,
      );
      activeEntries.set(channel.name, { process: child, logPath });
      let ready = isRestart;
      let exitedReason: string | undefined;
      let handled = false;

      const onExit = (reason: string) => {
        if (handled) return;
        handled = true;
        exitedReason = reason;
        if (activeEntries.get(channel.name)?.process === child) {
          activeEntries.delete(channel.name);
        }
        if (stopping || combinedSignal.aborted) return;
        if (!ready) return;

        const now = Date.now();
        while (
          restartTimestamps.length > 0 &&
          now - restartTimestamps[0]! > CHANNEL_RESTART_WINDOW_MS
        ) {
          restartTimestamps.shift();
        }
        if (restartTimestamps.length >= CHANNEL_MAX_RESTARTS_IN_WINDOW) {
          writeStderrLine(
            `qwen serve --managed: managed channel "${channel.name}" ${reason}; restart limit reached (${CHANNEL_MAX_RESTARTS_IN_WINDOW} restarts in ${CHANNEL_RESTART_WINDOW_MS / 1000}s). See ${logPath}`,
          );
          return;
        }
        const attemptIndex = restartTimestamps.length;
        restartTimestamps.push(now);
        const backoffMs =
          restartBackoffMs[
            Math.min(attemptIndex, restartBackoffMs.length - 1)
          ]!;
        writeStderrLine(
          `qwen serve --managed: managed channel "${channel.name}" ${reason}; restarting in ${backoffMs}ms (attempt ${attemptIndex + 1}/${CHANNEL_MAX_RESTARTS_IN_WINDOW}).`,
        );
        void waitForBackoff(backoffMs, combinedSignal).then(
          async (shouldRestart) => {
            if (!shouldRestart || stopping || combinedSignal.aborted) return;
            try {
              await launchAttempt(true);
            } catch (error) {
              writeStderrLine(
                `qwen serve --managed: managed channel "${channel.name}" restart failed: ${error instanceof Error ? error.message : String(error)}. See ${logPath}`,
              );
            }
          },
        );
      };

      child.once('error', (error) => onExit(error.message));
      child.once('exit', (code, signal) =>
        onExit(`exited (${signal ?? code})`),
      );

      if (isRestart) return;

      const failIfExited = async (): Promise<void> => {
        if (exitedReason === undefined) return;
        const tail = (
          await readLogDelta(logPath, logOffset, MAX_FAILURE_TAIL_BYTES)
        ).trim();
        throw new Error(
          `Managed channel "${channel.name}" failed during startup (${exitedReason})${tail ? `: ${tail}` : `. See ${logPath}`}`,
        );
      };

      const readyCursor: ReadinessLogCursor = {
        offset: logOffset,
        carry: '',
        carryTruncated: false,
        decoder: new StringDecoder('utf8'),
      };
      const deadline = Date.now() + readyTimeoutMs;
      while (Date.now() < deadline) {
        const startupFailure = input.getStartupFailure?.();
        if (startupFailure) {
          throw startupFailure;
        }
        if (stopping || combinedSignal.aborted) {
          throw new Error('Managed channel startup interrupted.');
        }
        await failIfExited();
        const matchedReady = await scanLogForChannelReadyLine(
          logPath,
          channel.name,
          readyCursor,
        );
        const postScanFailure = input.getStartupFailure?.();
        if (postScanFailure) {
          throw postScanFailure;
        }
        if (stopping || combinedSignal.aborted) {
          throw new Error('Managed channel startup interrupted.');
        }
        await failIfExited();
        if (matchedReady) {
          ready = true;
          return;
        }
        await delay(50);
      }
      const tail = (
        await readLogDelta(logPath, logOffset, MAX_FAILURE_TAIL_BYTES)
      ).trim();
      throw new Error(
        `Managed channel "${channel.name}" did not become ready within ${readyTimeoutMs}ms${tail ? `: ${tail}` : `. See ${logPath}`}`,
      );
    };

    await launchAttempt(false);
  };

  try {
    for (const channel of input.channels) {
      const binding = input.bindings.get(channel.name);
      if (!binding) {
        throw new Error(
          `Managed channel "${channel.name}" has no workspace binding.`,
        );
      }
      await spawnAndSupervise(channel, binding);
    }
  } catch (error) {
    await stopAll();
    throw error;
  }

  return {
    names: input.channels.map((channel) => channel.name),
    stopAll,
  };
}
