/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ChildHeapMode } from '@qwen-code/acp-bridge/childHeapPolicy';
import type { ServeArgs, ServeOptions } from './types.js';
import {
  assertServeHostnameSyntax,
  assertServeRateLimitValues,
  resolveServeRateLimitOptions,
  validateServeConnectionCaps,
  validateServeMaxPendingPromptsPerSession,
  validateServeMcpOptions,
  validateServeMemoryBudget,
  validateServeTuningBounds,
} from './serve-option-validation.js';

export const MANAGED_LOCAL_APPROVAL_MODES = ['default', 'auto-edit'] as const;

export const MANAGED_LOCAL_MIN_HARNESS_WORKERS = 1;
export const MANAGED_LOCAL_MAX_HARNESS_WORKERS = 8;

export type ManagedLocalApprovalMode =
  (typeof MANAGED_LOCAL_APPROVAL_MODES)[number];

export interface ManagedLocalFrontDoorTuningOptions {
  openaiLoggingDir?: string;
  maxSessions?: number;
  maxTotalSessions?: number;
  loadAdmission?: boolean;
  maxPendingPromptsPerSession?: number;
  maxConnections?: number;
  maxSseConnections?: number;
  eventRingSize?: number;
  eventRingMaxBytes?: number;
  compactedReplayMaxBytes?: number;
  maxJournalEvents?: number;
  maxJournalBytes?: number;
  conversationsDir?: string;
  tokenQr?: boolean;
  mcpClientBudget?: number;
  mcpBudgetMode?: 'enforce' | 'warn' | 'off';
  memoryBudgetMb?: number;
  memoryPressureMode?: 'off' | 'observe';
  childHeapMode?: ChildHeapMode;
  promptDeadlineMs?: number;
  writerIdleTimeoutMs?: number;
  channelIdleTimeoutMs?: number;
  idleAcpReclaimAfterMs?: number;
  initializeTimeoutMs?: number;
  sessionRestoreTimeoutMs?: number;
  sessionReapIntervalMs?: number;
  sessionIdleTimeoutMs?: number;
  sessionPromptSettledCloseGraceMs?: number;
  maxSessionsPerChild?: number;
  permissionResponseTimeoutMs?: number;
  rateLimit?: boolean;
  rateLimitPrompt?: number;
  rateLimitMutation?: number;
  rateLimitRead?: number;
  rateLimitWindowMs?: number;
}

export interface ManagedLocalServeOptions
  extends ManagedLocalFrontDoorTuningOptions {
  port: number;
  hostname?: string;
  dataDirectory?: string;
  approvalMode?: ManagedLocalApprovalMode;
  remoteNodes?: boolean;
  harnessWorkers?: number;
  token?: string;
  tlsCert?: string;
  tlsKey?: string;
  allowOrigins?: string[];
  workspace?: string | string[];
}

export type ManagedLocalCliArgv = ServeArgs;

const DEFAULT_MANAGED_FRONTDOOR_HOSTNAME = '127.0.0.1';
const ALWAYS_TRUE_MANAGED_FLAGS = new Set([
  '--web',
  '--require-auth',
  '--http-bridge',
]);

export const SUPPORTED_MANAGED_LOCAL_FLAGS: ReadonlySet<string> = new Set([
  '--managed',
  '--managed-data-dir',
  '--managed-approval-mode',
  '--managed-remote-nodes',
  '--no-managed-remote-nodes',
  '--managed-harness-workers',
  '--port',
  '--hostname',
  '--tls-cert',
  '--tls-key',
  '--allow-origin',
  '--token',
  '--require-auth',
  '--token-qr',
  '--no-token-qr',
  '--open',
  '--no-open',
  '--open-with-auth',
  '--no-open-with-auth',
  '--web',
  '--http-bridge',
  '--workspace',
  '--conversations-dir',
  '--openai-logging-dir',
  '--event-ring-size',
  '--event-ring-max-bytes',
  '--compacted-replay-max-bytes',
  '--max-journal-events',
  '--max-journal-bytes',
  '--max-sessions',
  '--max-total-sessions',
  '--max-sessions-per-child',
  '--max-pending-prompts-per-session',
  '--max-connections',
  '--max-sse-connections',
  '--load-admission',
  '--no-load-admission',
  '--memory-budget-mb',
  '--memory-pressure-mode',
  '--child-heap-mode',
  '--initialize-timeout-ms',
  '--session-restore-timeout-ms',
  '--session-reap-interval-ms',
  '--session-idle-timeout-ms',
  '--session-prompt-settled-close-grace-ms',
  '--writer-idle-timeout-ms',
  '--channel-idle-timeout-ms',
  '--idle-acp-reclaim-after-ms',
  '--prompt-deadline-ms',
  '--permission-response-timeout-ms',
  '--mcp-client-budget',
  '--mcp-budget-mode',
  '--rate-limit',
  '--no-rate-limit',
  '--rate-limit-prompt',
  '--rate-limit-mutation',
  '--rate-limit-read',
  '--rate-limit-window-ms',
]);

const CONFLICTING_FLAG_HINTS: Readonly<Record<string, string>> = {
  '--profile': '--managed starts its own loopback Hosted Harness.',
  '--hosted-harness-capability-digest':
    '--managed manages its own loopback Hosted Harness capability digest.',
  '--no-web': '--managed always serves the fused WebShell.',
  '--no-require-auth':
    'the fused front door always requires bearer authentication.',
  '--no-http-bridge': '--managed requires the http-bridge front-door daemon.',
  '--oauth-config':
    'remote OAuth login is not integrated with --managed; authenticate the fused front door with --token or QWEN_SERVER_TOKEN.',
  '--managed-runtime-broker-url':
    '--managed uses its own loopback Runtime Broker.',
  '--managed-runtime-broker-token':
    '--managed uses its own loopback Runtime Broker.',
  '--local-control':
    'bind the primary front door directly with --hostname and --tls-cert/--tls-key.',
  '--local-control-address':
    'bind the primary front door directly with --hostname and --tls-cert/--tls-key.',
};

function unsupportedFlagMessage(flag: string): string {
  const hint = CONFLICTING_FLAG_HINTS[flag];
  return hint
    ? `${flag} is not supported with --managed; ${hint}`
    : `${flag} is not supported with --managed.`;
}

export function validateManagedLocalFlags(args: readonly string[]): void {
  for (const arg of args) {
    if (arg === '--') break;
    if (!arg.startsWith('--')) continue;
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (!SUPPORTED_MANAGED_LOCAL_FLAGS.has(flag)) {
      throw new Error(unsupportedFlagMessage(flag));
    }
    if (
      ALWAYS_TRUE_MANAGED_FLAGS.has(flag) &&
      eqIndex >= 0 &&
      arg.slice(eqIndex + 1).toLowerCase() === 'false'
    ) {
      throw new Error(unsupportedFlagMessage(`--no-${flag.slice(2)}`));
    }
  }
}

export function parseManagedLocalApprovalMode(
  raw: string | undefined,
): ManagedLocalApprovalMode {
  if (raw === undefined) return 'default';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'default' || normalized === 'auto-edit') {
    return normalized;
  }
  if (normalized === 'yolo') {
    throw new Error(
      '--managed-approval-mode=yolo is not supported with --managed: Hosted Workspace Shell requires a deployment default of "default" or "auto-edit". Start with "default" or "auto-edit" and select Full Access (yolo) per session in WebShell.',
    );
  }
  throw new Error(
    `Invalid --managed-approval-mode "${raw}": expected "default" or "auto-edit".`,
  );
}

export function normalizeManagedLocalHostname(
  hostname: string | undefined,
): string {
  if (hostname === undefined) return DEFAULT_MANAGED_FRONTDOOR_HOSTNAME;
  const trimmed = hostname.trim();
  if (!trimmed) {
    throw new Error('--hostname must not be empty.');
  }
  return trimmed;
}

export function validateManagedLocalTlsOptions(
  tlsCert: string | undefined,
  tlsKey: string | undefined,
): { tlsCert?: string; tlsKey?: string } {
  const hasCert = tlsCert !== undefined;
  const hasKey = tlsKey !== undefined;
  if (hasCert !== hasKey) {
    throw new Error('--tls-cert and --tls-key must be specified together.');
  }
  if (!hasCert && !hasKey) return {};
  const cert = tlsCert!.trim();
  const key = tlsKey!.trim();
  if (!cert) throw new Error('--tls-cert must not be empty.');
  if (!key) throw new Error('--tls-key must not be empty.');
  return { tlsCert: cert, tlsKey: key };
}

export function validateExplicitManagedLocalToken(
  explicitToken: string | undefined,
): string | undefined {
  if (explicitToken === undefined) return undefined;
  const trimmed = explicitToken.trim();
  if (!trimmed) {
    throw new Error('--token must not be empty.');
  }
  return trimmed;
}

export function resolveManagedLocalFrontDoorToken(
  explicitToken: string | undefined,
  envToken: string | undefined,
  persistedPublicToken: string,
): { token: string; source: 'flag' | 'env' | 'state' } {
  const fromFlag = validateExplicitManagedLocalToken(explicitToken);
  if (fromFlag !== undefined) {
    return { token: fromFlag, source: 'flag' };
  }
  const fromEnv = envToken?.trim();
  if (fromEnv) {
    return { token: fromEnv, source: 'env' };
  }
  return { token: persistedPublicToken, source: 'state' };
}

export function normalizeManagedLocalWorkspace(
  workspace: string | string[] | undefined,
  fallbackCwd: string = process.cwd(),
): string | string[] {
  if (workspace === undefined) return fallbackCwd;
  const entries = Array.isArray(workspace) ? workspace : [workspace];
  if (entries.length === 0) return fallbackCwd;
  const normalized = entries.map((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) {
      throw new Error('--workspace must not be empty.');
    }
    return trimmed;
  });
  return normalized.length === 1 ? normalized[0]! : normalized;
}

export function normalizeManagedLocalDataDirectory(
  dataDirectory: string | undefined,
): string | undefined {
  if (dataDirectory === undefined) return undefined;
  const trimmed = dataDirectory.trim();
  if (!trimmed) {
    throw new Error('--managed-data-dir must not be empty.');
  }
  if (trimmed.includes(path.delimiter)) {
    throw new Error(`--managed-data-dir must not contain "${path.delimiter}".`);
  }
  return trimmed;
}

export function parseManagedLocalHarnessWorkers(
  raw: number | undefined,
): number {
  if (raw === undefined) return MANAGED_LOCAL_MIN_HARNESS_WORKERS;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < MANAGED_LOCAL_MIN_HARNESS_WORKERS ||
    raw > MANAGED_LOCAL_MAX_HARNESS_WORKERS
  ) {
    throw new Error(
      `Invalid --managed-harness-workers "${String(raw)}": expected an integer between ${MANAGED_LOCAL_MIN_HARNESS_WORKERS} and ${MANAGED_LOCAL_MAX_HARNESS_WORKERS}.`,
    );
  }
  return raw;
}

export function validateManagedLocalFrontDoorConfig(
  options: ManagedLocalServeOptions,
  fallbackCwd: string = process.cwd(),
): {
  hostname: string;
  approvalMode: ManagedLocalApprovalMode;
  harnessWorkers: number;
  tlsCert?: string;
  tlsKey?: string;
  explicitToken?: string;
  dataDirectory?: string;
  workspace: string | string[];
} {
  const hostname = normalizeManagedLocalHostname(options.hostname);
  assertServeHostnameSyntax(hostname);
  const approvalMode = parseManagedLocalApprovalMode(options.approvalMode);
  const harnessWorkers = parseManagedLocalHarnessWorkers(
    options.harnessWorkers,
  );
  const dataDirectory = normalizeManagedLocalDataDirectory(
    options.dataDirectory,
  );
  const { tlsCert, tlsKey } = validateManagedLocalTlsOptions(
    options.tlsCert,
    options.tlsKey,
  );
  const explicitToken = validateExplicitManagedLocalToken(options.token);
  const workspace = normalizeManagedLocalWorkspace(
    options.workspace,
    fallbackCwd,
  );
  validateServeMemoryBudget(options.memoryBudgetMb);
  validateServeMcpOptions(options.mcpClientBudget, options.mcpBudgetMode);
  validateServeMaxPendingPromptsPerSession(options.maxPendingPromptsPerSession);
  if (options.rateLimit) {
    assertServeRateLimitValues(options);
  }
  validateServeTuningBounds(options);
  validateServeConnectionCaps(options);
  return {
    hostname,
    approvalMode,
    harnessWorkers,
    ...(tlsCert !== undefined ? { tlsCert } : {}),
    ...(tlsKey !== undefined ? { tlsKey } : {}),
    ...(explicitToken !== undefined ? { explicitToken } : {}),
    ...(dataDirectory !== undefined ? { dataDirectory } : {}),
    workspace,
  };
}

export function buildManagedLocalServeOptionsFromArgv(
  argv: ManagedLocalCliArgv,
  env: NodeJS.ProcessEnv = {},
): ManagedLocalServeOptions {
  if (argv.profile !== 'default') {
    throw new Error(unsupportedFlagMessage('--profile'));
  }
  if (!argv.web) {
    throw new Error(unsupportedFlagMessage('--no-web'));
  }
  if (!argv['http-bridge']) {
    throw new Error(unsupportedFlagMessage('--no-http-bridge'));
  }
  if (argv['managed-web-config'] !== undefined) {
    throw new Error(unsupportedFlagMessage('--managed-web-config'));
  }
  if (argv['oauth-config'] !== undefined) {
    throw new Error(unsupportedFlagMessage('--oauth-config'));
  }
  if (argv['hosted-harness-capability-digest'] !== undefined) {
    throw new Error(
      unsupportedFlagMessage('--hosted-harness-capability-digest'),
    );
  }
  if (argv['local-control'] || argv['local-control-address'] !== undefined) {
    throw new Error(unsupportedFlagMessage('--local-control'));
  }
  if (
    argv.join !== undefined ||
    argv['agent-host-server'] !== undefined ||
    argv['agent-host-workspace-id'] !== undefined ||
    argv['agent-host-name'] !== undefined ||
    argv['agent-host-allow-http']
  ) {
    throw new Error(
      'Agent Host join options are not supported with --managed.',
    );
  }
  if (argv.channel !== undefined) {
    throw new Error(unsupportedFlagMessage('--channel'));
  }
  if (argv['enable-session-shell']) {
    throw new Error(unsupportedFlagMessage('--enable-session-shell'));
  }
  if (argv['experimental-paired-engines']) {
    throw new Error(unsupportedFlagMessage('--experimental-paired-engines'));
  }
  if (
    argv['experimental-managed-agents'] ||
    argv['experimental-managed-runtime-worker'] ||
    argv['experimental-managed-runtime-auto-local'] ||
    argv['experimental-managed-runtime-url'] !== undefined ||
    argv['experimental-managed-runtime-token'] !== undefined
  ) {
    throw new Error(
      'Experimental managed runtime options are not supported with --managed.',
    );
  }
  if (
    argv['managed-runtime-broker-url'] !== undefined ||
    argv['managed-runtime-broker-token'] !== undefined
  ) {
    throw new Error(unsupportedFlagMessage('--managed-runtime-broker-url'));
  }
  if (
    argv['external-tool-guard-mode'] !== 'off' ||
    argv['external-tool-guard-endpoint'] !== undefined ||
    argv['external-tool-guard-timeout-ms'] !== undefined
  ) {
    throw new Error(unsupportedFlagMessage('--external-tool-guard-mode'));
  }
  if (argv['allow-private-auth-base-url']) {
    throw new Error(unsupportedFlagMessage('--allow-private-auth-base-url'));
  }
  if (argv.experimentalLsp) {
    throw new Error(unsupportedFlagMessage('--experimental-lsp'));
  }
  if (argv.restoreAskUserQuestion) {
    throw new Error(unsupportedFlagMessage('--restore-ask-user-question'));
  }
  if (argv['memory-project-scope'] !== undefined) {
    throw new Error(unsupportedFlagMessage('--memory-project-scope'));
  }

  // yargs `duplicate-arguments-array` turns a repeated single-value option into
  // an array; the string validators below call `.trim()` and would crash with an
  // internal TypeError instead of naming the duplicate flag.
  for (const [flag, value] of [
    ['--hostname', argv.hostname],
    ['--token', argv.token],
    ['--tls-cert', argv['tls-cert']],
    ['--tls-key', argv['tls-key']],
    ['--managed-approval-mode', argv['managed-approval-mode']],
    ['--managed-data-dir', argv['managed-data-dir']],
    ['--managed-harness-workers', argv['managed-harness-workers']],
  ] as const) {
    if (Array.isArray(value)) {
      throw new Error(`pass ${flag} once.`);
    }
  }

  const approvalMode = parseManagedLocalApprovalMode(
    argv['managed-approval-mode'],
  );
  const harnessWorkers = parseManagedLocalHarnessWorkers(
    argv['managed-harness-workers'],
  );

  const rawOpenAILoggingDir = argv['openai-logging-dir'];
  const lastOpenAILoggingDir = Array.isArray(rawOpenAILoggingDir)
    ? rawOpenAILoggingDir.at(-1)
    : rawOpenAILoggingDir;
  const openaiLoggingDir =
    typeof lastOpenAILoggingDir === 'string' && lastOpenAILoggingDir.length > 0
      ? lastOpenAILoggingDir
      : undefined;

  const mcpClientBudget = argv['mcp-client-budget'];
  const mcpBudgetMode =
    argv['mcp-budget-mode'] ??
    (mcpClientBudget !== undefined ? ('warn' as const) : undefined);

  const {
    rateLimit,
    rateLimitPrompt,
    rateLimitMutation,
    rateLimitRead,
    rateLimitWindowMs,
  } = resolveServeRateLimitOptions({
    rateLimit: argv['rate-limit'],
    rateLimitPrompt: argv['rate-limit-prompt'],
    rateLimitMutation: argv['rate-limit-mutation'],
    rateLimitRead: argv['rate-limit-read'],
    rateLimitWindowMs: argv['rate-limit-window-ms'],
    env,
  });

  const options: ManagedLocalServeOptions = {
    port: argv.port,
    hostname: argv.hostname,
    approvalMode,
    ...(argv['managed-remote-nodes'] !== undefined
      ? { remoteNodes: argv['managed-remote-nodes'] }
      : {}),
    ...(argv['managed-harness-workers'] !== undefined
      ? { harnessWorkers }
      : {}),
    ...(argv['managed-data-dir'] !== undefined
      ? { dataDirectory: argv['managed-data-dir'] }
      : {}),
    ...(argv.token !== undefined ? { token: argv.token } : {}),
    ...(argv['tls-cert'] !== undefined ? { tlsCert: argv['tls-cert'] } : {}),
    ...(argv['tls-key'] !== undefined ? { tlsKey: argv['tls-key'] } : {}),
    ...(argv['allow-origin'] && argv['allow-origin'].length > 0
      ? { allowOrigins: argv['allow-origin'] }
      : {}),
    ...(argv.workspace !== undefined ? { workspace: argv.workspace } : {}),
    ...(argv['conversations-dir'] !== undefined
      ? { conversationsDir: argv['conversations-dir'] }
      : {}),
    ...(openaiLoggingDir !== undefined ? { openaiLoggingDir } : {}),
    ...(argv['max-sessions'] !== undefined
      ? { maxSessions: argv['max-sessions'] }
      : {}),
    ...(argv['max-total-sessions'] !== undefined
      ? { maxTotalSessions: argv['max-total-sessions'] }
      : {}),
    loadAdmission: argv['load-admission'],
    maxPendingPromptsPerSession: argv['max-pending-prompts-per-session'],
    maxConnections: argv['max-connections'],
    ...(argv['max-sse-connections'] !== undefined
      ? { maxSseConnections: argv['max-sse-connections'] }
      : {}),
    eventRingSize: argv['event-ring-size'],
    eventRingMaxBytes: argv['event-ring-max-bytes'],
    compactedReplayMaxBytes: argv['compacted-replay-max-bytes'],
    ...(argv['max-journal-events'] !== undefined
      ? { maxJournalEvents: argv['max-journal-events'] }
      : {}),
    ...(argv['max-journal-bytes'] !== undefined
      ? { maxJournalBytes: argv['max-journal-bytes'] }
      : {}),
    ...(argv['token-qr'] !== undefined ? { tokenQr: argv['token-qr'] } : {}),
    ...(mcpClientBudget !== undefined ? { mcpClientBudget } : {}),
    ...(mcpBudgetMode !== undefined ? { mcpBudgetMode } : {}),
    ...(argv['memory-budget-mb'] !== undefined
      ? { memoryBudgetMb: argv['memory-budget-mb'] }
      : {}),
    ...(argv['memory-pressure-mode'] !== undefined
      ? { memoryPressureMode: argv['memory-pressure-mode'] }
      : {}),
    ...(argv['child-heap-mode'] !== undefined
      ? { childHeapMode: argv['child-heap-mode'] }
      : {}),
    ...(argv['prompt-deadline-ms'] !== undefined
      ? { promptDeadlineMs: argv['prompt-deadline-ms'] }
      : {}),
    ...(argv['writer-idle-timeout-ms'] !== undefined
      ? { writerIdleTimeoutMs: argv['writer-idle-timeout-ms'] }
      : {}),
    ...(argv['channel-idle-timeout-ms'] !== undefined
      ? { channelIdleTimeoutMs: argv['channel-idle-timeout-ms'] }
      : {}),
    ...(argv['idle-acp-reclaim-after-ms'] !== undefined
      ? { idleAcpReclaimAfterMs: argv['idle-acp-reclaim-after-ms'] }
      : {}),
    ...(argv['initialize-timeout-ms'] !== undefined
      ? { initializeTimeoutMs: argv['initialize-timeout-ms'] }
      : {}),
    ...(argv['session-restore-timeout-ms'] !== undefined
      ? { sessionRestoreTimeoutMs: argv['session-restore-timeout-ms'] }
      : {}),
    ...(argv['session-reap-interval-ms'] !== undefined
      ? { sessionReapIntervalMs: argv['session-reap-interval-ms'] }
      : {}),
    ...(argv['session-idle-timeout-ms'] !== undefined
      ? { sessionIdleTimeoutMs: argv['session-idle-timeout-ms'] }
      : {}),
    ...(argv['session-prompt-settled-close-grace-ms'] !== undefined
      ? {
          sessionPromptSettledCloseGraceMs:
            argv['session-prompt-settled-close-grace-ms'],
        }
      : {}),
    ...(argv['max-sessions-per-child'] !== undefined
      ? { maxSessionsPerChild: argv['max-sessions-per-child'] }
      : {}),
    ...(argv['permission-response-timeout-ms'] !== undefined
      ? {
          permissionResponseTimeoutMs: argv['permission-response-timeout-ms'],
        }
      : {}),
    ...(rateLimit ? { rateLimit: true } : {}),
    ...(rateLimitPrompt !== undefined ? { rateLimitPrompt } : {}),
    ...(rateLimitMutation !== undefined ? { rateLimitMutation } : {}),
    ...(rateLimitRead !== undefined ? { rateLimitRead } : {}),
    ...(rateLimitWindowMs !== undefined ? { rateLimitWindowMs } : {}),
  };

  const validated = validateManagedLocalFrontDoorConfig(options);
  return {
    ...options,
    hostname: validated.hostname,
    approvalMode: validated.approvalMode,
    ...(validated.tlsCert !== undefined ? { tlsCert: validated.tlsCert } : {}),
    ...(validated.tlsKey !== undefined ? { tlsKey: validated.tlsKey } : {}),
    ...(validated.explicitToken !== undefined
      ? { token: validated.explicitToken }
      : {}),
    ...(validated.dataDirectory !== undefined
      ? { dataDirectory: validated.dataDirectory }
      : {}),
    ...(options.workspace !== undefined
      ? { workspace: validated.workspace }
      : {}),
  };
}

export type ManagedLocalFrontDoorServeOptions = Omit<
  ServeOptions,
  'workspace'
> & {
  workspace?: string | string[];
  requireWebShell?: boolean;
};

const FRONTDOOR_TUNING_KEYS: ReadonlyArray<
  keyof ManagedLocalFrontDoorTuningOptions
> = [
  'conversationsDir',
  'openaiLoggingDir',
  'maxSessions',
  'maxTotalSessions',
  'loadAdmission',
  'maxPendingPromptsPerSession',
  'maxConnections',
  'maxSseConnections',
  'eventRingSize',
  'eventRingMaxBytes',
  'compactedReplayMaxBytes',
  'maxJournalEvents',
  'maxJournalBytes',
  'tokenQr',
  'mcpClientBudget',
  'mcpBudgetMode',
  'memoryBudgetMb',
  'memoryPressureMode',
  'childHeapMode',
  'promptDeadlineMs',
  'writerIdleTimeoutMs',
  'channelIdleTimeoutMs',
  'idleAcpReclaimAfterMs',
  'initializeTimeoutMs',
  'sessionRestoreTimeoutMs',
  'sessionReapIntervalMs',
  'sessionIdleTimeoutMs',
  'sessionPromptSettledCloseGraceMs',
  'maxSessionsPerChild',
  'permissionResponseTimeoutMs',
  'rateLimitPrompt',
  'rateLimitMutation',
  'rateLimitRead',
  'rateLimitWindowMs',
];

function pickDefinedTuningOptions(
  source: ManagedLocalFrontDoorTuningOptions,
): ManagedLocalFrontDoorTuningOptions {
  const picked: ManagedLocalFrontDoorTuningOptions = {};
  for (const key of FRONTDOOR_TUNING_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      (picked as Record<string, unknown>)[key] = value;
    }
  }
  if (source.rateLimit) picked.rateLimit = true;
  return picked;
}

export function buildFrontDoorRunQwenServeOptions(
  options: ManagedLocalServeOptions,
  frontDoorToken: string,
  fallbackCwd: string = process.cwd(),
  validated: ReturnType<
    typeof validateManagedLocalFrontDoorConfig
  > = validateManagedLocalFrontDoorConfig(options, fallbackCwd),
): ManagedLocalFrontDoorServeOptions {
  const resolvedToken = frontDoorToken.trim();
  if (!resolvedToken) {
    throw new Error('Front-door bearer token must not be empty.');
  }
  const { hostname, tlsCert, tlsKey, workspace } = validated;
  return {
    port: options.port,
    hostname,
    mode: 'http-bridge',
    token: resolvedToken,
    requireAuth: true,
    workspace,
    serveWebShell: true,
    requireWebShell: true,
    ...(tlsCert !== undefined ? { tlsCert } : {}),
    ...(tlsKey !== undefined ? { tlsKey } : {}),
    ...(options.allowOrigins && options.allowOrigins.length > 0
      ? { allowOrigins: options.allowOrigins }
      : {}),
    ...pickDefinedTuningOptions(options),
  };
}
