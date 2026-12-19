/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import type { Argv, CommandModule } from 'yargs';
import {
  currentPidNamespace,
  readDaemonDiscoveries,
  resolveDaemonDiscoveryDir,
} from '../serve/daemon-discovery.js';
import { sanitizeTerminalText } from '../ui/utils/textUtils.js';
import {
  ignoreBrokenPipe,
  writeStderrLine,
  writeStdoutLine,
} from '../utils/stdioHelpers.js';
import {
  DaemonWorkspaceCommandError,
  resolveDaemonWorkspaceToken,
  selectWorkspaceDaemon,
  type DaemonWorkspaceRuntimeDeps,
} from './daemon-workspace.js';

const REQUEST_TIMEOUT_MS = 30_000;
const SSH_DETECT_TIMEOUT_MS = 15_000;

export interface DaemonRuntimeNodeSummary {
  nodeId: string;
  displayName: string;
  source?: 'static' | 'dynamic';
  status?: 'ONLINE' | 'DRAINING' | 'OFFLINE' | 'DISABLED';
  transportKind?: 'SSH';
  maxSessions?: number;
  maxConcurrentTurns?: number;
  lastProbeAt?: number;
  telemetry?: Record<string, unknown>;
}

export interface DaemonRuntimeNodeListResponse {
  supported: boolean;
  data: DaemonRuntimeNodeSummary[];
}

export interface DaemonRuntimeNodeRemovedResponse {
  nodeId: string;
  removed: boolean;
}

interface TargetArgs {
  port?: number;
  token?: string;
  json?: boolean;
}

interface AddNodeArgs extends TargetArgs {
  nodeId: string;
  ssh: string;
  root: string | string[];
  'state-dir'?: string;
  'node-bin'?: string;
  'qwen-entry'?: string;
  name?: string;
  'max-sessions'?: number;
  'max-turns'?: number;
  'publication-port'?: number;
  'qwen-version'?: string;
}

interface NodeIdArgs extends TargetArgs {
  nodeId: string;
}

interface DaemonErrorBody {
  error?: string | { code?: string; message?: string };
  code?: string;
  message?: string;
}

export interface DaemonNodeRuntimeDeps extends DaemonWorkspaceRuntimeDeps {
  detectRemotePaths?: (sshHost: string) => {
    nodeExecutable: string;
    qwenEntry: string;
    homeDir: string;
  };
}

function sanitizeText(value: unknown): string {
  return sanitizeTerminalText(String(value ?? '')).replace(/[\t\n]/g, '');
}

function detectRemotePathsOverSsh(sshHost: string): {
  nodeExecutable: string;
  qwenEntry: string;
  homeDir: string;
} {
  const script = [
    'printf "HOME=%s\\n" "$HOME"',
    'printf "NODE=%s\\n" "$(command -v node || true)"',
    'printf "QWEN=%s\\n" "$(command -v qwen || true)"',
  ].join('; ');
  let stdout: string;
  try {
    stdout = execFileSync(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', sshHost, script],
      {
        encoding: 'utf8',
        timeout: SSH_DETECT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (error) {
    throw new DaemonWorkspaceCommandError(
      `Failed to probe remote host "${sshHost}" over SSH: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { code: 'ssh_probe_failed' },
    );
  }
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      map.set(line.slice(0, idx), line.slice(idx + 1).trim());
    }
  }
  const homeDir = map.get('HOME') || '';
  const nodeExecutable = map.get('NODE') || '';
  const qwenEntry = map.get('QWEN') || '';
  if (!nodeExecutable) {
    throw new DaemonWorkspaceCommandError(
      `Could not locate \`node\` on "${sshHost}". Pass --node-bin explicitly.`,
    );
  }
  if (!qwenEntry) {
    throw new DaemonWorkspaceCommandError(
      `Could not locate \`qwen\` on "${sshHost}". Pass --qwen-entry explicitly.`,
    );
  }
  if (!homeDir.startsWith('/')) {
    throw new DaemonWorkspaceCommandError(
      `Could not determine $HOME on "${sshHost}". Pass --state-dir explicitly.`,
    );
  }
  return { nodeExecutable, qwenEntry, homeDir };
}

async function callDaemonNodeApi<T>(
  endpoint: string,
  body: Record<string, unknown> | undefined,
  args: TargetArgs,
  deps: DaemonNodeRuntimeDeps = {},
): Promise<T> {
  const dir = deps.discoveryDir ?? resolveDaemonDiscoveryDir(deps.env);
  const { entries } = readDaemonDiscoveries(dir);
  const selected = selectWorkspaceDaemon(entries, {
    port: args.port,
    isAlive: deps.isAlive,
    pidNamespace: (deps.pidNamespace ?? currentPidNamespace)(),
    processStartedAt: deps.processStartedAt,
  });
  const token = resolveDaemonWorkspaceToken(selected.record, {
    token: args.token,
    env: deps.env,
    discoveryDir: dir,
    readToken: deps.readToken,
    identityVerified: deps.identityVerified,
  });
  if (selected.record.auth === 'bearer' && !token) {
    throw new DaemonWorkspaceCommandError(
      'Daemon requires a bearer token. Pass --token or set QWEN_SERVER_TOKEN.',
    );
  }
  const url = new URL(
    `/api/agent/web-shell/v1${endpoint}`,
    selected.record.url,
  ).toString();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new DaemonWorkspaceCommandError(
      `Request to ${url} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const errBody =
      parsed && typeof parsed === 'object'
        ? (parsed as DaemonErrorBody)
        : undefined;
    const nested =
      errBody?.error && typeof errBody.error === 'object'
        ? errBody.error
        : undefined;
    const code = nested?.code ?? errBody?.code;
    const message =
      nested?.message ??
      (typeof errBody?.error === 'string' ? errBody.error : undefined) ??
      errBody?.message ??
      `Daemon returned HTTP ${response.status}.`;
    throw new DaemonWorkspaceCommandError(sanitizeText(message), {
      code: code ? sanitizeText(code) : undefined,
      status: response.status,
    });
  }
  return parsed as T;
}

export async function runDaemonNodeList(
  args: TargetArgs,
  deps: DaemonNodeRuntimeDeps = {},
): Promise<DaemonRuntimeNodeListResponse> {
  return callDaemonNodeApi<DaemonRuntimeNodeListResponse>(
    '/runtime-nodes/query',
    {},
    args,
    deps,
  );
}

export async function runDaemonNodeAdd(
  args: AddNodeArgs,
  deps: DaemonNodeRuntimeDeps = {},
): Promise<DaemonRuntimeNodeSummary> {
  const roots = (Array.isArray(args.root) ? args.root : [args.root])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (roots.length === 0) {
    throw new DaemonWorkspaceCommandError(
      'At least one --root absolute path is required.',
    );
  }
  let nodeExecutable = args['node-bin']?.trim();
  let qwenEntry = args['qwen-entry']?.trim();
  let stateDirectory = args['state-dir']?.trim();
  if (!nodeExecutable || !qwenEntry || !stateDirectory) {
    const detected = (deps.detectRemotePaths ?? detectRemotePathsOverSsh)(
      args.ssh,
    );
    nodeExecutable ||= detected.nodeExecutable;
    qwenEntry ||= detected.qwenEntry;
    stateDirectory ||= `${detected.homeDir.replace(/\/+$/, '')}/.qwen/managed-ssh-state/${args.nodeId}`;
  }
  return callDaemonNodeApi<DaemonRuntimeNodeSummary>(
    '/runtime-nodes/register',
    {
      nodeId: args.nodeId,
      ...(args.name ? { displayName: args.name } : {}),
      sshHost: args.ssh,
      nodeExecutable,
      qwenEntry,
      stateDirectory,
      allowedRoots: roots,
      ...(args['max-sessions'] !== undefined
        ? { maxSessions: args['max-sessions'] }
        : {}),
      ...(args['max-turns'] !== undefined
        ? { maxConcurrentTurns: args['max-turns'] }
        : {}),
      ...(args['publication-port'] !== undefined
        ? { publicationPort: args['publication-port'] }
        : {}),
      ...(args['qwen-version'] ? { qwenVersion: args['qwen-version'] } : {}),
    },
    args,
    deps,
  );
}

export async function runDaemonNodeSetStatus(
  args: NodeIdArgs,
  status: 'ONLINE' | 'DRAINING' | 'DISABLED',
  deps: DaemonNodeRuntimeDeps = {},
): Promise<DaemonRuntimeNodeSummary> {
  return callDaemonNodeApi<DaemonRuntimeNodeSummary>(
    '/runtime-nodes/update',
    { nodeId: args.nodeId, status },
    args,
    deps,
  );
}

export async function runDaemonNodeProbe(
  args: NodeIdArgs,
  deps: DaemonNodeRuntimeDeps = {},
): Promise<DaemonRuntimeNodeSummary> {
  return callDaemonNodeApi<DaemonRuntimeNodeSummary>(
    '/runtime-nodes/probe',
    { nodeId: args.nodeId },
    args,
    deps,
  );
}

export async function runDaemonNodeRemove(
  args: NodeIdArgs,
  deps: DaemonNodeRuntimeDeps = {},
): Promise<DaemonRuntimeNodeRemovedResponse> {
  return callDaemonNodeApi<DaemonRuntimeNodeRemovedResponse>(
    '/runtime-nodes/remove',
    { nodeId: args.nodeId },
    args,
    deps,
  );
}

function formatNodeLine(node: DaemonRuntimeNodeSummary): string {
  const status = node.status ?? 'ONLINE';
  const source = node.source ?? 'static';
  const limits =
    node.maxSessions !== undefined
      ? `sessions=${node.maxSessions}, turns=${node.maxConcurrentTurns ?? '-'}`
      : 'limits=static';
  const platform =
    typeof node.telemetry?.['platform'] === 'string'
      ? String(node.telemetry['platform'])
      : '-';
  const cpus =
    typeof node.telemetry?.['cpuCount'] === 'number'
      ? `${node.telemetry['cpuCount']}c`
      : '-';
  return `${sanitizeText(node.nodeId)}\t${sanitizeText(status)}\t${sanitizeText(source)}\t${sanitizeText(platform)}/${sanitizeText(cpus)}\t${limits}\t${sanitizeText(node.displayName)}`;
}

async function handleWithErrors(
  jsonMode: boolean,
  action: () => Promise<void>,
): Promise<void> {
  ignoreBrokenPipe();
  try {
    await action();
  } catch (error) {
    const err =
      error instanceof DaemonWorkspaceCommandError
        ? error
        : new DaemonWorkspaceCommandError(
            error instanceof Error ? error.message : String(error),
          );
    if (jsonMode) {
      writeStdoutLine(
        JSON.stringify({
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
          ...(err.status !== undefined ? { status: err.status } : {}),
        }),
      );
    } else {
      const prefix = err.code ? `[${err.code}] ` : '';
      writeStderrLine(`${prefix}${err.message}`);
    }
    process.exitCode = 1;
  }
}

function addTargetOptions<T>(yargs: Argv<T>) {
  return yargs
    .option('port', {
      type: 'number',
      describe: 'Daemon port; required when more than one is registered',
    })
    .option('token', {
      type: 'string',
      describe: 'Bearer token for the daemon; prefers QWEN_SERVER_TOKEN',
    })
    .option('json', {
      type: 'boolean',
      default: false,
      describe: 'Output JSON',
    });
}

export const daemonNodeCommand: CommandModule = {
  command: 'node <action>',
  describe: 'Manage dynamic remote SSH compute nodes on a managed-local daemon',
  builder: (yargs: Argv) =>
    yargs
      .command<TargetArgs>({
        command: 'list',
        describe: 'List authorized remote compute nodes',
        builder: (y) => addTargetOptions(y),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const page = await runDaemonNodeList(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(page, null, 2));
              return;
            }
            if (!page.supported) {
              writeStdoutLine(
                'Remote compute nodes are disabled on this daemon (start with `qwen serve --managed --managed-remote-nodes`).',
              );
              return;
            }
            if (page.data.length === 0) {
              writeStdoutLine('No remote compute nodes registered.');
              return;
            }
            for (const node of page.data) {
              writeStdoutLine(formatNodeLine(node));
            }
          });
        },
      })
      .command<AddNodeArgs>({
        command: 'add <nodeId>',
        describe: 'Register a remote SSH compute node after live probing',
        builder: (y) =>
          addTargetOptions(y)
            .positional('nodeId', {
              type: 'string',
              demandOption: true,
              describe: 'Unique compute node identifier (e.g. build-01)',
            })
            .option('ssh', {
              type: 'string',
              demandOption: true,
              describe: 'SSH host or ~/.ssh/config alias',
            })
            .option('root', {
              type: 'string',
              array: true,
              demandOption: true,
              describe:
                'Allowed absolute workspace root path on the remote node',
            })
            .option('state-dir', {
              type: 'string',
              describe:
                'Private runtime state directory on the remote node (defaults to ~/.qwen/managed-ssh-state/<nodeId>)',
            })
            .option('node-bin', {
              type: 'string',
              describe:
                'Absolute path to Node.js >= 22 on the remote node (auto-detected via SSH if omitted)',
            })
            .option('qwen-entry', {
              type: 'string',
              describe:
                'Absolute path to qwen CLI entry on the remote node (auto-detected via SSH if omitted)',
            })
            .option('name', {
              type: 'string',
              describe: 'Human-readable display name for the node',
            })
            .option('max-sessions', {
              type: 'number',
              describe: 'Maximum concurrent active sessions (default 16)',
            })
            .option('max-turns', {
              type: 'number',
              describe: 'Maximum concurrent running turns (default 8)',
            })
            .option('publication-port', {
              type: 'number',
              describe:
                'Remote loopback publication port (0 or omitted = auto)',
            })
            .option('qwen-version', {
              type: 'string',
              describe:
                'Optional pinned qwen-code version required on the node',
            }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const node = await runDaemonNodeAdd(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(node, null, 2));
              return;
            }
            writeStdoutLine(`Registered compute node: ${formatNodeLine(node)}`);
          });
        },
      })
      .command<NodeIdArgs>({
        command: 'probe <nodeId>',
        describe: 'Run a live health and capacity probe on a compute node',
        builder: (y) =>
          addTargetOptions(y).positional('nodeId', {
            type: 'string',
            demandOption: true,
            describe: 'Compute node identifier',
          }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const node = await runDaemonNodeProbe(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(node, null, 2));
              return;
            }
            writeStdoutLine(`Probed compute node: ${formatNodeLine(node)}`);
          });
        },
      })
      .command<NodeIdArgs>({
        command: 'drain <nodeId>',
        describe: 'Drain a compute node (stops admitting new sessions)',
        builder: (y) =>
          addTargetOptions(y).positional('nodeId', {
            type: 'string',
            demandOption: true,
            describe: 'Compute node identifier',
          }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const node = await runDaemonNodeSetStatus(argv, 'DRAINING');
            if (argv.json) {
              writeStdoutLine(JSON.stringify(node, null, 2));
              return;
            }
            writeStdoutLine(`Draining compute node: ${formatNodeLine(node)}`);
          });
        },
      })
      .command<NodeIdArgs>({
        command: 'enable <nodeId>',
        describe: 'Set a drained or disabled compute node back to ONLINE',
        builder: (y) =>
          addTargetOptions(y).positional('nodeId', {
            type: 'string',
            demandOption: true,
            describe: 'Compute node identifier',
          }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const node = await runDaemonNodeSetStatus(argv, 'ONLINE');
            if (argv.json) {
              writeStdoutLine(JSON.stringify(node, null, 2));
              return;
            }
            writeStdoutLine(`Enabled compute node: ${formatNodeLine(node)}`);
          });
        },
      })
      .command<NodeIdArgs>({
        command: 'remove <nodeId>',
        describe: 'Remove a dynamic compute node (refused if still in use)',
        builder: (y) =>
          addTargetOptions(y).positional('nodeId', {
            type: 'string',
            demandOption: true,
            describe: 'Compute node identifier',
          }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const result = await runDaemonNodeRemove(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(result, null, 2));
              return;
            }
            writeStdoutLine(
              `Removed compute node: ${sanitizeText(result.nodeId)}`,
            );
          });
        },
      })
      .demandCommand(
        1,
        'Specify a node action (list, add, probe, drain, enable, remove).',
      )
      .version(false),
  handler: () => {},
};
