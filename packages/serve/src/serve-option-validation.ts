/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';
import {
  canonicalizeWorkspace,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import {
  isValidMemoryBudgetMb,
  memoryBudgetRangeError,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { resolveMaxSessionsPerChild } from '@qwen-code/acp-bridge/channelSharding';
import { resolveMaxDetachedRetainedSessions } from '@qwen-code/acp-bridge/sessionAttachTuning';
import { normalizeMaxRingBytes } from '@qwen-code/acp-bridge/eventBus';
import {
  normalizeCompactedReplayMaxBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
} from '@qwen-code/acp-bridge/replayWindowLimits';
import { resolveSessionRestoreTimeoutMs } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { isContainedRelative } from '@qwen-code/settings/utils/path-containment.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import type { StandbyReplenishMode } from './types.js';

const STANDBY_REPLENISH_MODES: ReadonlySet<string> = new Set([
  'idle',
  'always',
  'never',
]);

const MAX_EVENT_RING_SIZE = 1_000_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface ServeRateLimitOptionValues {
  rateLimitPrompt?: number;
  rateLimitMutation?: number;
  rateLimitRead?: number;
  rateLimitWindowMs?: number;
}

export interface ServeRateLimitOptionInput extends ServeRateLimitOptionValues {
  rateLimit?: boolean;
  env: Readonly<Record<string, string | undefined>>;
}

export interface ResolvedServeRateLimitOptions
  extends ServeRateLimitOptionValues {
  rateLimit: boolean;
}

export interface ServeTuningOptions {
  maxSessions?: number;
  maxTotalSessions?: number;
  maxConnections?: number;
  maxSseConnections?: number;
  eventRingSize?: number;
  eventRingMaxBytes?: number;
  compactedReplayMaxBytes?: number;
  maxJournalEvents?: number;
  maxJournalBytes?: number;
  promptDeadlineMs?: number;
  writerIdleTimeoutMs?: number;
  channelIdleTimeoutMs?: number;
  idleAcpReclaimAfterMs?: number;
  initializeTimeoutMs?: number;
  sessionRestoreTimeoutMs?: number;
  sessionReapIntervalMs?: number;
  sessionIdleTimeoutMs?: number;
  sessionPromptSettledCloseGraceMs?: number;
  maxDetachedRetainedSessions?: number;
  maxSessionsPerChild?: number;
  permissionResponseTimeoutMs?: number;
  standbyPoolSize?: number;
  standbyReplenish?: StandbyReplenishMode;
}

function parsePositiveIntegerEnvValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

function isPositiveIntegerMs(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value > 0;
}

function isNonNegativeIntegerOrInfinity(value: number): boolean {
  return (
    value === Number.POSITIVE_INFINITY ||
    (Number.isFinite(value) && Number.isInteger(value) && value >= 0)
  );
}

function isNonNegativeIntegerMs(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function assertTimerDelayInRange(name: string, value: number): void {
  if (value > MAX_TIMER_DELAY_MS) {
    throw new TypeError(
      `Invalid ${name}: ${value}. Exceeds maximum JS timer delay of ` +
        `${MAX_TIMER_DELAY_MS} ms (~24.8 days); Node would silently ` +
        `compress longer delays to 1ms.`,
    );
  }
}

export function resolveServeRateLimitOptions(
  input: ServeRateLimitOptionInput,
): ResolvedServeRateLimitOptions {
  const rateLimit =
    input.rateLimit ??
    (input.env['QWEN_SERVE_RATE_LIMIT'] === '1' ||
      input.env['QWEN_SERVE_RATE_LIMIT'] === 'true');
  if (!rateLimit) return { rateLimit: false };
  const envInt = (key: string): number | undefined => {
    const raw = input.env[key];
    if (raw === undefined || raw === '') return undefined;
    return parsePositiveIntegerEnvValue(raw);
  };
  const rateLimitPrompt =
    input.rateLimitPrompt ?? envInt('QWEN_SERVE_RATE_LIMIT_PROMPT');
  const rateLimitMutation =
    input.rateLimitMutation ?? envInt('QWEN_SERVE_RATE_LIMIT_MUTATION');
  const rateLimitRead =
    input.rateLimitRead ?? envInt('QWEN_SERVE_RATE_LIMIT_READ');
  const rateLimitWindowMs =
    input.rateLimitWindowMs ?? envInt('QWEN_SERVE_RATE_LIMIT_WINDOW_MS');
  assertServeRateLimitValues({
    rateLimitPrompt,
    rateLimitMutation,
    rateLimitRead,
    rateLimitWindowMs,
  });
  return {
    rateLimit: true,
    ...(rateLimitPrompt !== undefined ? { rateLimitPrompt } : {}),
    ...(rateLimitMutation !== undefined ? { rateLimitMutation } : {}),
    ...(rateLimitRead !== undefined ? { rateLimitRead } : {}),
    ...(rateLimitWindowMs !== undefined ? { rateLimitWindowMs } : {}),
  };
}

export function assertServeRateLimitValues(
  values: ServeRateLimitOptionValues,
): void {
  for (const [name, value] of [
    ['--rate-limit-prompt', values.rateLimitPrompt],
    ['--rate-limit-mutation', values.rateLimitMutation],
    ['--rate-limit-read', values.rateLimitRead],
  ] as const) {
    if (
      value !== undefined &&
      (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0)
    ) {
      throw new Error(`${name} must be a positive integer.`);
    }
  }
  if (
    values.rateLimitWindowMs !== undefined &&
    (!Number.isFinite(values.rateLimitWindowMs) ||
      !Number.isInteger(values.rateLimitWindowMs) ||
      values.rateLimitWindowMs < 1000)
  ) {
    throw new Error('--rate-limit-window-ms must be an integer >= 1000.');
  }
}

export function validateServeStandbyOptions(
  standbyPoolSize: number | undefined,
  standbyReplenish: unknown,
): void {
  if (standbyPoolSize !== undefined) {
    if (
      !Number.isFinite(standbyPoolSize) ||
      !Number.isInteger(standbyPoolSize) ||
      standbyPoolSize <= 0
    ) {
      throw new Error('--standby-pool-size must be a positive integer.');
    }
    if (standbyPoolSize !== 1) {
      throw new Error('--standby-pool-size currently supports only 1.');
    }
  }
  if (
    standbyReplenish !== undefined &&
    (typeof standbyReplenish !== 'string' ||
      !STANDBY_REPLENISH_MODES.has(standbyReplenish))
  ) {
    throw new Error(
      '--standby-replenish must be one of "idle", "always", or "never".',
    );
  }
}

export function validateServeMcpOptions(
  mcpClientBudget: number | undefined,
  mcpBudgetMode: 'enforce' | 'warn' | 'off' | undefined,
): void {
  if (mcpClientBudget !== undefined) {
    if (
      !Number.isFinite(mcpClientBudget) ||
      !Number.isInteger(mcpClientBudget) ||
      mcpClientBudget <= 0
    ) {
      throw new Error('--mcp-client-budget must be a positive integer.');
    }
  }
  if (mcpBudgetMode === 'enforce' && mcpClientBudget === undefined) {
    throw new Error(
      '--mcp-budget-mode=enforce requires --mcp-client-budget=N.',
    );
  }
}

export function validateServeMaxPendingPromptsPerSession(
  value: number | undefined,
): void {
  if (
    value !== undefined &&
    value !== Number.POSITIVE_INFINITY &&
    (!Number.isFinite(value) || !Number.isInteger(value) || value < 0)
  ) {
    throw new Error(
      '--max-pending-prompts-per-session must be a non-negative integer (0 / Infinity = unlimited).',
    );
  }
}

export function validateServeMemoryBudget(
  memoryBudgetMb: number | undefined,
): void {
  if (memoryBudgetMb !== undefined && !isValidMemoryBudgetMb(memoryBudgetMb)) {
    // The managed handler catch prepends `qwen serve: `; strip the helper's own
    // prefix so the operator sees it exactly once (normal serve writes the
    // helper raw and keeps its prefix).
    throw new Error(memoryBudgetRangeError().replace(/^qwen serve: /u, ''));
  }
}

export function assertServeHostnameNotPortSyntax(hostname: string): void {
  if (!hostname.startsWith('[') && hostname.split(':').length === 2) {
    const [host, port] = hostname.split(':');
    throw new Error(
      `Invalid --hostname "${hostname}": looks like a "host:port" ` +
        `combination. Use --port for the port, e.g. ` +
        `"--hostname ${host} --port ${port}".`,
    );
  }
}

export function normalizeServeListenHostname(hostname: string): string {
  if (!hostname.startsWith('[')) return hostname;
  const inner = hostname.slice(1, -1);
  if (!hostname.endsWith(']') || inner.length === 0 || inner.includes(']')) {
    throw new Error(
      `Invalid --hostname "${hostname}": brackets indicate an ` +
        `IPv6 literal but the value isn't a clean [addr] form. Pass the ` +
        `address without a trailing :port (use --port for that), e.g. ` +
        `"--hostname [::1] --port 4170".`,
    );
  }
  return inner;
}

export function assertServeHostnameSyntax(hostname: string): void {
  assertServeHostnameNotPortSyntax(hostname);
  normalizeServeListenHostname(hostname);
}

export function validateServeConnectionCaps(
  options: Pick<ServeTuningOptions, 'maxConnections' | 'maxSseConnections'>,
): void {
  if (
    options.maxConnections !== undefined &&
    (Number.isNaN(options.maxConnections) || options.maxConnections < 0)
  ) {
    throw new TypeError(
      `Invalid maxConnections: ${options.maxConnections}. Must be >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  }
  if (
    options.maxSseConnections !== undefined &&
    (Number.isNaN(options.maxSseConnections) || options.maxSseConnections < 0)
  ) {
    throw new TypeError(
      `Invalid maxSseConnections: ${options.maxSseConnections}. Must be >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  }
}

export function validateServeTuningBounds(options: ServeTuningOptions): void {
  // The env path is already validated inside parseDeadlineEnv; boot-loud on
  // explicit options so a bad timeout cannot silently disable the cap.
  if (options.promptDeadlineMs !== undefined) {
    if (!isPositiveIntegerMs(options.promptDeadlineMs)) {
      throw new TypeError(
        `Invalid promptDeadlineMs: ${options.promptDeadlineMs}. Must be a positive integer (milliseconds).`,
      );
    }
    assertTimerDelayInRange('promptDeadlineMs', options.promptDeadlineMs);
  }
  for (const [name, value] of [
    ['maxSessions', options.maxSessions],
    ['maxTotalSessions', options.maxTotalSessions],
  ] as const) {
    if (value !== undefined && !isNonNegativeIntegerOrInfinity(value)) {
      throw new TypeError(
        `Invalid ${name}: ${value}. Must be a non-negative integer ` +
          `(0 / Infinity = unlimited).`,
      );
    }
  }
  if (options.eventRingSize !== undefined) {
    if (
      !Number.isInteger(options.eventRingSize) ||
      options.eventRingSize < 1 ||
      options.eventRingSize > MAX_EVENT_RING_SIZE
    ) {
      throw new TypeError(
        `Invalid eventRingSize: ${options.eventRingSize}. ` +
          `Must be a positive integer in [1, ${MAX_EVENT_RING_SIZE}].`,
      );
    }
  }
  if (options.eventRingMaxBytes !== undefined) {
    normalizeMaxRingBytes(options.eventRingMaxBytes);
  }
  if (options.compactedReplayMaxBytes !== undefined) {
    normalizeCompactedReplayMaxBytes(options.compactedReplayMaxBytes);
  }
  if (options.maxJournalEvents !== undefined) {
    normalizeMaxJournalEvents(options.maxJournalEvents);
  }
  if (options.maxJournalBytes !== undefined) {
    normalizeMaxJournalBytes(options.maxJournalBytes);
  }
  if (options.writerIdleTimeoutMs !== undefined) {
    if (!isPositiveIntegerMs(options.writerIdleTimeoutMs)) {
      throw new TypeError(
        `Invalid writerIdleTimeoutMs: ${options.writerIdleTimeoutMs}. Must be a positive integer (milliseconds).`,
      );
    }
  }
  if (options.channelIdleTimeoutMs !== undefined) {
    if (
      !Number.isFinite(options.channelIdleTimeoutMs) ||
      !Number.isInteger(options.channelIdleTimeoutMs) ||
      options.channelIdleTimeoutMs < 0
    ) {
      throw new TypeError(
        `Invalid channelIdleTimeoutMs: ${options.channelIdleTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = immediate kill).`,
      );
    }
  }
  if (options.idleAcpReclaimAfterMs !== undefined) {
    if (!isNonNegativeIntegerMs(options.idleAcpReclaimAfterMs)) {
      throw new TypeError(
        `Invalid idleAcpReclaimAfterMs: ${options.idleAcpReclaimAfterMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (options.sessionReapIntervalMs !== undefined) {
    if (!isNonNegativeIntegerMs(options.sessionReapIntervalMs)) {
      throw new TypeError(
        `Invalid sessionReapIntervalMs: ${options.sessionReapIntervalMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (options.sessionIdleTimeoutMs !== undefined) {
    if (!isNonNegativeIntegerMs(options.sessionIdleTimeoutMs)) {
      throw new TypeError(
        `Invalid sessionIdleTimeoutMs: ${options.sessionIdleTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (options.sessionPromptSettledCloseGraceMs !== undefined) {
    if (!isNonNegativeIntegerMs(options.sessionPromptSettledCloseGraceMs)) {
      throw new TypeError(
        `Invalid sessionPromptSettledCloseGraceMs: ${options.sessionPromptSettledCloseGraceMs}. Must be a non-negative integer (milliseconds, 0 = disabled).`,
      );
    }
  }
  if (options.maxDetachedRetainedSessions !== undefined) {
    resolveMaxDetachedRetainedSessions(options.maxDetachedRetainedSessions);
  }
  if (options.maxSessionsPerChild !== undefined) {
    resolveMaxSessionsPerChild(options.maxSessionsPerChild);
  }
  if (options.initializeTimeoutMs !== undefined) {
    if (!isPositiveIntegerMs(options.initializeTimeoutMs)) {
      throw new TypeError(
        `Invalid initializeTimeoutMs: ${options.initializeTimeoutMs}. Must be a positive integer (milliseconds).`,
      );
    }
    assertTimerDelayInRange('initializeTimeoutMs', options.initializeTimeoutMs);
  }
  resolveSessionRestoreTimeoutMs(options);
  // Validate embedded callers too: the bridge treats non-finite / negative
  // values as the disabled sentinel. Out-of-range values are clamped by the
  // bridge.
  if (options.permissionResponseTimeoutMs !== undefined) {
    if (
      !Number.isFinite(options.permissionResponseTimeoutMs) ||
      !Number.isInteger(options.permissionResponseTimeoutMs) ||
      options.permissionResponseTimeoutMs < 0
    ) {
      throw new TypeError(
        `Invalid permissionResponseTimeoutMs: ${options.permissionResponseTimeoutMs}. Must be a non-negative integer (milliseconds, 0 = disabled / wait forever).`,
      );
    }
  }
  validateServeStandbyOptions(
    options.standbyPoolSize,
    options.standbyReplenish,
  );
}

export type WorkspaceConflict =
  | { kind: 'duplicate'; workspace: string }
  | { kind: 'nested'; parent: string; child: string };

// Callers must canonicalize paths first (e.g. via realpath) so symlink aliases
// resolve to one physical directory before duplicate/nesting checks.
export function findWorkspaceConflict(
  canonicalWorkspaces: readonly string[],
): WorkspaceConflict | undefined {
  const seenCanonicalWorkspaces = new Set<string>();
  for (const workspace of canonicalWorkspaces) {
    if (seenCanonicalWorkspaces.has(workspace)) {
      return { kind: 'duplicate', workspace };
    }
    seenCanonicalWorkspaces.add(workspace);
  }
  for (let i = 0; i < canonicalWorkspaces.length; i++) {
    for (let j = i + 1; j < canonicalWorkspaces.length; j++) {
      const first = canonicalWorkspaces[i]!;
      const second = canonicalWorkspaces[j]!;
      const firstRel = path.relative(first, second);
      const secondRel = path.relative(second, first);
      if (isContainedRelative(firstRel)) {
        return { kind: 'nested', parent: first, child: second };
      }
      if (isContainedRelative(secondRel)) {
        return { kind: 'nested', parent: second, child: first };
      }
    }
  }
  return undefined;
}

export function validateDistinctNonNestedWorkspaces(
  canonicalWorkspaces: readonly string[],
): void {
  const conflict = findWorkspaceConflict(canonicalWorkspaces);
  if (!conflict) return;
  if (conflict.kind === 'duplicate') {
    throw new Error(
      `Duplicate --workspace value resolves to ${JSON.stringify(conflict.workspace)}.`,
    );
  }
  throw new Error(
    `Nested --workspace values are not supported: ` +
      `${JSON.stringify(conflict.child)} is inside ${JSON.stringify(conflict.parent)}.`,
  );
}

export class WorkspaceDirectoryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceDirectoryUnavailableError';
  }
}

export function validateAndCanonicalizeWorkspaceInput(
  rawWorkspace: string,
): string {
  // #7139: inside a Linux container sandbox a Windows host forwards
  // `--workspace C:\…` in host shape; translate to the bind-mount
  // location BEFORE the absolute-path guard, which would otherwise
  // reject it (`path.isAbsolute('C:\…')` is false on POSIX).
  const workspace = translateAndCheckAbsoluteWorkspacePath(rawWorkspace);
  if (workspace === null) {
    throw new Error(
      `Invalid --workspace "${rawWorkspace}": must be an absolute path.`,
    );
  }
  try {
    const stats = fs.statSync(workspace);
    if (!stats.isDirectory()) {
      throw new WorkspaceDirectoryUnavailableError(
        `Invalid --workspace "${workspace}": exists but is not a directory.`,
      );
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'ENOENT') {
        throw new WorkspaceDirectoryUnavailableError(
          `Invalid --workspace "${workspace}": directory does not exist.`,
        );
      }
      // EACCES / EPERM: the path exists but the current user can't
      // stat it (typical for SIP-protected paths on macOS, root-owned
      // dirs the daemon's user can't traverse, etc.). The raw Node
      // SystemError has the path AND the syscall but no operator-
      // facing breadcrumb that this came from `--workspace`. Wrap
      // both codes so the boot failure points at the flag the
      // operator actually set.
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(
          `Invalid --workspace "${workspace}": permission denied ` +
            `(${String(code)}). The path exists but cannot be stat'd ` +
            `by the current user.`,
        );
      }
    }
    throw err;
  }
  return canonicalizeWorkspace(workspace);
}

export function isMissingOrNotDirectoryWorkspaceError(error: unknown): boolean {
  if (error instanceof WorkspaceDirectoryUnavailableError) return true;
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// Kernel symlink resolution gives up around 40 hops on POSIX and 63 on
// Windows; cap the walker so a crafted chain falls back to the lexical path
// instead of overflowing the stack.
const MAX_SYMLINK_HOPS = 64;

function toRawAbsolutePath(candidate: string): string {
  let absolute = candidate;
  if (!path.isAbsolute(absolute)) {
    const cwd = process.cwd();
    absolute = cwd.endsWith(path.sep)
      ? `${cwd}${absolute}`
      : `${cwd}${path.sep}${absolute}`;
  }
  const root = path.parse(absolute).root;
  let end = absolute.length;
  while (
    end > root.length &&
    (absolute[end - 1] === path.sep ||
      (process.platform === 'win32' && absolute[end - 1] === '/'))
  ) {
    end -= 1;
  }
  return absolute.slice(0, end);
}

function splitPathSegments(target: string): {
  root: string;
  segments: string[];
} {
  const normalized =
    process.platform === 'win32' ? target.replaceAll('/', '\\') : target;
  const { root } = path.parse(normalized);
  return {
    root,
    segments: normalized
      .slice(root.length)
      .split(path.sep)
      .filter((segment) => segment.length > 0),
  };
}

// Walks components in filesystem order so `..` pops whatever the preceding
// symlinks resolved to, and missing components stay lexical so a later `..`
// can still pop them (os.path.realpath(strict=False) semantics).
function resolveCanonicalPathIfPresent(
  absoluteCandidate: string,
): string | undefined {
  const { root, segments } = splitPathSegments(absoluteCandidate);
  let current = root;
  let hops = 0;
  const pending = [...segments].reverse();
  const activeSymlinks = new Set<string>();
  const frames: Array<{ symlink: string; baseHeight: number }> = [];
  while (pending.length > 0) {
    while (
      frames.length > 0 &&
      pending.length === frames[frames.length - 1]!.baseHeight
    ) {
      activeSymlinks.delete(frames.pop()!.symlink);
    }
    const segment = pending.pop()!;
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(next);
    } catch {
      stat = undefined;
    }
    if (stat === undefined) {
      current = next;
      continue;
    }
    if (!stat.isSymbolicLink()) {
      try {
        current = fs.realpathSync.native(next);
      } catch {
        current = next;
      }
      continue;
    }
    if (activeSymlinks.has(next)) {
      return path.join(next, ...[...pending].reverse());
    }
    if (hops >= MAX_SYMLINK_HOPS) return undefined;
    hops += 1;
    let link: string;
    try {
      link = fs.readlinkSync(next);
    } catch {
      current = next;
      continue;
    }
    activeSymlinks.add(next);
    frames.push({ symlink: next, baseHeight: pending.length });
    const parts = splitPathSegments(link);
    if (path.isAbsolute(link)) {
      current = parts.root;
    }
    for (let index = parts.segments.length - 1; index >= 0; index -= 1) {
      pending.push(parts.segments[index]!);
    }
  }
  return current;
}

// Resolves symlinked ancestors of paths that do not exist yet, so an
// unmaterialized reserved root can still be compared with canonical candidates.
export function canonicalizePathIfPresent(candidate: string): string {
  const fallback = path.resolve(candidate);
  const raw = toRawAbsolutePath(candidate);
  try {
    return fs.realpathSync.native(raw);
  } catch {
    // Not fully materialized (or cyclic); resolve the components that exist.
  }
  return resolveCanonicalPathIfPresent(raw) ?? fallback;
}

export function isReservedConversationWorkspacePath(
  candidate: string,
  conversationsRootPath: string,
): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(conversationsRootPath);
  const canonicalCandidate = canonicalizePathIfPresent(candidate);
  const canonicalRoot = canonicalizePathIfPresent(conversationsRootPath);
  // Existing components normalize case via realpath, but a differently-cased
  // unmaterialized tail on a case-insensitive filesystem still misses.
  return (
    resolvedCandidate === resolvedRoot ||
    isWithinRoot(resolvedCandidate, resolvedRoot) ||
    canonicalCandidate === canonicalRoot ||
    isWithinRoot(canonicalCandidate, canonicalRoot)
  );
}

export function createRestartWorkspaceValidator(
  validateWorkspace: (rawWorkspace: string) => string,
  conversationsRootPath: string,
): (rawWorkspace: string) => string {
  return (rawWorkspace) => {
    const canonical = validateWorkspace(rawWorkspace);
    if (isReservedConversationWorkspacePath(canonical, conversationsRootPath)) {
      throw new Error(
        `Workspace ${JSON.stringify(rawWorkspace)} is reserved for Conversations.`,
      );
    }
    return canonical;
  };
}
