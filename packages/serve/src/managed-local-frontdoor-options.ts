/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ChildHeapMode } from '@qwen-code/acp-bridge/childHeapPolicy';
import {
  DEFAULT_RING_MAX_BYTES,
  DEFAULT_RING_SIZE,
} from '@qwen-code/acp-bridge/eventBus';
import { DEFAULT_COMPACTED_REPLAY_MAX_BYTES } from '@qwen-code/acp-bridge/replayWindowLimits';
import type {
  ServeArgs,
  ServeChannelSelection,
  ServeOptions,
} from './types.js';
import { normalizeServeChannelSelection } from './channel-selection.js';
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
  unattachedPermissionTimeoutMs?: number;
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
  managedOnly?: boolean;
  team?: boolean;
  resetLocalStorage?: boolean;
  dataDirectory?: string;
  approvalMode?: ManagedLocalApprovalMode;
  databaseUrl?: string;
  databaseUsername?: string;
  databasePassword?: string;
  databasePasswordFile?: string;
  token?: string;
  tlsCert?: string;
  tlsKey?: string;
  allowOrigins?: string[];
  workspace?: string | string[];
  channelSelection?: ServeChannelSelection;
}

export type ManagedLocalCliArgv = ServeArgs;

const DEFAULT_MANAGED_FRONTDOOR_HOSTNAME = '127.0.0.1';
const ALWAYS_TRUE_MANAGED_FLAGS = new Set([
  '--web',
  '--require-auth',
  '--http-bridge',
]);

export const SUPPORTED_MANAGED_ONLY_FLAGS: ReadonlySet<string> = new Set([
  '--managed',
  '--team',
  '--managed-only',
  '--managed-data-dir',
  '--managed-approval-mode',
  '--reset-local-storage',
  '--no-reset-local-storage',
  '--managed-db-url',
  '--managed-db-username',
  '--managed-db-password',
  '--managed-db-password-file',
  '--port',
  '--hostname',
  '--tls-cert',
  '--tls-key',
  '--allow-origin',
  '--token',
  '--require-auth',
  '--web',
  '--open',
  '--no-open',
  '--open-with-auth',
  '--no-open-with-auth',
  '--token-qr',
  '--no-token-qr',
  '--channel',
  '--workspace',
]);

export const SUPPORTED_MANAGED_LOCAL_FLAGS: ReadonlySet<string> = new Set([
  '--backup-config',
  '--managed',
  '--team',
  '--managed-only',
  '--no-managed-only',
  '--managed-data-dir',
  '--managed-approval-mode',
  '--reset-local-storage',
  '--no-reset-local-storage',
  '--managed-db-url',
  '--managed-db-username',
  '--managed-db-password',
  '--managed-db-password-file',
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
  '--channel',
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
  '--unattached-permission-timeout-ms',
  '--mcp-client-budget',
  '--mcp-budget-mode',
  '--rate-limit',
  '--no-rate-limit',
  '--rate-limit-prompt',
  '--rate-limit-mutation',
  '--rate-limit-read',
  '--rate-limit-window-ms',
]);

const LEGACY_DAEMON_OPTION_FLAGS: ReadonlyArray<
  readonly [keyof ManagedLocalServeOptions, string]
> = [
  ['conversationsDir', '--conversations-dir'],
  ['openaiLoggingDir', '--openai-logging-dir'],
  ['maxSessions', '--max-sessions'],
  ['maxTotalSessions', '--max-total-sessions'],
  ['maxSessionsPerChild', '--max-sessions-per-child'],
  ['maxPendingPromptsPerSession', '--max-pending-prompts-per-session'],
  ['maxConnections', '--max-connections'],
  ['maxSseConnections', '--max-sse-connections'],
  ['eventRingSize', '--event-ring-size'],
  ['eventRingMaxBytes', '--event-ring-max-bytes'],
  ['compactedReplayMaxBytes', '--compacted-replay-max-bytes'],
  ['maxJournalEvents', '--max-journal-events'],
  ['maxJournalBytes', '--max-journal-bytes'],
  ['loadAdmission', '--load-admission'],
  ['memoryBudgetMb', '--memory-budget-mb'],
  ['memoryPressureMode', '--memory-pressure-mode'],
  ['childHeapMode', '--child-heap-mode'],
  ['initializeTimeoutMs', '--initialize-timeout-ms'],
  ['sessionRestoreTimeoutMs', '--session-restore-timeout-ms'],
  ['sessionReapIntervalMs', '--session-reap-interval-ms'],
  ['sessionIdleTimeoutMs', '--session-idle-timeout-ms'],
  [
    'sessionPromptSettledCloseGraceMs',
    '--session-prompt-settled-close-grace-ms',
  ],
  ['writerIdleTimeoutMs', '--writer-idle-timeout-ms'],
  ['channelIdleTimeoutMs', '--channel-idle-timeout-ms'],
  ['idleAcpReclaimAfterMs', '--idle-acp-reclaim-after-ms'],
  ['promptDeadlineMs', '--prompt-deadline-ms'],
  ['permissionResponseTimeoutMs', '--permission-response-timeout-ms'],
  ['mcpClientBudget', '--mcp-client-budget'],
  ['mcpBudgetMode', '--mcp-budget-mode'],
  ['rateLimit', '--rate-limit'],
  ['rateLimitPrompt', '--rate-limit-prompt'],
  ['rateLimitMutation', '--rate-limit-mutation'],
  ['rateLimitRead', '--rate-limit-read'],
  ['rateLimitWindowMs', '--rate-limit-window-ms'],
];

const YARGS_LEGACY_DAEMON_DEFAULTS = {
  loadAdmission: true,
  maxPendingPromptsPerSession: 5,
  maxConnections: 256,
  eventRingSize: DEFAULT_RING_SIZE,
  eventRingMaxBytes: DEFAULT_RING_MAX_BYTES,
  compactedReplayMaxBytes: DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
  memoryPressureMode: 'observe',
  childHeapMode: 'observe',
} as const;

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
  '--standby-only':
    'standby-only tenantless pool mode is not supported with --managed.',
  '--no-standby-only':
    'standby-only tenantless pool mode is not supported with --managed.',
  '--standby-pool-size': 'standby pool sizing is not supported with --managed.',
  '--standby-replenish':
    'standby replenishment tuning is not supported with --managed.',
};

function unsupportedFlagMessage(flag: string): string {
  const hint = CONFLICTING_FLAG_HINTS[flag];
  return hint
    ? `${flag} is not supported with --managed; ${hint}`
    : `${flag} is not supported with --managed.`;
}

function unsupportedManagedOnlyFlagMessage(flag: string): string {
  return `${flag} is not supported with --managed-only because --managed-only does not start the legacy Local Daemon.`;
}

export const MANAGED_SECURITY_PROFILE_KEY =
  'QWEN_MANAGED_AGENT_SECURITY_PROFILE';

export function resolveManagedLocalSecurityProfile(
  env: NodeJS.ProcessEnv,
  hostname: string,
  team = false,
  channels = false,
) {
  const profile =
    env[MANAGED_SECURITY_PROFILE_KEY] ?? (team ? 'trusted-local' : undefined);
  if (
    Object.keys(env).some(
      (key) =>
        key !== MANAGED_SECURITY_PROFILE_KEY &&
        key.replace(/[._-]/g, '').toUpperCase() ===
          'QWENMANAGEDAGENTSECURITYPROFILE',
    )
  ) {
    throw new Error(
      'Use only QWEN_MANAGED_AGENT_SECURITY_PROFILE for Managed startup.',
    );
  }
  if (profile === undefined) return undefined;
  if (profile === 'enterprise' || profile === 'untrusted-saas') {
    throw new Error('Shared Managed security profiles are not supported.');
  }
  if (profile !== 'trusted-local') {
    throw new Error('Unknown Managed security profile.');
  }
  if (!['127.0.0.1', '::1', '[::1]'].includes(hostname) || channels) {
    throw new Error(
      'trusted-local requires a literal loopback front door without Channels.',
    );
  }
  return profile;
}

export function validateManagedLocalFlags(args: readonly string[]): void {
  const seenFlags: string[] = [];
  let managedOnlyEnabled = false;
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
    if (flag === '--managed-only') {
      if (eqIndex >= 0) {
        const rawValue = arg.slice(eqIndex + 1).toLowerCase();
        if (rawValue === 'true') {
          managedOnlyEnabled = true;
        } else if (rawValue === 'false') {
          managedOnlyEnabled = false;
        } else {
          throw new Error(
            `Invalid --managed-only value "${arg.slice(eqIndex + 1)}": expected "true" or "false".`,
          );
        }
      } else {
        managedOnlyEnabled = true;
      }
    } else if (flag === '--no-managed-only') {
      managedOnlyEnabled = false;
    }
    seenFlags.push(flag);
  }
  const team = seenFlags.includes('--team');
  if (
    team &&
    args.some(
      (arg, index) =>
        arg === '--no-managed-only' ||
        arg.toLowerCase() === '--managed-only=false' ||
        ((arg === '--managed-only' || arg === '--team') &&
          args[index + 1]?.toLowerCase() === 'false') ||
        (arg.startsWith('--team=') && arg !== '--team=true'),
    )
  ) {
    throw new Error(
      '--team requires Managed-only mode. Use --team without a value.',
    );
  }
  if (managedOnlyEnabled || team) {
    for (const flag of seenFlags) {
      if (flag === '--no-managed-only') continue;
      if (!SUPPORTED_MANAGED_ONLY_FLAGS.has(flag)) {
        throw new Error(unsupportedManagedOnlyFlagMessage(flag));
      }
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
  fallbackCwd: string | string[] = process.cwd(),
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

export function validateManagedLocalFrontDoorConfig(
  options: ManagedLocalServeOptions,
  fallbackCwd: string = process.cwd(),
): {
  hostname: string;
  approvalMode: ManagedLocalApprovalMode;
  tlsCert?: string;
  tlsKey?: string;
  explicitToken?: string;
  dataDirectory?: string;
  workspace: string | string[];
} {
  if (options.team && (!options.managedOnly || options.resetLocalStorage)) {
    throw new Error(
      '--team requires Managed-only mode without --reset-local-storage.',
    );
  }
  const hostname = normalizeManagedLocalHostname(options.hostname);
  assertServeHostnameSyntax(hostname);
  const approvalMode = parseManagedLocalApprovalMode(options.approvalMode);
  const dataDirectory = normalizeManagedLocalDataDirectory(
    options.dataDirectory,
  );
  const { tlsCert, tlsKey } = validateManagedLocalTlsOptions(
    options.tlsCert,
    options.tlsKey,
  );
  if (options.team && tlsCert) {
    throw new Error(
      '--team supports loopback HTTP only; do not combine it with --tls-cert/--tls-key.',
    );
  }
  if (options.team && (options.allowOrigins?.length ?? 0) > 0) {
    throw new Error(
      '--allow-origin is not supported with --team; team mode accepts same-origin requests only.',
    );
  }
  const explicitToken = validateExplicitManagedLocalToken(options.token);
  if (options.managedOnly) {
    const entries =
      typeof options.workspace === 'string'
        ? [options.workspace]
        : (options.workspace ?? []);
    if (entries.some((entry) => entry !== entry.trim())) {
      throw new Error(
        '--workspace must not have leading or trailing whitespace.',
      );
    }
    for (const [key, flag] of LEGACY_DAEMON_OPTION_FLAGS) {
      const value = options[key];
      if (value === undefined) continue;
      const reportedFlag =
        key === 'loadAdmission' && value === false
          ? '--no-load-admission'
          : key === 'rateLimit' && value === false
            ? '--no-rate-limit'
            : flag;
      throw new Error(unsupportedManagedOnlyFlagMessage(reportedFlag));
    }
    return {
      hostname,
      approvalMode,
      ...(tlsCert !== undefined ? { tlsCert } : {}),
      ...(tlsKey !== undefined ? { tlsKey } : {}),
      ...(explicitToken !== undefined ? { explicitToken } : {}),
      ...(dataDirectory !== undefined ? { dataDirectory } : {}),
      workspace: normalizeManagedLocalWorkspace(options.workspace, []),
    };
  }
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
    ...(tlsCert !== undefined ? { tlsCert } : {}),
    ...(tlsKey !== undefined ? { tlsKey } : {}),
    ...(explicitToken !== undefined ? { explicitToken } : {}),
    ...(dataDirectory !== undefined ? { dataDirectory } : {}),
    workspace,
  };
}

function assertNoLegacyDaemonArgvForManagedOnly(
  argv: ManagedLocalCliArgv,
): void {
  const hasOpenAILoggingDir = Array.isArray(argv['openai-logging-dir'])
    ? argv['openai-logging-dir'].length > 0
    : argv['openai-logging-dir'] !== undefined;
  if (hasOpenAILoggingDir) {
    throw new Error(unsupportedManagedOnlyFlagMessage('--openai-logging-dir'));
  }
  const optionalLegacyArgvFlags: ReadonlyArray<
    readonly [keyof ManagedLocalCliArgv, string]
  > = [
    ['conversations-dir', '--conversations-dir'],
    ['max-sessions', '--max-sessions'],
    ['max-total-sessions', '--max-total-sessions'],
    ['max-sessions-per-child', '--max-sessions-per-child'],
    ['max-sse-connections', '--max-sse-connections'],
    ['max-journal-events', '--max-journal-events'],
    ['max-journal-bytes', '--max-journal-bytes'],
    ['memory-budget-mb', '--memory-budget-mb'],
    ['initialize-timeout-ms', '--initialize-timeout-ms'],
    ['session-restore-timeout-ms', '--session-restore-timeout-ms'],
    ['session-reap-interval-ms', '--session-reap-interval-ms'],
    ['session-idle-timeout-ms', '--session-idle-timeout-ms'],
    [
      'session-prompt-settled-close-grace-ms',
      '--session-prompt-settled-close-grace-ms',
    ],
    ['writer-idle-timeout-ms', '--writer-idle-timeout-ms'],
    ['channel-idle-timeout-ms', '--channel-idle-timeout-ms'],
    ['idle-acp-reclaim-after-ms', '--idle-acp-reclaim-after-ms'],
    ['prompt-deadline-ms', '--prompt-deadline-ms'],
    ['permission-response-timeout-ms', '--permission-response-timeout-ms'],
    ['mcp-client-budget', '--mcp-client-budget'],
    ['mcp-budget-mode', '--mcp-budget-mode'],
    ['rate-limit-prompt', '--rate-limit-prompt'],
    ['rate-limit-mutation', '--rate-limit-mutation'],
    ['rate-limit-read', '--rate-limit-read'],
    ['rate-limit-window-ms', '--rate-limit-window-ms'],
    ['standby-pool-size', '--standby-pool-size'],
    ['standby-replenish', '--standby-replenish'],
  ];
  for (const [key, flag] of optionalLegacyArgvFlags) {
    if (argv[key] !== undefined) {
      throw new Error(unsupportedManagedOnlyFlagMessage(flag));
    }
  }
  if (argv['standby-only']) {
    throw new Error(unsupportedManagedOnlyFlagMessage('--standby-only'));
  }
  if (argv['rate-limit'] !== undefined) {
    throw new Error(
      unsupportedManagedOnlyFlagMessage(
        argv['rate-limit'] ? '--rate-limit' : '--no-rate-limit',
      ),
    );
  }
  if (argv['load-admission'] !== YARGS_LEGACY_DAEMON_DEFAULTS.loadAdmission) {
    throw new Error(unsupportedManagedOnlyFlagMessage('--no-load-admission'));
  }
  if (
    argv['max-pending-prompts-per-session'] !==
    YARGS_LEGACY_DAEMON_DEFAULTS.maxPendingPromptsPerSession
  ) {
    throw new Error(
      unsupportedManagedOnlyFlagMessage('--max-pending-prompts-per-session'),
    );
  }
  if (argv['max-connections'] !== YARGS_LEGACY_DAEMON_DEFAULTS.maxConnections) {
    throw new Error(unsupportedManagedOnlyFlagMessage('--max-connections'));
  }
  if (argv['event-ring-size'] !== YARGS_LEGACY_DAEMON_DEFAULTS.eventRingSize) {
    throw new Error(unsupportedManagedOnlyFlagMessage('--event-ring-size'));
  }
  if (
    argv['event-ring-max-bytes'] !==
    YARGS_LEGACY_DAEMON_DEFAULTS.eventRingMaxBytes
  ) {
    throw new Error(
      unsupportedManagedOnlyFlagMessage('--event-ring-max-bytes'),
    );
  }
  if (
    argv['compacted-replay-max-bytes'] !==
    YARGS_LEGACY_DAEMON_DEFAULTS.compactedReplayMaxBytes
  ) {
    throw new Error(
      unsupportedManagedOnlyFlagMessage('--compacted-replay-max-bytes'),
    );
  }
  if (
    argv['memory-pressure-mode'] !== undefined &&
    argv['memory-pressure-mode'] !==
      YARGS_LEGACY_DAEMON_DEFAULTS.memoryPressureMode
  ) {
    throw new Error(
      unsupportedManagedOnlyFlagMessage('--memory-pressure-mode'),
    );
  }
  if (
    argv['child-heap-mode'] !== undefined &&
    argv['child-heap-mode'] !== YARGS_LEGACY_DAEMON_DEFAULTS.childHeapMode
  ) {
    throw new Error(unsupportedManagedOnlyFlagMessage('--child-heap-mode'));
  }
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
  const channelSelection = normalizeServeChannelSelection(argv.channel);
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
    ['--managed-db-url', argv['managed-db-url']],
    ['--managed-db-username', argv['managed-db-username']],
    ['--managed-db-password', argv['managed-db-password']],
    ['--managed-db-password-file', argv['managed-db-password-file']],
  ] as const) {
    if (Array.isArray(value)) {
      throw new Error(`pass ${flag} once.`);
    }
  }

  const approvalMode = parseManagedLocalApprovalMode(
    argv['managed-approval-mode'],
  );

  if (argv['managed-only'] === true || argv.team) {
    assertNoLegacyDaemonArgvForManagedOnly(argv);
    const managedOnlyOptions: ManagedLocalServeOptions = {
      port: argv.port,
      hostname: argv.hostname,
      managedOnly: true,
      ...(argv.team ? { team: true } : {}),
      ...(argv.workspace !== undefined ? { workspace: argv.workspace } : {}),
      ...(argv['reset-local-storage'] === true
        ? { resetLocalStorage: true }
        : {}),
      approvalMode,
      ...(argv['managed-data-dir'] !== undefined
        ? { dataDirectory: argv['managed-data-dir'] }
        : {}),
      ...(argv['managed-db-url'] !== undefined
        ? { databaseUrl: argv['managed-db-url'] }
        : {}),
      ...(argv['managed-db-username'] !== undefined
        ? { databaseUsername: argv['managed-db-username'] }
        : {}),
      ...(argv['managed-db-password'] !== undefined
        ? { databasePassword: argv['managed-db-password'] }
        : {}),
      ...(argv['managed-db-password-file'] !== undefined
        ? { databasePasswordFile: argv['managed-db-password-file'] }
        : {}),
      ...(argv.token !== undefined ? { token: argv.token } : {}),
      ...(argv['tls-cert'] !== undefined ? { tlsCert: argv['tls-cert'] } : {}),
      ...(argv['tls-key'] !== undefined ? { tlsKey: argv['tls-key'] } : {}),
      ...(argv['allow-origin'] && argv['allow-origin'].length > 0
        ? { allowOrigins: argv['allow-origin'] }
        : {}),
      ...(argv['token-qr'] !== undefined ? { tokenQr: argv['token-qr'] } : {}),
      ...(channelSelection !== undefined ? { channelSelection } : {}),
    };
    const validated = validateManagedLocalFrontDoorConfig(managedOnlyOptions);
    return {
      ...managedOnlyOptions,
      hostname: validated.hostname,
      approvalMode: validated.approvalMode,
      ...(validated.tlsCert !== undefined
        ? { tlsCert: validated.tlsCert }
        : {}),
      ...(validated.tlsKey !== undefined ? { tlsKey: validated.tlsKey } : {}),
      ...(validated.explicitToken !== undefined
        ? { token: validated.explicitToken }
        : {}),
      ...(validated.dataDirectory !== undefined
        ? { dataDirectory: validated.dataDirectory }
        : {}),
    };
  }

  if (argv['standby-only']) {
    throw new Error(unsupportedFlagMessage('--standby-only'));
  }
  if (argv['standby-pool-size'] !== undefined) {
    throw new Error(unsupportedFlagMessage('--standby-pool-size'));
  }
  if (argv['standby-replenish'] !== undefined) {
    throw new Error(unsupportedFlagMessage('--standby-replenish'));
  }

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
    ...(argv['reset-local-storage'] === true
      ? { resetLocalStorage: true }
      : {}),
    approvalMode,
    ...(argv['managed-data-dir'] !== undefined
      ? { dataDirectory: argv['managed-data-dir'] }
      : {}),
    ...(argv['managed-db-url'] !== undefined
      ? { databaseUrl: argv['managed-db-url'] }
      : {}),
    ...(argv['managed-db-username'] !== undefined
      ? { databaseUsername: argv['managed-db-username'] }
      : {}),
    ...(argv['managed-db-password'] !== undefined
      ? { databasePassword: argv['managed-db-password'] }
      : {}),
    ...(argv['managed-db-password-file'] !== undefined
      ? { databasePasswordFile: argv['managed-db-password-file'] }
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
    ...(argv['unattached-permission-timeout-ms'] !== undefined
      ? {
          unattachedPermissionTimeoutMs:
            argv['unattached-permission-timeout-ms'],
        }
      : {}),
    ...(rateLimit ? { rateLimit: true } : {}),
    ...(rateLimitPrompt !== undefined ? { rateLimitPrompt } : {}),
    ...(rateLimitMutation !== undefined ? { rateLimitMutation } : {}),
    ...(rateLimitRead !== undefined ? { rateLimitRead } : {}),
    ...(rateLimitWindowMs !== undefined ? { rateLimitWindowMs } : {}),
    ...(channelSelection !== undefined ? { channelSelection } : {}),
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
  'unattachedPermissionTimeoutMs',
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
