/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Watch profile loading, push budget resolution, proactive audit trigger,
// lightweight CI external-noise hints, and context-compression signals for
// `/autofix-pr`. Reads only operator-owned user `settings.json` plus explicit
// environment variable overrides — never PR repository `.qwen/settings.json`.

import { join } from 'node:path';
import stripJsonComments from 'strip-json-comments';
import { getGlobalQwenDirLite } from '../../config/storage-paths-lite.js';
import {
  MAX_INSTRUCTIONS_CHARS,
  MAX_PUSHES,
  readRegularFile,
  type AutofixPrState,
} from './state.js';

export const MIN_MAX_PUSHES = 1;
export const MAX_MAX_PUSHES = 100;

export const DEFAULT_AUTO_COMPRESS_CONTEXT_RATIO = 0.65;
export const MIN_AUTO_COMPRESS_CONTEXT_RATIO = 0.2;
export const MAX_AUTO_COMPRESS_CONTEXT_RATIO = 0.95;

export const MAX_TRUSTED_BOT_REPORT_MARKERS = 32;
export const MIN_TRUSTED_BOT_REPORT_MARKER_CHARS = 4;
export const MAX_TRUSTED_BOT_REPORT_MARKER_CHARS = 200;

const MAX_CI_LOG_SCAN_BYTES = 65_536;

export interface AutofixPrWatchProfileFlags {
  defaultInstructions: boolean;
  auditOnStart: boolean;
  maxPushes: boolean;
  autoCompressContextRatio: boolean;
  trustedBotReportMarkers: boolean;
}

export interface AutofixPrWatchProfile {
  defaultInstructions: string;
  auditOnStart: boolean;
  maxPushes: number;
  autoCompressContextRatio: number;
  trustedBotReportMarkers: string[];
  configured: AutofixPrWatchProfileFlags;
  envOverrides: AutofixPrWatchProfileFlags;
}

export type CiNoiseKind =
  | 'lint_gate_freshness'
  | 'host_load_gate'
  | 'runner_infra';

export interface CiNoiseHint {
  check: string;
  runId: number | null;
  kind: CiNoiseKind;
  recommendation: 'merge_base' | 'rerun_or_wait';
  message: string;
}

export interface AutoCompressSignal {
  threshold: number;
  recommended: boolean;
  contextRatio?: number;
  hint: string;
}

export interface CiFailedSignalEvent {
  type: string;
  check?: string;
  runId?: number | null;
}

export interface CiLogSignalEntry {
  status: string;
  path?: string;
  reason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip control/format characters, collapse whitespace to one line, and
 * silently truncate to `<= MAX_INSTRUCTIONS_CHARS` so default instructions
 * persisted into `state.watch.instructions` always pass `stateDefect` (unlike
 * `schedule.ts` `readInstructions`, which throws on over-length explicit files).
 */
export function sanitizeDefaultInstructions(raw: string): string {
  const cleaned = raw
    .replace(/\p{Cf}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  if (cleaned.length <= MAX_INSTRUCTIONS_CHARS) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > MAX_INSTRUCTIONS_CHARS) break;
    out += ch;
  }
  return out.trimEnd();
}

export function parseBoundedMaxPushes(value: unknown): number | undefined {
  let num: number;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    num = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isInteger(num) || num < MIN_MAX_PUSHES) return undefined;
  return Math.min(num, MAX_MAX_PUSHES);
}

export function parseBoundedContextRatio(value: unknown): number | undefined {
  let num: number;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
      return undefined;
    }
    num = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isFinite(num) || num <= 0 || num >= 1) return undefined;
  const clamped = Math.min(
    MAX_AUTO_COMPRESS_CONTEXT_RATIO,
    Math.max(MIN_AUTO_COMPRESS_CONTEXT_RATIO, num),
  );
  return Math.round(clamped * 1000) / 1000;
}

function parseBooleanFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return undefined;
}

export function sanitizeTrustedBotReportMarkers(value: unknown): string[] {
  let rawItems: unknown[];
  if (Array.isArray(value)) {
    rawItems = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        rawItems = Array.isArray(parsed) ? parsed : [];
      } catch {
        rawItems = trimmed.split(/[\n,]+/);
      }
    } else {
      rawItems = trimmed.split(/[\n,]+/);
    }
  } else {
    return [];
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const marker = item.replace(/[\r\n\p{Cc}\p{Cf}]+/gu, '').trim();
    if (
      marker.length < MIN_TRUSTED_BOT_REPORT_MARKER_CHARS ||
      marker.length > MAX_TRUSTED_BOT_REPORT_MARKER_CHARS
    ) {
      continue;
    }
    const lower = marker.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(marker);
    if (out.length >= MAX_TRUSTED_BOT_REPORT_MARKERS) break;
  }
  return out;
}

export function userWatchProfileSettingsPath(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string {
  return join(getGlobalQwenDirLite(env), 'settings.json');
}

function readUserAutofixPrSettings(
  env: Readonly<NodeJS.ProcessEnv>,
): Record<string, unknown> {
  const settingsPath = userWatchProfileSettingsPath(env);
  let raw: string | null;
  try {
    raw = readRegularFile(settingsPath, { followSymlinks: true });
  } catch {
    return {};
  }
  if (raw === null) return {};
  try {
    const cleaned = stripJsonComments(raw.replace(/^\uFEFF/, ''));
    const parsed: unknown = JSON.parse(cleaned);
    if (!isPlainObject(parsed)) return {};
    const section = parsed['autofixPr'];
    return isPlainObject(section) ? section : {};
  } catch {
    return {};
  }
}

export function loadWatchProfile(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): AutofixPrWatchProfile {
  const fromFile = readUserAutofixPrSettings(env);
  const configured: AutofixPrWatchProfileFlags = {
    defaultInstructions: false,
    auditOnStart: false,
    maxPushes: false,
    autoCompressContextRatio: false,
    trustedBotReportMarkers: false,
  };
  const envOverrides: AutofixPrWatchProfileFlags = {
    defaultInstructions: false,
    auditOnStart: false,
    maxPushes: false,
    autoCompressContextRatio: false,
    trustedBotReportMarkers: false,
  };

  let defaultInstructions = '';
  if (typeof fromFile['defaultInstructions'] === 'string') {
    const sanitized = sanitizeDefaultInstructions(
      fromFile['defaultInstructions'],
    );
    if (sanitized !== '') {
      defaultInstructions = sanitized;
      configured.defaultInstructions = true;
    }
  }
  if (env['QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS'] !== undefined) {
    defaultInstructions = sanitizeDefaultInstructions(
      env['QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS'],
    );
    configured.defaultInstructions = defaultInstructions !== '';
    envOverrides.defaultInstructions = true;
  }

  let auditOnStart = false;
  const fileAudit = parseBooleanFlag(fromFile['auditOnStart']);
  if (fileAudit !== undefined) {
    auditOnStart = fileAudit;
    configured.auditOnStart = true;
  }
  const envAudit = parseBooleanFlag(env['QWEN_AUTOFIX_PR_AUDIT_ON_START']);
  if (envAudit !== undefined) {
    auditOnStart = envAudit;
    configured.auditOnStart = true;
    envOverrides.auditOnStart = true;
  }

  let maxPushes = MAX_PUSHES;
  const fileMaxPushes = parseBoundedMaxPushes(fromFile['maxPushes']);
  if (fileMaxPushes !== undefined) {
    maxPushes = fileMaxPushes;
    configured.maxPushes = true;
  }
  const envMaxPushes = parseBoundedMaxPushes(env['QWEN_AUTOFIX_PR_MAX_PUSHES']);
  if (envMaxPushes !== undefined) {
    maxPushes = envMaxPushes;
    configured.maxPushes = true;
    envOverrides.maxPushes = true;
  }

  let autoCompressContextRatio = DEFAULT_AUTO_COMPRESS_CONTEXT_RATIO;
  const fileRatio = parseBoundedContextRatio(
    fromFile['autoCompressContextRatio'],
  );
  if (fileRatio !== undefined) {
    autoCompressContextRatio = fileRatio;
    configured.autoCompressContextRatio = true;
  }
  const envRatio = parseBoundedContextRatio(
    env['QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO'],
  );
  if (envRatio !== undefined) {
    autoCompressContextRatio = envRatio;
    configured.autoCompressContextRatio = true;
    envOverrides.autoCompressContextRatio = true;
  }

  let trustedBotReportMarkers: string[] = [];
  if (fromFile['trustedBotReportMarkers'] !== undefined) {
    trustedBotReportMarkers = sanitizeTrustedBotReportMarkers(
      fromFile['trustedBotReportMarkers'],
    );
    if (trustedBotReportMarkers.length > 0) {
      configured.trustedBotReportMarkers = true;
    }
  }
  if (env['QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS'] !== undefined) {
    trustedBotReportMarkers = sanitizeTrustedBotReportMarkers(
      env['QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS'],
    );
    configured.trustedBotReportMarkers = trustedBotReportMarkers.length > 0;
    envOverrides.trustedBotReportMarkers = true;
  }

  return {
    defaultInstructions,
    auditOnStart,
    maxPushes,
    autoCompressContextRatio,
    trustedBotReportMarkers,
    configured,
    envOverrides,
  };
}

/**
 * Effective push cap for a watch:
 * `QWEN_AUTOFIX_PR_MAX_PUSHES` > `state.maxPushes` > `settings.json` > 20.
 */
export function resolveEffectiveMaxPushes(
  state?: Pick<AutofixPrState, 'maxPushes'> | null,
  profile: AutofixPrWatchProfile = loadWatchProfile(),
): number {
  if (profile.envOverrides.maxPushes) return profile.maxPushes;
  const fromState = parseBoundedMaxPushes(state?.maxPushes);
  if (fromState !== undefined) return fromState;
  if (profile.configured.maxPushes) return profile.maxPushes;
  return MAX_PUSHES;
}

/**
 * Effective `auditOnStart` flag for a watch:
 * `QWEN_AUTOFIX_PR_AUDIT_ON_START` > `state.auditOnStart` > `settings.json` > false.
 */
export function resolveAuditOnStart(
  state?: Pick<AutofixPrState, 'auditOnStart'> | null,
  profile: AutofixPrWatchProfile = loadWatchProfile(),
): boolean {
  if (profile.envOverrides.auditOnStart) return profile.auditOnStart;
  if (typeof state?.auditOnStart === 'boolean') return state.auditOnStart;
  if (profile.configured.auditOnStart) return profile.auditOnStart;
  return false;
}

/**
 * Whether a round should perform a proactive first-round self-audit because
 * `auditOnStart` is enabled and no external CI failures or comments arrived yet.
 */
export function isProactiveAuditDue(
  state: Pick<
    AutofixPrState,
    | 'auditOnStart'
    | 'pushCount'
    | 'pushedShas'
    | 'summarizedSha'
    | 'handledCommentIds'
    | 'handledChecks'
  >,
  snapshot: { action: string; lagging?: boolean },
  profile: AutofixPrWatchProfile = loadWatchProfile(),
): boolean {
  if (!resolveAuditOnStart(state, profile)) return false;
  if (snapshot.action !== 'wait' || snapshot.lagging) return false;
  return (
    (state.pushCount ?? 0) === 0 &&
    state.pushedShas.length === 0 &&
    state.summarizedSha === undefined &&
    state.handledCommentIds.length === 0 &&
    (state.handledChecks?.length ?? 0) === 0
  );
}

const KNOWN_CI_NOISE_RULES: ReadonlyArray<{
  kind: CiNoiseKind;
  recommendation: CiNoiseHint['recommendation'];
  checkPattern: RegExp;
  logPattern: RegExp;
  message: string;
}> = [
  {
    kind: 'lint_gate_freshness',
    recommendation: 'merge_base',
    checkPattern: /\b(?:check\s+)?lint\s+gate\s+freshness\b/i,
    logPattern: /\b(?:check\s+)?lint\s+gate\s+freshness\b/i,
    message:
      'Known CI noise (Check lint gate freshness): merge the latest base branch first instead of editing PR code.',
  },
  {
    kind: 'host_load_gate',
    recommendation: 'rerun_or_wait',
    checkPattern: /\bhost\s+load\s+gate\b/i,
    logPattern: /\bhost\s+load\s+gate\b/i,
    message:
      'Known CI noise (Host load gate): self-hosted runner load spike, not a PR code regression; rerun or wait to avoid spending push budget.',
  },
  {
    kind: 'runner_infra',
    recommendation: 'rerun_or_wait',
    checkPattern: /$^/,
    logPattern:
      /The self-hosted runner:\s*\S+.*lost communication|No space left on device|runner has received a shutdown signal/i,
    message:
      'Known CI noise (runner infrastructure): transient runner failure, not a PR code regression; rerun instead of pushing.',
  },
];

function readLogText(path: string): string {
  try {
    return readRegularFile(path) ?? '';
  } catch {
    return '';
  }
}

function boundLogScan(text: string): string {
  return text.length > MAX_CI_LOG_SCAN_BYTES
    ? text.slice(-MAX_CI_LOG_SCAN_BYTES)
    : text;
}

function scopeLogToCheck(fullLog: string, checkName: string): string {
  if (fullLog === '') return '';
  const prefix = `${checkName}\t`;
  const lines = fullLog.split('\n');
  let sawAnyJobPrefix = false;
  const matched: string[] = [];
  for (const line of lines) {
    if (line.startsWith(prefix)) {
      sawAnyJobPrefix = true;
      matched.push(line.slice(prefix.length));
    } else if (/^[^\t]{1,200}\t/.test(line)) {
      sawAnyJobPrefix = true;
    }
  }
  // Bound each job's own segment, not the tail of the whole concatenated log.
  if (matched.length > 0) return boundLogScan(matched.join('\n'));
  // If every line belongs to other named jobs in a multi-job ci-log file, do
  // not cross-contaminate this check with another job's failure lines.
  return sawAnyJobPrefix ? '' : boundLogScan(fullLog);
}

export function classifyKnownCiNoise(
  events: readonly CiFailedSignalEvent[],
  ciLogs: Readonly<Record<string, CiLogSignalEntry>> = {},
): CiNoiseHint[] {
  const hints: CiNoiseHint[] = [];
  const seen = new Set<string>();
  const logCache = new Map<string, string>();

  const fullLogFor = (runId: number | null): string => {
    if (runId === null) return '';
    const key = String(runId);
    if (logCache.has(key)) return logCache.get(key)!;
    const entry = ciLogs[key];
    const text =
      entry?.status === 'ok' && typeof entry.path === 'string'
        ? readLogText(entry.path)
        : (entry?.reason ?? '');
    logCache.set(key, text);
    return text;
  };

  for (const event of events) {
    if (event.type !== 'ci_failed' || typeof event.check !== 'string') continue;
    const runId = event.runId ?? null;
    const logText = scopeLogToCheck(fullLogFor(runId), event.check);
    for (const rule of KNOWN_CI_NOISE_RULES) {
      if (
        !rule.checkPattern.test(event.check) &&
        !(logText !== '' && rule.logPattern.test(logText))
      ) {
        continue;
      }
      const dedupKey = `${event.check.toLowerCase()}::${rule.kind}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      hints.push({
        check: event.check,
        runId,
        kind: rule.kind,
        recommendation: rule.recommendation,
        message: rule.message,
      });
    }
  }
  return hints;
}

function parseObservedContextRatio(
  explicit: number | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): number | undefined {
  let num: number | undefined;
  if (typeof explicit === 'number') {
    num = explicit;
  } else if (env['QWEN_AUTOFIX_PR_CONTEXT_RATIO'] !== undefined) {
    const trimmed = env['QWEN_AUTOFIX_PR_CONTEXT_RATIO'].trim();
    if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
      num = Number(trimmed);
    }
  }
  if (num === undefined || !Number.isFinite(num) || num < 0 || num > 1) {
    return undefined;
  }
  return Math.round(num * 1000) / 1000;
}

export function buildAutoCompressSignal(
  profile: AutofixPrWatchProfile = loadWatchProfile(),
  observedContextRatio?: number,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): AutoCompressSignal {
  const threshold = profile.autoCompressContextRatio;
  const thresholdPct = Math.round(threshold * 100);
  const contextRatio = parseObservedContextRatio(observedContextRatio, env);
  const recommended = contextRatio !== undefined && contextRatio >= threshold;
  const hint = recommended
    ? `Context usage (${Math.round(contextRatio * 100)}%) reached the ${thresholdPct}% threshold; run /compress before starting this fix round.`
    : `Run /compress before heavy fix rounds once context usage reaches ${thresholdPct}%.`;
  return {
    threshold,
    recommended,
    ...(contextRatio !== undefined ? { contextRatio } : {}),
    hint,
  };
}
