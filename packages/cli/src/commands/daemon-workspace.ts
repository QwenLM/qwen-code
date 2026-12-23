/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Argv, CommandModule } from 'yargs';
import {
  currentPidNamespace,
  isProcessAlive,
  readDaemonDiscoveries,
  readDaemonToken,
  resolveDaemonDiscoveryDir,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '@qwen-code/serve/daemon-discovery.js';
import {
  listenerIdentityVerified,
  pidResolvableHere,
  processStartMatchesRecord,
  processStartTime,
} from '@qwen-code/serve/daemon-identity.js';
import { sanitizeTerminalText } from '../ui/utils/textUtils.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';

const LIST_TIMEOUT_MS = 10_000;
const MUTATION_TIMEOUT_MS = 30_000;

export interface DaemonWorkspaceItem {
  id: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  trusted: boolean;
  removable?: boolean;
  startup?: boolean;
  kind?: 'live';
}

export interface DaemonWorkspaceRemovalActivity {
  sessions?: number;
  activePrompts?: number;
  pendingSessionStarts?: number;
  acpConnections?: number;
  memoryTasks?: number;
  channelWorkers?: number;
  voiceSessions?: number;
  workspaceRuntime?: number;
}

export interface DaemonWorkspaceAddResponse {
  id: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  trusted: boolean;
  removable?: boolean;
  persisted?: boolean;
}

export interface DaemonWorkspaceRemoveResponse {
  removed: true;
  workspaceId: string;
  workspaceCwd: string;
  startup?: boolean;
  forced?: boolean;
  persistedRegistrationRemoved?: boolean;
  discoveryRecordWarning?: boolean;
  activity?: DaemonWorkspaceRemovalActivity;
}

interface DaemonErrorPayload {
  error?: string;
  code?: string;
  activity?: DaemonWorkspaceRemovalActivity;
}

interface TargetArgs {
  port?: number;
  token?: string;
  json?: boolean;
}

interface AddWorkspaceArgs extends TargetArgs {
  path: string;
  name?: string;
  persist?: boolean;
}

interface RemoveWorkspaceArgs extends TargetArgs {
  workspace: string;
  force?: boolean;
}

export interface DaemonWorkspaceRuntimeDeps {
  discoveryDir?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  cwd?: string;
  fetchImpl?: typeof fetch;
  isAlive?: (pid: number) => boolean;
  pidNamespace?: () => string | undefined;
  processStartedAt?: (pid: number) => number | undefined;
  readToken?: (port: number, pid: number, dir?: string) => string | undefined;
  identityVerified?: (record: DaemonDiscoveryRecord) => boolean;
}

export class DaemonWorkspaceCommandError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly activity?: DaemonWorkspaceRemovalActivity;

  constructor(
    message: string,
    options: {
      code?: string;
      status?: number;
      activity?: DaemonWorkspaceRemovalActivity;
    } = {},
  ) {
    super(message);
    this.name = 'DaemonWorkspaceCommandError';
    this.code = options.code;
    this.status = options.status;
    this.activity = options.activity;
  }
}

/**
 * Daemon-supplied text reaches an operator terminal, so it gets the same
 * ANSI/VT/C0/bidi scrub `attach` applies: a wrong or hostile listener can put
 * escape sequences in an error body, a display name, or a path.
 */
function sanitizeDaemonText(value: unknown): string {
  // A malformed 2xx body can hand us undefined / an object here; report the
  // entry rather than throwing a TypeError from deep inside the scrubber.
  return sanitizeTerminalText(String(value ?? '')).replace(/[\t\n]/g, '');
}

export function selectWorkspaceDaemon(
  entries: readonly DaemonDiscoveryEntry[],
  options: {
    port?: number;
    isAlive?: (pid: number) => boolean;
    pidNamespace?: string;
    processStartedAt?: (pid: number) => number | undefined;
  } = {},
): DaemonDiscoveryEntry {
  const { port } = options;
  if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    throw new DaemonWorkspaceCommandError(
      '--port must be an integer from 1 to 65535.',
    );
  }
  const aliveCheck = options.isAlive ?? isProcessAlive;
  const localNs = options.pidNamespace;
  const startedAt = options.processStartedAt ?? processStartTime;
  // Filter before honoring --port, like `selectAttachRecord`: an explicit
  // --token is sent unconditionally, so a stale record whose port has been
  // rebound must never reach the request leg at all.
  const live = entries.filter(({ record }) => {
    // A pid from a namespace we cannot address proves neither life nor death,
    // so keep the record instead of reading its number as a local pid.
    if (!pidResolvableHere(record, localNs)) return true;
    return (
      aliveCheck(record.pid) &&
      processStartMatchesRecord(record.startedAt, startedAt(record.pid))
    );
  });
  if (port !== undefined) {
    const matched = live.filter(({ record }) => record.port === port);
    if (matched.length === 0) {
      throw new DaemonWorkspaceCommandError(
        `No running daemon is registered on port ${port} in this runtime directory.`,
      );
    }
    if (matched.length > 1) {
      throw new DaemonWorkspaceCommandError(
        `More than one daemon discovery record matches port ${port}.`,
      );
    }
    return matched[0]!;
  }
  if (entries.length === 0) {
    throw new DaemonWorkspaceCommandError(
      'No daemon is registered in this runtime directory. Start one with `qwen daemon start` or `qwen serve`.',
    );
  }
  if (live.length === 0) {
    throw new DaemonWorkspaceCommandError(
      'No running daemon is registered in this runtime directory. Start one with `qwen daemon start` or `qwen serve`.',
    );
  }
  if (live.length > 1) {
    const ports = live.map(({ record }) => record.port).join(', ');
    throw new DaemonWorkspaceCommandError(
      `More than one running daemon is registered (ports: ${ports}). Pass --port to select one.`,
    );
  }
  return live[0]!;
}

export function resolveDaemonWorkspaceToken(
  record: DaemonDiscoveryRecord,
  options: {
    token?: string;
    env?: Readonly<NodeJS.ProcessEnv>;
    discoveryDir?: string;
    readToken?: (port: number, pid: number, dir?: string) => string | undefined;
    identityVerified?: (record: DaemonDiscoveryRecord) => boolean;
  } = {},
): string | undefined {
  // An explicit --token is the operator's own decision and stays unconditional,
  // matching `resolveAttachToken`. Ambient credentials are not: a stale record
  // can name a port an unrelated process has since bound, so they are only sent
  // to a bearer daemon whose listener identity we can actually verify.
  if (record.auth !== 'bearer') return undefined;
  const explicit = options.token?.trim();
  if (explicit) return explicit;
  const verified = options.identityVerified ?? listenerIdentityVerified;
  if (!verified(record)) return undefined;
  const envToken = (options.env ?? process.env)['QWEN_SERVER_TOKEN']?.trim();
  if (envToken) return envToken;
  const reader = options.readToken ?? readDaemonToken;
  try {
    const stored = reader(
      record.port,
      record.pid,
      options.discoveryDir,
    )?.trim();
    return stored || undefined;
  } catch (error) {
    // `readDaemonToken` already returns undefined for a missing sidecar, so
    // anything thrown here is a real I/O failure. Collapsing it into "no token"
    // would send an unauthenticated request and print advice the operator
    // already followed.
    throw new DaemonWorkspaceCommandError(
      `could not read the daemon token: ${sanitizeDaemonText(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
  }
}

export function resolveWorkspacePathInput(
  rawPath: string,
  cwd: string = process.cwd(),
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new DaemonWorkspaceCommandError('Workspace path cannot be empty.');
  }
  if (trimmed.startsWith('ssh://')) {
    return trimmed;
  }
  return path.resolve(cwd, trimmed);
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function resolveWorkspaceRemoveSelector(
  rawSelector: string,
  cwd: string = process.cwd(),
): string {
  const trimmed = rawSelector.trim();
  if (!trimmed) {
    throw new DaemonWorkspaceCommandError(
      'Workspace id or path cannot be empty.',
    );
  }
  if (trimmed.startsWith('ssh://')) {
    // DELETE /workspaces/:workspace accepts only an id or a portable absolute
    // path; an ssh:// URL is never a valid selector (the daemon registers a
    // local mirror cwd for it). Name the selectors that do work instead of
    // forwarding a request the route must reject.
    throw new DaemonWorkspaceCommandError(
      'An ssh:// URL cannot select a workspace for removal. Run `qwen daemon workspace list` and pass the workspace id or its mirror directory.',
    );
  }
  const looksLikePath =
    path.isAbsolute(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\') ||
    trimmed.includes('/') ||
    trimmed.includes('\\');
  if (!looksLikePath) {
    // A bare name that names an existing local directory is a path, not an id:
    // `qwen daemon workspace remove my-repo` must work from its parent just like
    // `./my-repo`. Workspace ids are hashes, so they never name a directory.
    const candidate = path.resolve(cwd, trimmed);
    if (!isDirectory(candidate)) {
      return trimmed;
    }
  }
  const resolved = path.resolve(cwd, trimmed);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

const BUSY_COUNTER_KEYS = [
  'sessions',
  'activePrompts',
  'pendingSessionStarts',
  'acpConnections',
  'memoryTasks',
  'channelWorkers',
  'voiceSessions',
  'workspaceRuntime',
] as const;

function formatBusyActivity(activity: DaemonWorkspaceRemovalActivity): string {
  const parts: string[] = [];
  for (const key of BUSY_COUNTER_KEYS) {
    const count = activity[key];
    // `activity` is an unchecked cast over response.json(), so a hostile
    // listener can put any JSON value here. Only a finite positive count may be
    // rendered: that keeps terminal escapes and `[object Object]` out of stderr
    // and matches the daemon's own `count > 0` busy predicate.
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      parts.push(`${key}=${count}`);
    }
  }
  return parts.join(', ');
}

async function requestDaemonJson<T>(
  record: DaemonDiscoveryRecord,
  pathname: string,
  options: {
    method: 'GET' | 'POST' | 'DELETE';
    token?: string;
    body?: Record<string, unknown>;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
  },
): Promise<T> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {};
  if (options.token) {
    headers['Authorization'] = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  let response: Response;
  try {
    response = await fetchFn(new URL(pathname, record.url), {
      method: options.method,
      headers,
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    throw new DaemonWorkspaceCommandError(
      `Failed to contact daemon at ${sanitizeDaemonText(record.url)}: ${sanitizeDaemonText(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = undefined;
  }

  if (response.status === 401 || response.status === 403) {
    throw new DaemonWorkspaceCommandError(
      'Authentication required; pass --token or set QWEN_SERVER_TOKEN (or start the daemon with --save-token).',
      { status: response.status, code: 'unauthorized' },
    );
  }

  if (!response.ok) {
    const errBody = (parsed ?? {}) as DaemonErrorPayload;
    const baseMessage =
      typeof errBody.error === 'string' && errBody.error.trim().length > 0
        ? sanitizeDaemonText(errBody.error)
        : `Daemon returned HTTP ${response.status}`;
    if (errBody.code === 'workspace_busy' && errBody.activity) {
      const detail = formatBusyActivity(errBody.activity);
      const suffix = detail ? ` (${detail})` : '';
      throw new DaemonWorkspaceCommandError(
        `${baseMessage}${suffix}. Re-run with --force to terminate active resources and remove the workspace.`,
        {
          status: response.status,
          code: errBody.code,
          activity: errBody.activity,
        },
      );
    }
    throw new DaemonWorkspaceCommandError(baseMessage, {
      status: response.status,
      code: errBody.code,
      activity: errBody.activity,
    });
  }

  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length === 0
  ) {
    throw new DaemonWorkspaceCommandError(
      `Daemon at ${sanitizeDaemonText(record.url)} returned a non-JSON response (HTTP ${response.status}); is it still a qwen daemon?`,
      { status: response.status },
    );
  }

  return parsed as T;
}

export function formatWorkspaceListLines(
  workspaces: readonly DaemonWorkspaceItem[],
): string[] {
  const userWorkspaces = workspaces.filter((ws) => ws?.kind !== 'live');
  if (userWorkspaces.length === 0) {
    return ['No workspaces registered.'];
  }
  return userWorkspaces.map((ws) => {
    const flags: string[] = [];
    if (ws?.primary) flags.push('primary');
    if (ws?.startup) flags.push('startup');
    if (!ws?.trusted) flags.push('untrusted');
    if (ws?.removable === true) flags.push('removable');
    else if (ws?.removable === false && !ws?.primary) flags.push('pinned');
    const namePart = ws?.displayName
      ? ` "${sanitizeDaemonText(ws.displayName)}"`
      : '';
    const flagPart = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
    return `${sanitizeDaemonText(ws?.id)}  ${sanitizeDaemonText(ws?.cwd)}${namePart}${flagPart}`;
  });
}

function resolveTarget(
  args: TargetArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): { record: DaemonDiscoveryRecord; token: string | undefined } {
  const discoveryDir = deps.discoveryDir ?? resolveDaemonDiscoveryDir(deps.env);
  const { entries } = readDaemonDiscoveries(discoveryDir);
  const entry = selectWorkspaceDaemon(entries, {
    port: args.port,
    isAlive: deps.isAlive,
    pidNamespace: (deps.pidNamespace ?? currentPidNamespace)(),
    processStartedAt: deps.processStartedAt,
  });
  const tokenOptions = {
    token: args.token,
    env: deps.env,
    discoveryDir,
    readToken: deps.readToken,
    identityVerified: deps.identityVerified,
  };
  const token = resolveDaemonWorkspaceToken(entry.record, tokenOptions);
  if (!token && entry.record.auth === 'bearer') {
    // The gate above deliberately withholds an ambient credential it cannot
    // safely send. Without this, the daemon's 401 blames configuration the
    // operator already supplied (`QWEN_SERVER_TOKEN`), hiding the real cause.
    const verified = deps.identityVerified ?? listenerIdentityVerified;
    if (
      !verified(entry.record) &&
      hasAmbientToken(entry.record, tokenOptions)
    ) {
      throw new DaemonWorkspaceCommandError(
        'listener identity unverified; not sending an ambient bearer token. Pass --token to use an explicit token.',
      );
    }
  }
  return { record: entry.record, token };
}

function hasAmbientToken(
  record: DaemonDiscoveryRecord,
  options: {
    env?: Readonly<NodeJS.ProcessEnv>;
    discoveryDir?: string;
    readToken?: (port: number, pid: number, dir?: string) => string | undefined;
  },
): boolean {
  if ((options.env ?? process.env)['QWEN_SERVER_TOKEN']?.trim()) return true;
  try {
    const reader = options.readToken ?? readDaemonToken;
    return Boolean(
      reader(record.port, record.pid, options.discoveryDir)?.trim(),
    );
  } catch {
    return false;
  }
}

export async function handleDaemonWorkspaceList(
  args: TargetArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<void> {
  const { record, token } = resolveTarget(args, deps);
  const caps = await requestDaemonJson<{
    workspaces?: DaemonWorkspaceItem[];
  }>(record, '/capabilities', {
    method: 'GET',
    token,
    timeoutMs: LIST_TIMEOUT_MS,
    fetchImpl: deps.fetchImpl,
  });
  // The bootstrap envelope answers 200 before the runtime app exists and has
  // no `workspaces` at all; reading that as an empty registry would report a
  // starting daemon as drained.
  if (!Array.isArray(caps.workspaces)) {
    throw new DaemonWorkspaceCommandError(
      `Daemon at ${sanitizeDaemonText(record.url)} returned no workspace list (HTTP 200); is it still a qwen daemon, and is its runtime still starting?`,
    );
  }
  const userWorkspaces = caps.workspaces.filter((ws) => ws?.kind !== 'live');
  if (args.json) {
    writeStdoutLine(
      JSON.stringify(
        {
          port: record.port,
          url: record.url,
          primaryWorkspace: record.primaryWorkspace,
          workspaces: userWorkspaces,
        },
        null,
        2,
      ),
    );
    return;
  }
  for (const line of formatWorkspaceListLines(userWorkspaces)) {
    writeStdoutLine(line);
  }
}

export async function handleDaemonWorkspaceAdd(
  args: AddWorkspaceArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<void> {
  const { record, token } = resolveTarget(args, deps);
  const cwd = resolveWorkspacePathInput(args.path, deps.cwd);
  const displayName = args.name?.trim();
  const persist = args.persist !== false;
  const result = await requestDaemonJson<DaemonWorkspaceAddResponse>(
    record,
    '/workspaces',
    {
      method: 'POST',
      token,
      body: {
        cwd,
        persist,
        ...(displayName ? { displayName } : {}),
      },
      timeoutMs: MUTATION_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
    },
  );
  if (
    typeof result.id !== 'string' ||
    result.id.trim().length === 0 ||
    typeof result.cwd !== 'string' ||
    result.cwd.trim().length === 0
  ) {
    throw new DaemonWorkspaceCommandError(
      `Daemon at ${sanitizeDaemonText(record.url)} returned an unexpected workspace payload; is it still a qwen daemon?`,
    );
  }
  if (args.json) {
    writeStdoutLine(JSON.stringify(result, null, 2));
    return;
  }
  const notes: string[] = [];
  if (!result.trusted) notes.push('untrusted');
  // Key off the request, not the response: the daemon omits `persisted` when it
  // did not persist, so `persisted === false` never arrives on the wire.
  if (!persist) notes.push('ephemeral');
  const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
  writeStdoutLine(
    `Added workspace ${sanitizeDaemonText(result.id)} (${sanitizeDaemonText(result.cwd)})${suffix} on port ${record.port}.`,
  );
}

export async function handleDaemonWorkspaceRemove(
  args: RemoveWorkspaceArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<void> {
  const { record, token } = resolveTarget(args, deps);
  const selector = resolveWorkspaceRemoveSelector(args.workspace, deps.cwd);
  const force = args.force === true;
  const result = await requestDaemonJson<DaemonWorkspaceRemoveResponse>(
    record,
    `/workspaces/${encodeURIComponent(selector)}`,
    {
      method: 'DELETE',
      token,
      body: { force },
      timeoutMs: MUTATION_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
    },
  );
  if (
    result.removed !== true ||
    typeof result.workspaceId !== 'string' ||
    result.workspaceId.trim().length === 0 ||
    typeof result.workspaceCwd !== 'string' ||
    result.workspaceCwd.trim().length === 0
  ) {
    throw new DaemonWorkspaceCommandError(
      `Daemon at ${sanitizeDaemonText(record.url)} did not confirm the removal; is it still a qwen daemon?`,
    );
  }
  if (result.discoveryRecordWarning) {
    writeStderrLine(
      'Warning: the daemon could not update its discovery record. `qwen daemon restart` may still replay this workspace until the record is writable.',
    );
  }
  if (result.startup) {
    // stderr, so it reaches scripted `--json` callers too: an external launch
    // script that still passes --workspace will re-register this workspace.
    const replayClaim = result.discoveryRecordWarning
      ? 'The stale discovery record may still replay it.'
      : 'It has been omitted from `qwen daemon restart`.';
    writeStderrLine(
      `Note: this workspace was passed via --workspace at daemon startup. ${replayClaim} If an external launch script passes --workspace, update it before restarting.`,
    );
  }
  if (args.json) {
    writeStdoutLine(JSON.stringify(result, null, 2));
    return;
  }
  const suffix = result.forced ? ' (forced)' : '';
  writeStdoutLine(
    `Removed workspace ${sanitizeDaemonText(result.workspaceId)} (${sanitizeDaemonText(result.workspaceCwd)})${suffix} from port ${record.port}.`,
  );
}

async function report(action: () => Promise<void>): Promise<void> {
  ignoreBrokenPipe();
  try {
    await action();
  } catch (error) {
    writeStderrLine(
      `qwen daemon workspace: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    process.exitCode = 1;
  }
}

const listCommand: CommandModule<unknown, TargetArgs> = {
  command: 'list',
  aliases: ['ls'],
  describe: 'List workspaces registered on a local qwen serve daemon',
  builder: (yargs: Argv) => yargs as Argv<TargetArgs>,
  handler: (argv) => report(() => handleDaemonWorkspaceList(argv)),
};

const addCommand: CommandModule<unknown, AddWorkspaceArgs> = {
  command: 'add <path>',
  describe: 'Register a workspace on a running local qwen serve daemon',
  builder: (yargs: Argv) =>
    yargs
      .positional('path', {
        type: 'string',
        demandOption: true,
        describe: 'Directory path (or ssh:// target) to register',
      })
      .option('name', {
        type: 'string',
        describe: 'Optional display name for the workspace',
      })
      .option('persist', {
        type: 'boolean',
        default: true,
        describe:
          'Persist across daemon restarts (pass --no-persist for this run only)',
      }) as Argv<AddWorkspaceArgs>,
  handler: (argv) => report(() => handleDaemonWorkspaceAdd(argv)),
};

const removeCommand: CommandModule<unknown, RemoveWorkspaceArgs> = {
  command: 'remove <workspace>',
  aliases: ['rm'],
  describe: 'Remove a non-primary workspace from a running local daemon',
  builder: (yargs: Argv) =>
    yargs
      .positional('workspace', {
        type: 'string',
        demandOption: true,
        describe: 'Workspace id or directory path to remove',
      })
      .option('force', {
        type: 'boolean',
        default: false,
        describe:
          'Terminate active runtime resources in the workspace before removing it',
      }) as Argv<RemoveWorkspaceArgs>,
  handler: (argv) => report(() => handleDaemonWorkspaceRemove(argv)),
};

export const daemonWorkspaceCommand: CommandModule = {
  command: 'workspace',
  describe: 'List, add, or remove workspaces on a running local daemon',
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe:
          'Daemon port; required when more than one running daemon is registered',
      })
      .option('token', {
        type: 'string',
        describe:
          'Bearer token for the daemon; prefers QWEN_SERVER_TOKEN or a saved daemon token when omitted',
      })
      .option('json', {
        type: 'boolean',
        default: false,
        describe: 'Output JSON',
      })
      .command(listCommand)
      .command(addCommand)
      .command(removeCommand)
      .demandCommand(1, 'Specify a workspace command: list, add, or remove.')
      .version(false),
  handler: () => {},
};
