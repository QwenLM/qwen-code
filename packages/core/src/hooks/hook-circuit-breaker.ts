/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getHookKey,
  HookEventName,
  HookType,
  onFailureNoEffectReason,
  type CommandHookConfig,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';

const debugLogger = createDebugLogger('HOOK_CIRCUIT_BREAKER');

export const DEFAULT_HOOK_FAILURE_THRESHOLD = 3;

export type HookMuteReason = 'missing' | 'consecutiveFailures';

export interface HookMuteState {
  key: string;
  reason: HookMuteReason;
  failureCount: number;
  lastError?: string;
  mutedAt: number;
  message: string;
}

const HOOK_EVENT_VALUES = new Set<string>(Object.values(HookEventName));

/**
 * Events outside `ON_FAILURE_BLOCKING_EVENTS` (which `onFailureNoEffectReason`
 * excludes only because turning operational errors into blocks would loop)
 * whose deliberate `exit 2` / `decision: "block"` output is still consumed as a
 * blocking decision by `hookAggregator`, `hookRunner`, `todoWrite`, or
 * `toolHookTriggers`.
 */
const EXTRA_BLOCKING_DECISION_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.Stop,
  HookEventName.SubagentStop,
  HookEventName.PostToolUseFailure,
  HookEventName.TodoCompleted,
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const SHELL_BUILTINS = new Set([
  ':',
  '.',
  '[',
  'alias',
  'bg',
  'break',
  'builtin',
  'cd',
  'command',
  'continue',
  'declare',
  'echo',
  'eval',
  'exec',
  'exit',
  'export',
  'false',
  'fg',
  'for',
  'hash',
  'if',
  'jobs',
  'kill',
  'let',
  'local',
  'printf',
  'pwd',
  'read',
  'readonly',
  'return',
  'set',
  'shift',
  'source',
  'test',
  'times',
  'trap',
  'true',
  'type',
  'typeset',
  'ulimit',
  'umask',
  'unalias',
  'unset',
  'wait',
  'while',
]);

/**
 * Event-scoped circuit-breaker key. Combines `eventName` with the hook's full
 * execution identity (`getHookKey`, which includes `if` and `onFailure`) so a
 * failure on one event or variant never mutes another.
 */
export function getCircuitBreakerKey(
  config: HookConfig,
  eventName: HookEventName,
): string {
  return `${eventName}:${getHookKey(config, eventName)}`;
}

function eventNameFromKey(key: string): HookEventName | undefined {
  const colon = key.indexOf(':');
  if (colon === -1) return undefined;
  const prefix = key.slice(0, colon);
  return HOOK_EVENT_VALUES.has(prefix) ? (prefix as HookEventName) : undefined;
}

function isEnoent(result: HookExecutionResult): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function firstShellCommandToken(command: string): string | undefined {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else if (
        ch === '\\' &&
        quote === '"' &&
        i + 1 < command.length &&
        process.platform !== 'win32'
      ) {
        current += command[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length && process.platform !== 'win32') {
      current += command[++i];
      continue;
    }
    if (
      /\s/.test(ch) ||
      ch === ';' ||
      ch === '|' ||
      ch === '&' ||
      ch === '\n'
    ) {
      if (current.length > 0) {
        tokens.push(current);
        if (!ENV_ASSIGNMENT_RE.test(current)) {
          return current;
        }
        current = '';
      }
      if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
        break;
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0 && !ENV_ASSIGNMENT_RE.test(current)) {
    return current;
  }
  return tokens.find((token) => !ENV_ASSIGNMENT_RE.test(token));
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function commandTokenResolves(token: string): boolean {
  if (!token) return true;
  if (SHELL_BUILTINS.has(token)) return true;
  if (token.includes('$') || token.includes('`')) return true;
  if (path.isAbsolute(token) || path.win32.isAbsolute(token)) {
    return isExistingFile(token);
  }
  if (token.includes('/') || token.includes('\\')) {
    // Relative path depends on the hook's working directory; treat as
    // resolvable rather than assuming the hook path itself is broken.
    return true;
  }
  const pathEnv = process.env['PATH'] ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(
        dir,
        ext && !token.toLowerCase().endsWith(ext.toLowerCase())
          ? `${token}${ext}`
          : token,
      );
      if (isExistingFile(candidate)) {
        return true;
      }
    }
  }
  return false;
}

function isOwnCommandMissingOn127(
  config: HookConfig,
  result: HookExecutionResult,
): boolean {
  if (result.exitCode !== 127 || config.type !== HookType.Command) {
    return false;
  }
  const cmdConfig = config as CommandHookConfig;
  // Exec-form hooks fail with spawn ENOENT when their own binary is missing;
  // exit 127 means the binary launched and returned 127 itself.
  if (Array.isArray(cmdConfig.args)) {
    return false;
  }
  const token = firstShellCommandToken(cmdConfig.command);
  if (!token) {
    return false;
  }
  return !commandTokenResolves(token);
}

function isDeterministicMissing(
  config: HookConfig,
  result: HookExecutionResult,
): boolean {
  return isEnoent(result) || isOwnCommandMissingOn127(config, result);
}

function isAsyncCommandHook(config: HookConfig): boolean {
  return config.type === HookType.Command && config.async === true;
}

function isOperationalFailure(
  config: HookConfig,
  result: HookExecutionResult,
): boolean {
  if (result.outcome === 'cancelled') {
    return false;
  }
  // Synchronous blocking outcomes (exit 2 / HTTP deny) are deliberate policy
  // decisions, never operational failures. Async hooks cannot block, so an
  // async hook exiting 2 is still a broken hook and counts as a failure.
  if (result.outcome === 'blocking') {
    return isAsyncCommandHook(config);
  }
  if (result.outcome === 'non_blocking_error' || result.outcome === 'timeout') {
    return true;
  }
  return !result.success;
}

function formatMuteMessage(
  reason: HookMuteReason,
  failureCount: number,
  result: HookExecutionResult,
  lastError?: string,
): string {
  const detail = lastError ? ` Last error: ${lastError}` : '';
  if (reason === 'missing') {
    const cause = isEnoent(result)
      ? 'executable not found (ENOENT)'
      : 'hook command not found (exit 127)';
    return (
      `Hook auto-muted for this session: ${cause}. ` +
      `Fix the path, then reload hooks (for example via /hooks) to retry.${detail}`
    );
  }
  if (result.exitCode === 127) {
    return (
      `Hook auto-muted for this session after ${failureCount} consecutive failures ` +
      `(exit 127: a command invoked by the hook was not found). ` +
      `Reload hooks (for example via /hooks) to retry.${detail}`
    );
  }
  return (
    `Hook auto-muted for this session after ${failureCount} consecutive failures. ` +
    `Reload hooks (for example via /hooks) to retry.${detail}`
  );
}

/**
 * Session-scoped circuit breaker that auto-mutes persistently failing
 * non-blocking command/HTTP hooks.
 *
 * Fail-closed invariants:
 * - Hooks with `onFailure: 'block'` are NEVER eligible on any event.
 * - Synchronous command/HTTP hooks on any blocking-capable event (every event
 *   accepted by `onFailureNoEffectReason` plus `Stop`, `SubagentStop`,
 *   `PostToolUseFailure`, and `TodoCompleted`) are NEVER eligible, even without
 *   `onFailure: 'block'`. Async hooks cannot block and remain eligible on every
 *   event.
 * - Any hook that has produced a synchronous blocking decision is immune for
 *   the session until explicit reset.
 * - Function and prompt hooks are NEVER eligible.
 */
export class HookCircuitBreaker {
  private readonly threshold: number;
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly muted = new Map<string, HookMuteState>();
  private readonly blockingKeys = new Set<string>();

  constructor(threshold = DEFAULT_HOOK_FAILURE_THRESHOLD) {
    this.threshold = Math.max(1, threshold);
  }

  isEligible(config: HookConfig, eventName?: HookEventName): boolean {
    if (config.type !== HookType.Command && config.type !== HookType.Http) {
      return false;
    }
    if (config.onFailure === 'block') {
      return false;
    }
    if (!isAsyncCommandHook(config) && eventName !== undefined) {
      if (
        onFailureNoEffectReason(
          { ...config, onFailure: 'block' },
          eventName,
        ) === undefined ||
        EXTRA_BLOCKING_DECISION_EVENTS.has(eventName)
      ) {
        return false;
      }
    }
    return true;
  }

  isMuted(
    key: string,
    config?: HookConfig,
    eventName?: HookEventName,
  ): boolean {
    const resolvedEvent = eventName ?? eventNameFromKey(key);
    if (config && !this.isEligible(config, resolvedEvent)) {
      return false;
    }
    if (this.blockingKeys.has(key)) {
      return false;
    }
    return this.muted.has(key);
  }

  getMuteState(
    key: string,
    config?: HookConfig,
    eventName?: HookEventName,
  ): HookMuteState | undefined {
    const resolvedEvent = eventName ?? eventNameFromKey(key);
    if (config && !this.isEligible(config, resolvedEvent)) {
      return undefined;
    }
    if (this.blockingKeys.has(key)) {
      return undefined;
    }
    return this.muted.get(key);
  }

  getMutedStates(): HookMuteState[] {
    return Array.from(this.muted.values());
  }

  recordSuccess(key: string): void {
    this.consecutiveFailures.delete(key);
  }

  /**
   * Classify a completed execution by outcome so HTTP hooks (whose runner sets
   * `success: true` even on `non_blocking_error` and `timeout`) are tracked
   * accurately while cancellations stay neutral.
   */
  recordOutcome(
    key: string,
    config: HookConfig,
    result: HookExecutionResult,
  ): void {
    if (result.outcome === 'cancelled') {
      return;
    }
    if (result.outcome === 'blocking' && !isAsyncCommandHook(config)) {
      this.blockingKeys.add(key);
      this.muted.delete(key);
      this.recordSuccess(key);
      return;
    }
    if (isOperationalFailure(config, result)) {
      this.recordFailure(key, config, result);
    } else if (result.success) {
      this.recordSuccess(key);
    }
  }

  recordFailure(
    key: string,
    config: HookConfig,
    result: HookExecutionResult,
  ): void {
    const resolvedEvent = result.eventName ?? eventNameFromKey(key);
    if (!this.isEligible(config, resolvedEvent)) {
      return;
    }
    if (this.blockingKeys.has(key)) {
      return;
    }
    if (!isOperationalFailure(config, result)) {
      return;
    }
    if (this.muted.has(key)) {
      return;
    }

    const nextCount = (this.consecutiveFailures.get(key) ?? 0) + 1;
    this.consecutiveFailures.set(key, nextCount);

    const missing = isDeterministicMissing(config, result);
    if (!missing && nextCount < this.threshold) {
      return;
    }

    const reason: HookMuteReason = missing ? 'missing' : 'consecutiveFailures';
    const lastError =
      result.error?.message ||
      (result.exitCode !== undefined
        ? `exit code ${result.exitCode}`
        : undefined);
    const state: HookMuteState = {
      key,
      reason,
      failureCount: nextCount,
      lastError,
      mutedAt: Date.now(),
      message: formatMuteMessage(reason, nextCount, result, lastError),
    };
    this.muted.set(key, state);
    const label = config.name || 'unnamed hook';
    debugLogger.warn(`Auto-muted hook (${label}): ${state.message}`);
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.consecutiveFailures.clear();
      this.muted.clear();
      this.blockingKeys.clear();
      return;
    }
    this.consecutiveFailures.delete(key);
    this.muted.delete(key);
    this.blockingKeys.delete(key);
  }
}
