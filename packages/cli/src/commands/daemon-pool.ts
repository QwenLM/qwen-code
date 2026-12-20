/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

export interface DaemonWorkspacePoolMember {
  tenantId: string;
  poolWorkspaceId: string;
  memberId: string;
  nodeId: string;
  memberWorkspaceId: string;
  repoUrl?: string | null;
  mirrorState: 'PREPARING' | 'READY' | 'SYNC_FAILED' | 'DRAINING';
  priorityWeight: number;
  lastFetchAt?: number | null;
  lastErrorCode?: string | null;
}

export interface DaemonWorkspacePoolPage {
  poolWorkspaceId: string;
  data: DaemonWorkspacePoolMember[];
}

export interface DaemonWorkspacePoolCandidate {
  nodeId: string;
  memberWorkspaceId: string;
  eligible: boolean;
  reason?: string;
  score?: number;
  activeSessions: number;
  maxSessions: number;
  activeTurns: number;
  maxConcurrentTurns: number;
  priorityWeight: number;
}

export interface DaemonWorkspacePoolDecision {
  poolWorkspaceId: string;
  selectedNodeId: string;
  selectedWorkspaceId: string;
  score: number;
  candidates: DaemonWorkspacePoolCandidate[];
}

export interface DaemonWorkspacePoolUnbound {
  poolWorkspaceId: string;
  nodeId: string;
  unbound: boolean;
}

interface TargetArgs {
  port?: number;
  token?: string;
  json?: boolean;
}

interface PoolIdArgs extends TargetArgs {
  poolWorkspaceId: string;
}

interface PoolBindArgs extends PoolIdArgs {
  node: string;
  workspace: string;
  'repo-url'?: string;
  weight?: number;
}

interface PoolUnbindArgs extends PoolIdArgs {
  node: string;
}

interface DaemonErrorBody {
  error?: string | { code?: string; message?: string };
  code?: string;
  message?: string;
}

function sanitizeText(value: unknown): string {
  return sanitizeTerminalText(String(value ?? '')).replace(/[\t\n]/g, '');
}

async function callDaemonPoolApi<T>(
  endpoint: string,
  body: Record<string, unknown>,
  args: TargetArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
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
    `/api/agent/web-shell/v1/workspace-pools${endpoint}`,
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
      body: JSON.stringify(body),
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

export async function runDaemonPoolList(
  args: PoolIdArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<DaemonWorkspacePoolPage> {
  return callDaemonPoolApi<DaemonWorkspacePoolPage>(
    '/query',
    { poolWorkspaceId: args.poolWorkspaceId },
    args,
    deps,
  );
}

export async function runDaemonPoolBind(
  args: PoolBindArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<DaemonWorkspacePoolMember> {
  return callDaemonPoolApi<DaemonWorkspacePoolMember>(
    '/bind',
    {
      poolWorkspaceId: args.poolWorkspaceId,
      nodeId: args.node,
      memberWorkspaceId: args.workspace,
      ...(args['repo-url'] ? { repoUrl: args['repo-url'] } : {}),
      ...(args.weight !== undefined ? { priorityWeight: args.weight } : {}),
    },
    args,
    deps,
  );
}

export async function runDaemonPoolUnbind(
  args: PoolUnbindArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<DaemonWorkspacePoolUnbound> {
  return callDaemonPoolApi<DaemonWorkspacePoolUnbound>(
    '/unbind',
    { poolWorkspaceId: args.poolWorkspaceId, nodeId: args.node },
    args,
    deps,
  );
}

export async function runDaemonPoolSelect(
  args: PoolIdArgs,
  deps: DaemonWorkspaceRuntimeDeps = {},
): Promise<DaemonWorkspacePoolDecision> {
  return callDaemonPoolApi<DaemonWorkspacePoolDecision>(
    '/select',
    { poolWorkspaceId: args.poolWorkspaceId },
    args,
    deps,
  );
}

function formatMemberLine(member: DaemonWorkspacePoolMember): string {
  const repo = member.repoUrl ? `\t${sanitizeText(member.repoUrl)}` : '';
  return `${sanitizeText(member.nodeId)}\t${sanitizeText(member.mirrorState)}\tweight=${member.priorityWeight}\tworkspace=${sanitizeText(member.memberWorkspaceId)}${repo}`;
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

export const daemonPoolCommand: CommandModule = {
  command: 'pool <action>',
  describe:
    'Manage multi-node Git mirror Workspace pools and preview auto-placement',
  builder: (yargs: Argv) =>
    yargs
      .command<PoolIdArgs>({
        command: 'list <poolWorkspaceId>',
        describe: 'List compute nodes bound to a logical Workspace pool',
        builder: (y) =>
          addTargetOptions(y).positional('poolWorkspaceId', {
            type: 'string',
            demandOption: true,
            describe: 'Logical pool Workspace identifier',
          }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const page = await runDaemonPoolList(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(page, null, 2));
              return;
            }
            if (page.data.length === 0) {
              writeStdoutLine('No compute nodes bound to this pool.');
              return;
            }
            for (const member of page.data) {
              writeStdoutLine(formatMemberLine(member));
            }
          });
        },
      })
      .command<PoolBindArgs>({
        command: 'bind <poolWorkspaceId>',
        describe: 'Bind a node Workspace into a multi-node pool',
        builder: (y) =>
          addTargetOptions(y)
            .positional('poolWorkspaceId', {
              type: 'string',
              demandOption: true,
              describe: 'Logical pool Workspace identifier',
            })
            .option('node', {
              type: 'string',
              demandOption: true,
              describe: 'Target compute node ID ("local" or remote nodeId)',
            })
            .option('workspace', {
              type: 'string',
              demandOption: true,
              describe: 'Physical LOCAL or SSH_LOCAL Workspace ID on that node',
            })
            .option('repo-url', {
              type: 'string',
              describe:
                'Git remote URL for automatic pre-worktree mirror-fetch',
            })
            .option('weight', {
              type: 'number',
              describe:
                'Scheduling priority weight (1-1000, default 100; higher preferred)',
            }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const bound = await runDaemonPoolBind(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(bound, null, 2));
              return;
            }
            writeStdoutLine(`Bound pool member: ${formatMemberLine(bound)}`);
          });
        },
      })
      .command<PoolUnbindArgs>({
        command: 'unbind <poolWorkspaceId>',
        describe: 'Unbind a compute node from a logical Workspace pool',
        builder: (y) =>
          addTargetOptions(y)
            .positional('poolWorkspaceId', {
              type: 'string',
              demandOption: true,
              describe: 'Logical pool Workspace identifier',
            })
            .option('node', {
              type: 'string',
              demandOption: true,
              describe: 'Compute node ID to unbind',
            }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const result = await runDaemonPoolUnbind(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(result, null, 2));
              return;
            }
            writeStdoutLine(
              `Unbound ${sanitizeText(result.nodeId)} from ${sanitizeText(result.poolWorkspaceId)}`,
            );
          });
        },
      })
      .command<PoolIdArgs>({
        command: 'select <poolWorkspaceId>',
        describe: 'Preview which compute node auto-placement would pick now',
        builder: (y) =>
          addTargetOptions(y).positional('poolWorkspaceId', {
            type: 'string',
            demandOption: true,
            describe: 'Logical pool Workspace identifier',
          }),
        handler: async (argv) => {
          await handleWithErrors(Boolean(argv.json), async () => {
            const decision = await runDaemonPoolSelect(argv);
            if (argv.json) {
              writeStdoutLine(JSON.stringify(decision, null, 2));
              return;
            }
            writeStdoutLine(
              `Selected: ${sanitizeText(decision.selectedNodeId)} (workspace=${sanitizeText(decision.selectedWorkspaceId)}, score=${decision.score.toFixed(3)})`,
            );
            for (const c of decision.candidates) {
              const status = c.eligible
                ? `score=${(c.score ?? 0).toFixed(3)}`
                : `ineligible:${sanitizeText(c.reason)}`;
              writeStdoutLine(
                `  ${sanitizeText(c.nodeId)}\tsessions=${c.activeSessions}/${c.maxSessions}\tturns=${c.activeTurns}/${c.maxConcurrentTurns}\tweight=${c.priorityWeight}\t${status}`,
              );
            }
          });
        },
      })
      .demandCommand(1, 'Specify a pool action (list, bind, unbind, select).')
      .version(false),
  handler: () => {},
};
