/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import { openSyncNoFollow } from './no-follow-open.js';
import {
  isGitHubRateLimitMessage,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';
import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  ghHostDispatch,
  isValidGitHubHeadSha,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
} from './github-pr-actions.js';

const GH_AUTOMATION_REPORTS_TIMEOUT_MS = 15_000;
const MAX_REPORT_RULES = 64;
const MAX_RULE_PATTERN_LENGTH = 256;
const MAX_RULE_ID_LENGTH = 64;
const MAX_RULE_NAME_LENGTH = 120;
const MAX_AUTHOR_LOGIN_LENGTH = 64;
const MAX_AUTHOR_FILTERS = 20;
const MAX_STATUS_MAP_ENTRIES = 64;
const MAX_REPORTS = 20;
const MAX_REPORT_NAME_LENGTH = 120;
const MAX_SUMMARY_LENGTH = 500;
const MAX_BODY_EXCERPT_LENGTH = 4000;
const MAX_VERDICT_LENGTH = 64;
const MAX_URL_LENGTH = 512;
const MAX_AUTHOR_LENGTH = 100;
const MAX_FINDING_COUNT = 1_000_000;
const MAX_CONFIG_BYTES = 64 * 1024;
const WORKSPACE_CONFIG_RELATIVE_PATH = '.qwen/pr-automation-reports.json';

const HEAD_SHA_REPORT_RE = /^[0-9a-f]{7,64}$/i;
const RULE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const FINDING_SEVERITIES = [
  'critical',
  'high',
  'medium',
  'low',
  'suggestion',
] as const;

const VALID_VERDICT_STATUSES = [
  'passed',
  'blocked',
  'warning',
  'inconclusive',
  'pending',
] as const;

export type PrAutomationReportSource = 'check_run' | 'bot_comment';

export type PrAutomationReportStatus =
  | 'passed'
  | 'blocked'
  | 'warning'
  | 'inconclusive'
  | 'pending'
  | 'stale';

export type PrAutomationReportVerdictStatus = Exclude<
  PrAutomationReportStatus,
  'stale'
>;

export type PrAutomationFindingSeverity =
  | 'critical'
  | 'high'
  | 'medium'
  | 'low'
  | 'suggestion';

export interface PrAutomationReport {
  id: string;
  name: string;
  source: PrAutomationReportSource;
  status: PrAutomationReportStatus;
  rawStatus?: PrAutomationReportVerdictStatus;
  verdict?: string;
  summary?: string;
  findings?: Partial<Record<PrAutomationFindingSeverity, number>>;
  headSha?: string;
  currentHeadSha?: string;
  isStale: boolean;
  updatedAt?: string;
  url?: string;
  author?: string;
  body?: string;
  sandboxedVerification?: boolean;
}

/**
 * Declarative rule for one automation verdict source. Any repository can
 * configure its own bots without code changes by committing
 * `.qwen/pr-automation-reports.json` containing `{ "rules": [...] }` (or a
 * bare array); workspace rules merge with caller-supplied `rules` by `id`.
 *
 * Example (`source: "bot_comment"`):
 * ```json
 * {
 *   "id": "my-review-bot",
 *   "name": "My Review Bot",
 *   "source": "bot_comment",
 *   "authorLogins": ["my-bot", "github-actions"],
 *   "markerPattern": "<!-- my-bot:report -->",
 *   "verdictPattern": "Verdict:\\s*([a-z-]+)",
 *   "headShaPattern": "Head:\\s*([0-9a-f]{7,40})",
 *   "summaryPattern": "Summary:\\s*(.+)",
 *   "statusMap": { "merge-ready": "passed", "needs-changes": "blocked" }
 * }
 * ```
 *
 * `markerPattern` selects the comment/check text; `verdictPattern`,
 * `headShaPattern`, and `summaryPattern` must contain one capturing group;
 * `statusMap` maps normalized verdict tokens to report statuses. Patterns
 * must be anchored/ReDoS-safe and rules are validated fail-closed.
 *
 * `sandboxedVerification: true` declares that a `bot_comment` rule reports the
 * same signal as the built-in trusted-comment verification parser, so a host
 * showing the structured verdict can hide this rule's card instead of rendering
 * the same verdict twice. The two selectors can pick different comments (the
 * parser prefers a substantive verdict over a newer notice-class round), so
 * matching on comment URL alone is not enough.
 */
export interface PrAutomationReportRule {
  id: string;
  name: string;
  source: PrAutomationReportSource;
  authorLogins?: string[];
  checkNamePattern?: string;
  markerPattern?: string;
  verdictPattern?: string;
  headShaPattern?: string;
  summaryPattern?: string;
  statusMap?: Record<string, PrAutomationReportVerdictStatus>;
  findingsPatterns?: Partial<Record<PrAutomationFindingSeverity, string>>;
  sandboxedVerification?: boolean;
}

export type PrAutomationReportRuleValidationResult =
  | { ok: true; rule: PrAutomationReportRule }
  | { ok: false; error: string };

export interface CompiledPrAutomationReportRules {
  validRules: PrAutomationReportRule[];
  warnings: string[];
}

export interface RawPrCheckRunForReport {
  name?: string;
  status?: string;
  conclusion?: string;
  title?: string;
  summary?: string;
  detailsUrl?: string;
  completedAt?: string;
  headSha?: string;
  author?: string;
}

export interface RawPrCommentForReport {
  id?: number | string;
  author?: string;
  body?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
}

export interface ExtractPrAutomationReportsInput {
  currentHeadSha?: string;
  checkRuns: readonly RawPrCheckRunForReport[];
  comments: readonly RawPrCommentForReport[];
}

export interface LoadPrAutomationReportRulesResult {
  rules: PrAutomationReportRule[];
  warnings: string[];
}

export interface FetchGitHubPrAutomationReportsOptions {
  rules?: readonly unknown[];
  loadWorkspaceRules?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type FetchGitHubPrAutomationReportsResult =
  | { kind: 'ok'; reports: PrAutomationReport[]; warnings: string[] }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const DEFAULT_VERDICT_STATUS: Record<string, PrAutomationReportVerdictStatus> =
  {
    'merge-ready': 'passed',
    ready: 'passed',
    approved: 'passed',
    pass: 'passed',
    passed: 'passed',
    success: 'passed',
    ok: 'passed',
    clean: 'passed',
    blocked: 'blocked',
    fail: 'blocked',
    failed: 'blocked',
    failure: 'blocked',
    'needs-changes': 'blocked',
    'changes-requested': 'blocked',
    rejected: 'blocked',
    error: 'blocked',
    warning: 'warning',
    warn: 'warning',
    attention: 'warning',
    inconclusive: 'inconclusive',
    unknown: 'inconclusive',
    neutral: 'inconclusive',
    skipped: 'inconclusive',
    pending: 'pending',
    queued: 'pending',
    'in-progress': 'pending',
    running: 'pending',
  };

const STATUS_SORT_RANK: Record<PrAutomationReportStatus, number> = {
  blocked: 0,
  stale: 1,
  warning: 2,
  pending: 3,
  inconclusive: 4,
  passed: 5,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function normalizeVerdictToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
}

function normalizeLogin(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.endsWith('[bot]') ? lower.slice(0, -'[bot]'.length) : lower;
}

function isFindingSeverity(
  value: string,
): value is PrAutomationFindingSeverity {
  return (FINDING_SEVERITIES as readonly string[]).includes(value);
}

function isVerdictStatus(
  value: unknown,
): value is PrAutomationReportVerdictStatus {
  return (
    typeof value === 'string' &&
    (VALID_VERDICT_STATUSES as readonly string[]).includes(value)
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface QuantifierScan {
  found: boolean;
  unbounded: boolean;
  repeats: boolean;
  variable: boolean;
  min: number;
  nextIndex: number;
}

function skipLazyModifier(pattern: string, index: number): number {
  return pattern[index] === '?' ? index + 1 : index;
}

function readQuantifier(pattern: string, index: number): QuantifierScan {
  const ch = pattern[index];
  if (ch === '*' || ch === '+') {
    return {
      found: true,
      unbounded: true,
      repeats: true,
      variable: true,
      min: ch === '*' ? 0 : 1,
      nextIndex: skipLazyModifier(pattern, index + 1),
    };
  }
  if (ch === '?') {
    return {
      found: true,
      unbounded: false,
      repeats: false,
      variable: true,
      min: 0,
      nextIndex: skipLazyModifier(pattern, index + 1),
    };
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (match) {
      const unbounded = match[2] === '';
      const minRepeat = Number(match[1]);
      const maxRepeat = unbounded
        ? Number.POSITIVE_INFINITY
        : match[2] === undefined
          ? minRepeat
          : Number(match[2]);
      return {
        found: true,
        unbounded,
        repeats: unbounded || maxRepeat > 1,
        variable: unbounded || minRepeat !== maxRepeat,
        min: minRepeat,
        nextIndex: skipLazyModifier(pattern, index + match[0].length),
      };
    }
  }
  return {
    found: false,
    unbounded: false,
    repeats: false,
    variable: false,
    min: 1,
    nextIndex: index,
  };
}

function splitTopLevelAlternatives(content: string): string[] {
  const branches: string[] = [];
  let current = '';
  let depth = 0;
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '\\') {
      current += content.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '[') {
      const start = i;
      i += 1;
      if (content[i] === '^') i += 1;
      while (i < content.length) {
        if (content[i] === '\\') {
          i += 2;
          continue;
        }
        if (content[i] === ']') {
          i += 1;
          break;
        }
        i += 1;
      }
      current += content.slice(start, i);
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '|' && depth === 0) {
      branches.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  branches.push(current);
  return branches;
}

function firstLiteralSet(branch: string): Set<string> | undefined {
  let branchText = branch;
  while (branchText.startsWith('^')) branchText = branchText.slice(1);
  if (branchText.length === 0) return undefined;
  const first = branchText[0]!;
  let literal: string;
  let rest: string;
  if (!'\\.[](){}*+?|'.includes(first)) {
    literal = first;
    rest = branchText.slice(1);
  } else if (first === '\\') {
    const escaped = branchText[1];
    if (!escaped || /[0-9A-Za-z]/.test(escaped)) return undefined;
    literal = escaped;
    rest = branchText.slice(2);
  } else {
    return undefined;
  }
  if (/^(?:\*|\?|\{0+(?:,\d*)?\})/.test(rest)) return undefined;
  return new Set([literal]);
}

function hasAmbiguousAlternation(groupContent: string): boolean {
  const branches = splitTopLevelAlternatives(groupContent);
  if (branches.length < 2) return false;
  const firstSets: Array<Set<string>> = [];
  for (const branch of branches) {
    const set = firstLiteralSet(branch);
    if (!set) return true;
    firstSets.push(set);
  }
  for (let i = 0; i < firstSets.length; i += 1) {
    for (let j = i + 1; j < firstSets.length; j += 1) {
      for (const ch of firstSets[i]!) {
        if (firstSets[j]!.has(ch)) return true;
      }
    }
  }
  return false;
}

interface RegexScanFrame {
  contentStart: number;
  zeroWidth: boolean;
  hasVariableRepeat: boolean;
  hasAlternation: boolean;
  hasAmbiguousAlternation: boolean;
  lastVariableAtomSet: Set<string> | undefined | null;
  pendingPreviousVariableSet: Set<string> | undefined | null;
  pendingAtomSet: Set<string> | undefined;
  hasPendingAtom: boolean;
  previousVariableAtomSetBeforeGroup: Set<string> | undefined | null;
}

function setsOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const ch of a) {
    if (b.has(ch)) return true;
  }
  return false;
}

const CONTROL_ESCAPES: Record<string, string> = {
  t: '\t',
  n: '\n',
  r: '\r',
  f: '\f',
  v: '\v',
};

function charSetForEscape(code: string): Set<string> | undefined {
  if (code === 'd') return new Set('0123456789');
  if (code === 'w') {
    return new Set(
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_',
    );
  }
  if (code === 's') return new Set(' \t\n\r\f\v');
  if (Object.hasOwn(CONTROL_ESCAPES, code)) {
    return new Set([CONTROL_ESCAPES[code]!]);
  }
  if (code.length === 0 || /[0-9A-Za-z]/.test(code)) return undefined;
  return new Set([code]);
}

function readCharClass(
  pattern: string,
  index: number,
): { set: Set<string> | undefined; nextIndex: number } {
  let i = index + 1;
  const negated = pattern[i] === '^';
  if (negated) i += 1;
  const chars = new Set<string>();
  let valid = !negated;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === ']') {
      return { set: valid ? chars : undefined, nextIndex: i + 1 };
    }
    let literal: string | undefined;
    let classSet: Set<string> | undefined;
    let next: number;
    if (ch === '\\') {
      const code = pattern[i + 1] ?? '';
      if (code === 'd' || code === 'w' || code === 's') {
        classSet = charSetForEscape(code);
        next = i + 2;
      } else if (Object.hasOwn(CONTROL_ESCAPES, code)) {
        literal = CONTROL_ESCAPES[code];
        next = i + 2;
      } else if (code.length > 0 && !/[0-9A-Za-z]/.test(code)) {
        literal = code;
        next = i + 2;
      } else {
        valid = false;
        next = code.length > 0 ? i + 2 : i + 1;
      }
    } else {
      literal = ch;
      next = i + 1;
    }
    if (
      literal !== undefined &&
      pattern[next] === '-' &&
      pattern[next + 1] !== undefined &&
      pattern[next + 1] !== ']'
    ) {
      let rangeEnd: string | undefined;
      let rangeNext = next + 2;
      if (pattern[next + 1] === '\\') {
        const code = pattern[next + 2] ?? '';
        if (code.length > 0 && !/[0-9A-Za-z]/.test(code)) {
          rangeEnd = code;
          rangeNext = next + 3;
        } else {
          valid = false;
        }
      } else {
        rangeEnd = pattern[next + 1];
      }
      if (rangeEnd !== undefined) {
        const from = literal.codePointAt(0)!;
        const to = rangeEnd.codePointAt(0)!;
        if (from > to || to - from > 256) {
          valid = false;
        } else if (valid) {
          for (let cp = from; cp <= to; cp += 1) {
            chars.add(String.fromCodePoint(cp));
          }
        }
        i = rangeNext;
        continue;
      }
    }
    if (classSet) {
      if (valid) for (const item of classSet) chars.add(item);
      i = next;
      continue;
    }
    if (literal !== undefined && valid) chars.add(literal);
    i = next;
  }
  return { set: undefined, nextIndex: i };
}

function findGroupClose(content: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      i += 1;
      if (content[i] === '^') i += 1;
      while (i < content.length && content[i] !== ']') {
        if (content[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function groupContentStart(
  content: string,
  openIndex: number,
): number | undefined {
  if (content[openIndex + 1] !== '?') return openIndex + 1;
  const kind = content[openIndex + 2];
  if (kind === ':') return openIndex + 3;
  if (kind === '<') {
    const after = content[openIndex + 3];
    if (after === '=' || after === '!') return undefined;
    const close = content.indexOf('>', openIndex + 3);
    return close > openIndex ? close + 1 : undefined;
  }
  return undefined;
}

function firstCharSetOfContent(content: string): Set<string> | undefined {
  const branches = splitTopLevelAlternatives(content);
  if (branches.length > 1) {
    const union = new Set<string>();
    for (const branch of branches) {
      const set = firstCharSetOfContent(branch);
      if (!set) return undefined;
      for (const ch of set) union.add(ch);
    }
    return union;
  }
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === '^' || ch === '$') {
      i += 1;
      continue;
    }
    let set: Set<string> | undefined;
    let nextIndex: number;
    if (ch === '\\') {
      const escaped = content[i + 1] ?? '';
      if (escaped === 'b' || escaped === 'B') {
        i += 2;
        continue;
      }
      set = charSetForEscape(escaped);
      nextIndex = i + 2;
    } else if (ch === '[') {
      const parsed = readCharClass(content, i);
      if (parsed.set && parsed.set.size === 0) return undefined;
      set = parsed.set;
      nextIndex = parsed.nextIndex;
    } else if (ch === '(') {
      const contentStart = groupContentStart(content, i);
      const close = findGroupClose(content, i);
      if (contentStart === undefined || close < 0) return undefined;
      set = firstCharSetOfContent(content.slice(contentStart, close));
      nextIndex = close + 1;
    } else if (ch === '.' || '*+?{}|)'.includes(ch)) {
      return undefined;
    } else {
      set = new Set([ch]);
      nextIndex = i + 1;
    }
    if (!set) return undefined;
    const quantifier = readQuantifier(content, nextIndex);
    if (quantifier.found && quantifier.min === 0) return undefined;
    return set;
  }
  return undefined;
}

function createRegexScanFrame(
  contentStart: number,
  previousVariableAtomSetBeforeGroup: Set<string> | undefined | null,
  zeroWidth = false,
): RegexScanFrame {
  return {
    contentStart,
    zeroWidth,
    hasVariableRepeat: false,
    hasAlternation: false,
    hasAmbiguousAlternation: false,
    lastVariableAtomSet: null,
    pendingPreviousVariableSet: null,
    pendingAtomSet: undefined,
    hasPendingAtom: false,
    previousVariableAtomSetBeforeGroup,
  };
}

function clearPendingRegexAtom(frame: RegexScanFrame): void {
  frame.pendingPreviousVariableSet = null;
  frame.pendingAtomSet = undefined;
  frame.hasPendingAtom = false;
}

function mergeAtomSets(
  a: Set<string> | undefined,
  b: Set<string> | undefined,
): Set<string> | undefined {
  if (!a || !b) return undefined;
  return new Set([...a, ...b]);
}

function settleFixedRegexAtom(
  frame: RegexScanFrame,
  atomSet: Set<string> | undefined,
  previousVariableSet: Set<string> | undefined | null,
  minRepetition: number,
): void {
  if (minRepetition === 0) {
    frame.lastVariableAtomSet = previousVariableSet;
  } else if (previousVariableSet !== null) {
    const disjoint =
      previousVariableSet !== undefined &&
      atomSet !== undefined &&
      !setsOverlap(previousVariableSet, atomSet);
    frame.lastVariableAtomSet = disjoint ? null : previousVariableSet;
  } else {
    frame.lastVariableAtomSet = null;
  }
  clearPendingRegexAtom(frame);
}

function finalizePendingRegexAtom(frame: RegexScanFrame): void {
  if (!frame.hasPendingAtom) return;
  settleFixedRegexAtom(
    frame,
    frame.pendingAtomSet,
    frame.pendingPreviousVariableSet,
    1,
  );
}

function startRegexAtom(
  frame: RegexScanFrame,
  atomSet: Set<string> | undefined,
): void {
  frame.pendingPreviousVariableSet = frame.lastVariableAtomSet;
  frame.pendingAtomSet = atomSet;
  frame.lastVariableAtomSet = null;
  frame.hasPendingAtom = true;
}

function resetRegexAdjacency(frame: RegexScanFrame): void {
  frame.lastVariableAtomSet = null;
  clearPendingRegexAtom(frame);
}

function parseGroupOpen(
  pattern: string,
  openIndex: number,
): { contentStart: number; zeroWidth: boolean } {
  if (pattern[openIndex + 1] !== '?') {
    return { contentStart: openIndex + 1, zeroWidth: false };
  }
  const kind = pattern[openIndex + 2];
  if (kind === ':' || kind === '=' || kind === '!') {
    return { contentStart: openIndex + 3, zeroWidth: kind !== ':' };
  }
  if (kind === '<') {
    const after = pattern[openIndex + 3];
    if (after === '=' || after === '!') {
      return { contentStart: openIndex + 4, zeroWidth: true };
    }
    const close = pattern.indexOf('>', openIndex + 3);
    return {
      contentStart: close > openIndex ? close + 1 : openIndex + 2,
      zeroWidth: false,
    };
  }
  return { contentStart: openIndex + 2, zeroWidth: false };
}

function isTerminalAfter(pattern: string, index: number): boolean {
  for (let i = index; i < pattern.length; i += 1) {
    if (pattern[i] !== ')') return false;
  }
  return true;
}

function splitAlternativeRanges(
  pattern: string,
  start: number,
  end: number,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let segmentStart = start;
  let depth = 0;
  let i = start;
  while (i < end) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      i += 1;
      if (pattern[i] === '^') i += 1;
      while (i < end) {
        if (pattern[i] === '\\') {
          i += 2;
          continue;
        }
        if (pattern[i] === ']') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '|' && depth === 0) {
      ranges.push([segmentStart, i]);
      segmentStart = i + 1;
    }
    i += 1;
  }
  ranges.push([segmentStart, end]);
  return ranges;
}

function hasUnboundedTailRisk(
  pattern: string,
  nextIndex: number,
  atomSet: Set<string> | undefined,
  firstSet: Set<string> | undefined,
): boolean {
  if (isTerminalAfter(pattern, nextIndex)) return false;
  if (!atomSet || !firstSet) return true;
  return setsOverlap(firstSet, atomSet);
}

function segmentHasUnboundedRisk(
  pattern: string,
  start: number,
  end: number,
  firstSet: Set<string> | undefined,
): boolean {
  let i = start;
  while (i < end) {
    const ch = pattern[i];
    if (ch === '^') return false;
    if (ch === '\\') {
      const escaped = pattern[i + 1] ?? '';
      if (escaped === 'b' || escaped === 'B') {
        i += 2;
        continue;
      }
      const quantifier = readQuantifier(pattern, i + 2);
      if (
        quantifier.found &&
        quantifier.unbounded &&
        hasUnboundedTailRisk(
          pattern,
          quantifier.nextIndex,
          charSetForEscape(escaped),
          firstSet,
        )
      ) {
        return true;
      }
      i = quantifier.found ? quantifier.nextIndex : i + 2;
      continue;
    }
    if (ch === '[') {
      const parsed = readCharClass(pattern, i);
      const quantifier = readQuantifier(pattern, parsed.nextIndex);
      if (
        quantifier.found &&
        quantifier.unbounded &&
        hasUnboundedTailRisk(
          pattern,
          quantifier.nextIndex,
          parsed.set,
          firstSet,
        )
      ) {
        return true;
      }
      i = quantifier.found ? quantifier.nextIndex : parsed.nextIndex;
      continue;
    }
    if (ch === '.') {
      const quantifier = readQuantifier(pattern, i + 1);
      if (
        quantifier.found &&
        quantifier.unbounded &&
        hasUnboundedTailRisk(pattern, quantifier.nextIndex, undefined, firstSet)
      ) {
        return true;
      }
      i = quantifier.found ? quantifier.nextIndex : i + 1;
      continue;
    }
    if (ch === '(') {
      const { contentStart, zeroWidth } = parseGroupOpen(pattern, i);
      const close = findGroupClose(pattern, i);
      if (close < 0 || close >= end) {
        i += 1;
        continue;
      }
      const quantifier = readQuantifier(pattern, close + 1);
      if (!zeroWidth && quantifier.found && quantifier.unbounded) {
        const groupSet = firstCharSetOfContent(
          pattern.slice(contentStart, close),
        );
        if (
          hasUnboundedTailRisk(
            pattern,
            quantifier.nextIndex,
            groupSet,
            firstSet,
          )
        ) {
          return true;
        }
      }
      if (rangeHasUnboundedRisk(pattern, contentStart, close, firstSet)) {
        return true;
      }
      i = quantifier.found ? quantifier.nextIndex : close + 1;
      continue;
    }
    if ('$*+?{}|)'.includes(ch)) {
      i += 1;
      continue;
    }
    const quantifier = readQuantifier(pattern, i + 1);
    if (
      quantifier.found &&
      quantifier.unbounded &&
      hasUnboundedTailRisk(
        pattern,
        quantifier.nextIndex,
        new Set([ch]),
        firstSet,
      )
    ) {
      return true;
    }
    i = quantifier.found ? quantifier.nextIndex : i + 1;
  }
  return false;
}

function rangeHasUnboundedRisk(
  pattern: string,
  start: number,
  end: number,
  firstSet: Set<string> | undefined,
): boolean {
  for (const [segmentStart, segmentEnd] of splitAlternativeRanges(
    pattern,
    start,
    end,
  )) {
    if (segmentHasUnboundedRisk(pattern, segmentStart, segmentEnd, firstSet)) {
      return true;
    }
  }
  return false;
}

/**
 * Unanchored patterns are retried at every input position, so an unbounded
 * quantifier followed by a failing suffix becomes quadratic unless the
 * pattern starts with a consuming character outside the quantifier's own
 * character set (`Verdict:\s*([a-z-]+)` is linear, `a+b` is not). Anchored
 * branches and quantifiers whose remainder is only closing parentheses are
 * exempt.
 */
function hasUnanchoredQuantifierRisk(pattern: string): boolean {
  for (const branch of splitTopLevelAlternatives(pattern)) {
    if (
      rangeHasUnboundedRisk(
        branch,
        0,
        branch.length,
        firstCharSetOfContent(branch),
      )
    ) {
      return true;
    }
  }
  return false;
}

function hasBackreferencePattern(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (
        !inClass &&
        next !== undefined &&
        ((next >= '1' && next <= '9') ||
          (next === 'k' && pattern[i + 2] === '<'))
      ) {
        return true;
      }
      i += 1;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']' && inClass) inClass = false;
  }
  return false;
}

/**
 * Conservative detector for user-supplied regexes: rejects repeated groups
 * carrying a variable quantifier (`(a+)+`, `(a+){1,10}`, `(a{2,5})+`),
 * repeated groups with ambiguous alternation (`(a|aa)+`), adjacent
 * variable quantifiers with overlapping character sets (`a+a+b`,
 * `(a+)(a+)b`), backreference patterns (`^(a+)\1$`), and unanchored
 * unbounded quantifiers that would backtrack quadratically on untrusted
 * text, while allowing clearly disjoint cases such as `(?:foo|bar)+`.
 */
function isUnsafeRegexPattern(pattern: string): boolean {
  if (hasBackreferencePattern(pattern)) return true;
  if (hasUnanchoredQuantifierRisk(pattern)) return true;
  const stack: RegexScanFrame[] = [createRegexScanFrame(0, null)];
  const top = () => stack[stack.length - 1]!;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    const quantifierHere = readQuantifier(pattern, i);
    if (!quantifierHere.found) {
      finalizePendingRegexAtom(top());
    }
    if (ch === '\\') {
      const escaped = pattern[i + 1] ?? '';
      startRegexAtom(top(), charSetForEscape(escaped));
      i += 2;
      continue;
    }
    if (ch === '[') {
      const parsed = readCharClass(pattern, i);
      startRegexAtom(top(), parsed.set);
      i = parsed.nextIndex;
      continue;
    }
    if (ch === '(') {
      const { contentStart, zeroWidth } = parseGroupOpen(pattern, i);
      const parent = top();
      const previousVariableAtomSetBeforeGroup = parent.lastVariableAtomSet;
      resetRegexAdjacency(parent);
      stack.push(
        createRegexScanFrame(
          contentStart,
          previousVariableAtomSetBeforeGroup,
          zeroWidth,
        ),
      );
      i = contentStart;
      continue;
    }
    if (ch === '|') {
      const frame = top();
      frame.hasAlternation = true;
      resetRegexAdjacency(frame);
      i += 1;
      continue;
    }
    if (ch === ')') {
      const frame: RegexScanFrame =
        stack.length > 1 ? stack.pop()! : createRegexScanFrame(0, null);
      const quantifier = readQuantifier(pattern, i + 1);
      const ambiguousAlternation =
        frame.hasAmbiguousAlternation ||
        (frame.hasAlternation &&
          hasAmbiguousAlternation(pattern.slice(frame.contentStart, i)));
      if (
        quantifier.found &&
        quantifier.repeats &&
        (frame.hasVariableRepeat || ambiguousAlternation)
      ) {
        return true;
      }
      const groupFirstSet = frame.zeroWidth
        ? undefined
        : firstCharSetOfContent(pattern.slice(frame.contentStart, i));
      if (stack.length > 0) {
        const parent = top();
        const groupVariable =
          (quantifier.found && quantifier.variable) || frame.hasVariableRepeat;
        const previousVariableSet = frame.previousVariableAtomSetBeforeGroup;
        if (groupVariable) {
          const disjoint =
            previousVariableSet === null ||
            (previousVariableSet !== undefined &&
              groupFirstSet !== undefined &&
              !setsOverlap(previousVariableSet, groupFirstSet));
          if (!disjoint && !isTerminalAfter(pattern, quantifier.nextIndex)) {
            return true;
          }
          parent.lastVariableAtomSet =
            previousVariableSet !== null &&
            quantifier.found &&
            quantifier.min === 0
              ? mergeAtomSets(previousVariableSet, groupFirstSet)
              : groupFirstSet;
          clearPendingRegexAtom(parent);
        } else {
          settleFixedRegexAtom(
            parent,
            groupFirstSet,
            previousVariableSet,
            quantifier.found ? quantifier.min : 1,
          );
        }
        if (
          frame.hasVariableRepeat ||
          (quantifier.found && quantifier.variable)
        ) {
          parent.hasVariableRepeat = true;
        }
        if (frame.hasAlternation) parent.hasAlternation = true;
        if (ambiguousAlternation) parent.hasAmbiguousAlternation = true;
      }
      i = quantifier.nextIndex;
      continue;
    }
    if (ch === '^' || ch === '$') {
      resetRegexAdjacency(top());
      i += 1;
      continue;
    }
    if (quantifierHere.found) {
      const frame = top();
      if (frame.hasPendingAtom) {
        const previousVariableSet = frame.pendingPreviousVariableSet;
        const atomSet = frame.pendingAtomSet;
        if (quantifierHere.variable) {
          if (previousVariableSet !== null) {
            const disjoint =
              previousVariableSet !== undefined &&
              atomSet !== undefined &&
              !setsOverlap(previousVariableSet, atomSet);
            if (!disjoint) return true;
            frame.lastVariableAtomSet =
              quantifierHere.min === 0
                ? mergeAtomSets(previousVariableSet, atomSet)
                : atomSet;
          } else {
            frame.lastVariableAtomSet = atomSet;
          }
          frame.hasVariableRepeat = true;
          clearPendingRegexAtom(frame);
        } else {
          settleFixedRegexAtom(
            frame,
            atomSet,
            previousVariableSet,
            quantifierHere.min,
          );
        }
      }
      i = quantifierHere.nextIndex;
      continue;
    }
    const atomSet =
      ch === '.'
        ? undefined
        : !'\\^$*+?()[]{}|'.includes(ch)
          ? new Set([ch])
          : undefined;
    startRegexAtom(top(), atomSet);
    i += 1;
  }
  return false;
}

function hasCapturingGroup(pattern: string): boolean {
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      i += 1;
      if (pattern[i] === '^') i += 1;
      while (i < pattern.length) {
        if (pattern[i] === '\\') {
          i += 2;
          continue;
        }
        if (pattern[i] === ']') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] !== '?') return true;
      if (
        pattern[i + 2] === '<' &&
        pattern[i + 3] !== '=' &&
        pattern[i + 3] !== '!'
      ) {
        return true;
      }
    }
    i += 1;
  }
  return false;
}

function validateRulePattern(
  value: unknown,
  label: string,
  options?: { requireCapture?: boolean },
): { ok: true; pattern?: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'string') {
    return { ok: false, error: `${label} must be a string.` };
  }
  if (value.length > MAX_RULE_PATTERN_LENGTH) {
    return {
      ok: false,
      error: `${label} exceeds ${MAX_RULE_PATTERN_LENGTH} characters.`,
    };
  }
  if (value.trim().length === 0) return { ok: true };
  try {
    new RegExp(value);
  } catch {
    return { ok: false, error: `${label} is not a valid regular expression.` };
  }
  if (isUnsafeRegexPattern(value)) {
    return {
      ok: false,
      error: `${label} contains an unsafe nested-quantifier, repeated-alternation, backreference, or unanchored variable-quantifier pattern.`,
    };
  }
  if (options?.requireCapture && !hasCapturingGroup(value)) {
    return {
      ok: false,
      error: `${label} must contain a capturing group so extracted text can be read.`,
    };
  }
  return { ok: true, pattern: value };
}

export function validatePrAutomationReportRule(
  raw: unknown,
): PrAutomationReportRuleValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Rule must be a JSON object.' };
  }
  const rawId = raw['id'];
  if (
    typeof rawId !== 'string' ||
    rawId.length > MAX_RULE_ID_LENGTH ||
    !RULE_ID_RE.test(rawId)
  ) {
    return {
      ok: false,
      error: 'id must be 1-64 characters of letters, digits, "-" or "_".',
    };
  }
  const rawName = raw['name'];
  if (typeof rawName !== 'string') {
    return { ok: false, error: 'name must be a string.' };
  }
  const name = rawName.trim();
  if (
    name.length === 0 ||
    name.length > MAX_RULE_NAME_LENGTH ||
    hasControlCharacter(name)
  ) {
    return {
      ok: false,
      error: `name must be a non-empty single-line string up to ${MAX_RULE_NAME_LENGTH} characters.`,
    };
  }
  const source = raw['source'];
  if (source !== 'bot_comment' && source !== 'check_run') {
    return {
      ok: false,
      error: 'source must be "bot_comment" or "check_run".',
    };
  }

  let authorLogins: string[] | undefined;
  const rawAuthorLogins = raw['authorLogins'];
  if (rawAuthorLogins !== undefined && rawAuthorLogins !== null) {
    if (!Array.isArray(rawAuthorLogins)) {
      return { ok: false, error: 'authorLogins must be an array of strings.' };
    }
    if (rawAuthorLogins.length > MAX_AUTHOR_FILTERS) {
      return {
        ok: false,
        error: `authorLogins must contain at most ${MAX_AUTHOR_FILTERS} entries.`,
      };
    }
    const seen = new Set<string>();
    const logins: string[] = [];
    for (const item of rawAuthorLogins) {
      if (typeof item !== 'string') {
        return {
          ok: false,
          error: 'authorLogins must be an array of strings.',
        };
      }
      const normalized = normalizeLogin(item);
      if (
        normalized.length === 0 ||
        normalized.length > MAX_AUTHOR_LOGIN_LENGTH ||
        hasControlCharacter(normalized)
      ) {
        return {
          ok: false,
          error: `authorLogins entries must be 1-${MAX_AUTHOR_LOGIN_LENGTH} printable characters.`,
        };
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        logins.push(normalized);
      }
    }
    if (logins.length > 0) authorLogins = logins;
  }

  const checkName = validateRulePattern(
    raw['checkNamePattern'],
    'checkNamePattern',
  );
  if (!checkName.ok) return checkName;
  const marker = validateRulePattern(raw['markerPattern'], 'markerPattern');
  if (!marker.ok) return marker;
  const verdict = validateRulePattern(raw['verdictPattern'], 'verdictPattern', {
    requireCapture: true,
  });
  if (!verdict.ok) return verdict;
  const headSha = validateRulePattern(raw['headShaPattern'], 'headShaPattern', {
    requireCapture: true,
  });
  if (!headSha.ok) return headSha;
  const summary = validateRulePattern(raw['summaryPattern'], 'summaryPattern', {
    requireCapture: true,
  });
  if (!summary.ok) return summary;

  if (source === 'bot_comment' && !marker.pattern) {
    return {
      ok: false,
      error: 'markerPattern is required for bot_comment rules.',
    };
  }
  if (source === 'check_run' && !checkName.pattern && !marker.pattern) {
    return {
      ok: false,
      error: 'check_run rules require checkNamePattern or markerPattern.',
    };
  }

  let statusMap: Record<string, PrAutomationReportVerdictStatus> | undefined;
  const rawStatusMap = raw['statusMap'];
  if (rawStatusMap !== undefined && rawStatusMap !== null) {
    if (!isPlainObject(rawStatusMap)) {
      return { ok: false, error: 'statusMap must be a JSON object.' };
    }
    const entries = Object.entries(rawStatusMap);
    if (entries.length > MAX_STATUS_MAP_ENTRIES) {
      return {
        ok: false,
        error: `statusMap must contain at most ${MAX_STATUS_MAP_ENTRIES} entries.`,
      };
    }
    const map: Record<string, PrAutomationReportVerdictStatus> = {};
    for (const [key, value] of entries) {
      const normalizedKey = normalizeVerdictToken(key);
      if (
        normalizedKey.length === 0 ||
        normalizedKey.length > MAX_VERDICT_LENGTH ||
        hasControlCharacter(key)
      ) {
        return {
          ok: false,
          error: 'statusMap keys must be short verdict tokens.',
        };
      }
      if (!isVerdictStatus(value)) {
        return {
          ok: false,
          error: `statusMap values must be one of ${VALID_VERDICT_STATUSES.join(', ')}.`,
        };
      }
      map[normalizedKey] = value;
    }
    if (entries.length > 0) statusMap = map;
  }

  let findingsPatterns:
    | Partial<Record<PrAutomationFindingSeverity, string>>
    | undefined;
  const rawFindings = raw['findingsPatterns'];
  if (rawFindings !== undefined && rawFindings !== null) {
    if (!isPlainObject(rawFindings)) {
      return { ok: false, error: 'findingsPatterns must be a JSON object.' };
    }
    const patterns: Partial<Record<PrAutomationFindingSeverity, string>> = {};
    for (const [key, value] of Object.entries(rawFindings)) {
      if (!isFindingSeverity(key)) {
        return {
          ok: false,
          error: `findingsPatterns keys must be one of ${FINDING_SEVERITIES.join(', ')}.`,
        };
      }
      const validated = validateRulePattern(value, `findingsPatterns.${key}`, {
        requireCapture: true,
      });
      if (!validated.ok) return validated;
      if (!validated.pattern) {
        return {
          ok: false,
          error: `findingsPatterns.${key} must be a non-empty regular expression string.`,
        };
      }
      patterns[key] = validated.pattern;
    }
    if (Object.keys(patterns).length > 0) findingsPatterns = patterns;
  }

  const rawSandboxedVerification = raw['sandboxedVerification'];
  if (
    rawSandboxedVerification !== undefined &&
    rawSandboxedVerification !== null
  ) {
    if (typeof rawSandboxedVerification !== 'boolean') {
      return { ok: false, error: 'sandboxedVerification must be a boolean.' };
    }
    if (rawSandboxedVerification && source !== 'bot_comment') {
      return {
        ok: false,
        error: 'sandboxedVerification is only supported for bot_comment rules.',
      };
    }
  }

  const rule: PrAutomationReportRule = {
    id: rawId,
    name,
    source,
    ...(authorLogins ? { authorLogins } : {}),
    ...(checkName.pattern ? { checkNamePattern: checkName.pattern } : {}),
    ...(marker.pattern ? { markerPattern: marker.pattern } : {}),
    ...(verdict.pattern ? { verdictPattern: verdict.pattern } : {}),
    ...(headSha.pattern ? { headShaPattern: headSha.pattern } : {}),
    ...(summary.pattern ? { summaryPattern: summary.pattern } : {}),
    ...(statusMap ? { statusMap } : {}),
    ...(findingsPatterns ? { findingsPatterns } : {}),
    ...(rawSandboxedVerification === true
      ? { sandboxedVerification: true }
      : {}),
  };
  return { ok: true, rule };
}

export function compilePrAutomationReportRules(
  rawRules: readonly unknown[],
): CompiledPrAutomationReportRules {
  const warnings: string[] = [];
  const rulesById = new Map<string, PrAutomationReportRule>();
  const entries =
    rawRules.length > MAX_REPORT_RULES
      ? rawRules.slice(0, MAX_REPORT_RULES)
      : rawRules;
  if (rawRules.length > MAX_REPORT_RULES) {
    warnings.push(
      `Ignoring ${rawRules.length - MAX_REPORT_RULES} rule(s) beyond the ${MAX_REPORT_RULES}-rule limit.`,
    );
  }
  entries.forEach((raw, index) => {
    const result = validatePrAutomationReportRule(raw);
    if (!result.ok) {
      const idHint =
        isPlainObject(raw) &&
        typeof raw['id'] === 'string' &&
        RULE_ID_RE.test(raw['id'])
          ? ` "${raw['id']}"`
          : '';
      warnings.push(`Rule${idHint} at index ${index}: ${result.error}`);
      return;
    }
    if (rulesById.has(result.rule.id)) {
      warnings.push(
        `Duplicate rule id "${result.rule.id}"; the later rule overrides the earlier one.`,
      );
    }
    rulesById.set(result.rule.id, result.rule);
  });
  return { validRules: Array.from(rulesById.values()), warnings };
}

interface CompiledRulePatterns {
  checkName?: RegExp;
  marker?: RegExp;
  verdict?: RegExp;
  headSha?: RegExp;
  summary?: RegExp;
  findings: Array<{ severity: PrAutomationFindingSeverity; regex: RegExp }>;
}

function safeRegExp(pattern: string | undefined): RegExp | undefined {
  if (!pattern) return undefined;
  try {
    return new RegExp(pattern);
  } catch {
    return undefined;
  }
}

function compileRulePatterns(
  rule: PrAutomationReportRule,
): CompiledRulePatterns {
  const findings: CompiledRulePatterns['findings'] = [];
  if (rule.findingsPatterns) {
    for (const severity of FINDING_SEVERITIES) {
      const regex = safeRegExp(rule.findingsPatterns[severity]);
      if (regex) findings.push({ severity, regex });
    }
  }
  return {
    checkName: safeRegExp(rule.checkNamePattern),
    marker: safeRegExp(rule.markerPattern),
    verdict: safeRegExp(rule.verdictPattern),
    headSha: safeRegExp(rule.headShaPattern),
    summary: safeRegExp(rule.summaryPattern),
    findings,
  };
}

function matchCapture(
  regex: RegExp | undefined,
  text: string,
): string | undefined {
  if (!regex) return undefined;
  const match = regex.exec(text);
  const captured = match?.[1];
  if (typeof captured !== 'string') return undefined;
  const trimmed = captured.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractVerdict(
  patterns: CompiledRulePatterns,
  text: string,
): string | undefined {
  const raw = matchCapture(patterns.verdict, text);
  if (!raw) return undefined;
  const clean = sanitizeBoundedText(raw, MAX_VERDICT_LENGTH);
  return clean.length > 0 ? clean : undefined;
}

function statusFromVerdict(
  verdict: string | undefined,
  statusMap: Record<string, PrAutomationReportVerdictStatus> | undefined,
): PrAutomationReportVerdictStatus {
  if (!verdict) return 'inconclusive';
  const key = normalizeVerdictToken(verdict);
  const mapped =
    statusMap && Object.hasOwn(statusMap, key) ? statusMap[key] : undefined;
  if (mapped) return mapped;
  return Object.hasOwn(DEFAULT_VERDICT_STATUS, key)
    ? DEFAULT_VERDICT_STATUS[key]!
    : 'inconclusive';
}

function extractFindings(
  patterns: CompiledRulePatterns,
  text: string,
): Partial<Record<PrAutomationFindingSeverity, number>> | undefined {
  const findings: Partial<Record<PrAutomationFindingSeverity, number>> = {};
  for (const { severity, regex } of patterns.findings) {
    const raw = regex.exec(text)?.[1];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const count = Number(trimmed);
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > MAX_FINDING_COUNT
    ) {
      continue;
    }
    findings[severity] = count;
  }
  return Object.keys(findings).length > 0 ? findings : undefined;
}

function normalizeHeadSha(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return HEAD_SHA_REPORT_RE.test(trimmed) ? trimmed : undefined;
}

function resolveHeadSha(
  patterns: CompiledRulePatterns,
  text: string,
  fallback: string | undefined,
): string | undefined {
  return (
    normalizeHeadSha(matchCapture(patterns.headSha, text)) ??
    normalizeHeadSha(fallback)
  );
}

function shasMatch(reportSha: string, currentHeadSha: string): boolean {
  const a = reportSha.toLowerCase();
  const b = currentHeadSha.toLowerCase();
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return longer.startsWith(shorter);
}

function sanitizeReportName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = sanitizeBoundedText(
    raw.replace(/\s+/g, ' '),
    MAX_REPORT_NAME_LENGTH,
  );
  return clean.length > 0 ? clean : undefined;
}

function sanitizeSummary(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = sanitizeBoundedText(
    raw.replace(/\s+/g, ' '),
    MAX_SUMMARY_LENGTH,
  );
  return clean.length > 0 ? clean : undefined;
}

function sanitizeExcerpt(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.replace(/\r\n?/g, '\n');
  const filtered = Array.from(normalized)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      if (code === 9 || code === 10) return true;
      if (code <= 31 || (code >= 127 && code <= 159)) return false;
      if (code >= 0x200b && code <= 0x200f) return false;
      if (code >= 0x202a && code <= 0x202e) return false;
      if (code >= 0x2066 && code <= 0x2069) return false;
      return code !== 0xfeff;
    })
    .join('')
    .trim();
  if (filtered.length === 0) return undefined;
  let units = 0;
  let end = 0;
  for (const ch of filtered) {
    if (units + ch.length > MAX_BODY_EXCERPT_LENGTH) break;
    units += ch.length;
    end += ch.length;
  }
  return filtered.slice(0, end);
}

function sanitizeUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    parsed.username = '';
    parsed.password = '';
    const clean = sanitizeBoundedText(parsed.toString(), MAX_URL_LENGTH);
    return clean.length > 0 ? clean : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function timestampScore(raw: unknown): number {
  if (typeof raw !== 'string') return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function sanitizeAuthor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = sanitizeBoundedText(raw.trim(), MAX_AUTHOR_LENGTH);
  return clean.length > 0 ? clean : undefined;
}

function matchesLoginFilter(
  authorLogins: readonly string[] | undefined,
  author: string | undefined,
): boolean {
  if (!authorLogins || authorLogins.length === 0) return true;
  if (!author || typeof author !== 'string') return false;
  const normalized = normalizeLogin(author);
  if (normalized.length === 0) return false;
  return authorLogins.some((login) => normalizeLogin(login) === normalized);
}

function mapCheckRunStatus(
  statusRaw: string | undefined,
  conclusionRaw: string | undefined,
): PrAutomationReportVerdictStatus {
  const status = (statusRaw ?? '').trim().toLowerCase();
  const conclusion = (conclusionRaw ?? '').trim().toLowerCase();
  if (
    status === 'completed' ||
    (status.length === 0 && conclusion.length > 0)
  ) {
    switch (conclusion) {
      case 'success':
        return 'passed';
      case 'failure':
      case 'action_required':
      case 'timed_out':
      case 'startup_failure':
        return 'blocked';
      case 'neutral':
      case 'skipped':
      case 'cancelled':
      case 'stale':
        return 'inconclusive';
      default:
        return 'inconclusive';
    }
  }
  if (
    status === 'queued' ||
    status === 'in_progress' ||
    status === 'waiting' ||
    status === 'pending' ||
    status === 'requested'
  ) {
    return 'pending';
  }
  return 'inconclusive';
}

interface ReportDraft {
  id: string;
  name: string;
  source: PrAutomationReportSource;
  status: PrAutomationReportVerdictStatus;
  verdict?: string;
  summary?: string;
  findings?: Partial<Record<PrAutomationFindingSeverity, number>>;
  headSha?: string;
  updatedAt?: string;
  url?: string;
  author?: string;
  body?: string;
  sandboxedVerification?: boolean;
}

function finalizeReport(
  draft: ReportDraft,
  currentHeadSha: string | undefined,
): PrAutomationReport {
  const headSha = normalizeHeadSha(draft.headSha);
  const current = normalizeHeadSha(currentHeadSha);
  const isStale =
    headSha !== undefined &&
    current !== undefined &&
    !shasMatch(headSha, current);
  return {
    id: draft.id,
    name: draft.name,
    source: draft.source,
    status: isStale ? 'stale' : draft.status,
    ...(isStale ? { rawStatus: draft.status } : {}),
    ...(draft.verdict ? { verdict: draft.verdict } : {}),
    ...(draft.summary ? { summary: draft.summary } : {}),
    ...(draft.findings ? { findings: draft.findings } : {}),
    ...(headSha ? { headSha } : {}),
    ...(current ? { currentHeadSha: current } : {}),
    isStale,
    ...(draft.updatedAt ? { updatedAt: draft.updatedAt } : {}),
    ...(draft.url ? { url: draft.url } : {}),
    ...(draft.author ? { author: draft.author } : {}),
    ...(draft.body ? { body: draft.body } : {}),
    ...(draft.sandboxedVerification ? { sandboxedVerification: true } : {}),
  };
}

function numericCommentId(id: RawPrCommentForReport['id']): number | undefined {
  if (typeof id === 'number') {
    return Number.isSafeInteger(id) && id >= 0 ? id : undefined;
  }
  if (typeof id === 'string' && /^\d+$/.test(id)) {
    const parsed = Number(id);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function compareCommentRecency(
  aTime: number,
  aComment: RawPrCommentForReport,
  aIndex: number,
  bTime: number,
  bComment: RawPrCommentForReport,
  bIndex: number,
): number {
  if (aTime !== bTime) return aTime > bTime ? 1 : -1;
  const aId = numericCommentId(aComment.id);
  const bId = numericCommentId(bComment.id);
  if (aId !== undefined && bId !== undefined && aId !== bId) {
    return aId > bId ? 1 : -1;
  }
  if (aIndex !== bIndex) return aIndex > bIndex ? 1 : -1;
  return 0;
}

function combinedCheckRunText(check: RawPrCheckRunForReport): string {
  return [check.name, check.title, check.summary]
    .filter(
      (part): part is string =>
        typeof part === 'string' && part.trim().length > 0,
    )
    .join('\n');
}

export function extractPrAutomationReports(
  input: ExtractPrAutomationReportsInput,
  rules?: readonly unknown[],
): PrAutomationReport[] {
  const compiled = compilePrAutomationReportRules(rules ? [...rules] : []);
  const currentHeadSha = normalizeHeadSha(input.currentHeadSha);
  const checkRuns: readonly RawPrCheckRunForReport[] = Array.isArray(
    input.checkRuns,
  )
    ? input.checkRuns
    : [];
  const comments: readonly RawPrCommentForReport[] = Array.isArray(
    input.comments,
  )
    ? input.comments
    : [];
  const reports: PrAutomationReport[] = [];
  const claimedCheckRunIndexes = new Set<number>();

  const checkRuleEntries = compiled.validRules
    .filter((rule) => rule.source === 'check_run')
    .map((rule) => ({ rule, patterns: compileRulePatterns(rule) }));
  const commentRuleEntries = compiled.validRules
    .filter((rule) => rule.source === 'bot_comment')
    .map((rule) => ({ rule, patterns: compileRulePatterns(rule) }));

  const configuredCheckByRuleId = new Map<
    string,
    { draft: ReportDraft; timestamp: number; index: number }
  >();
  for (let index = 0; index < checkRuns.length; index += 1) {
    const check = checkRuns[index];
    if (check === null || typeof check !== 'object') continue;
    const text = combinedCheckRunText(check);
    const matched = checkRuleEntries.find(
      ({ rule, patterns }) =>
        matchesLoginFilter(rule.authorLogins, check.author) &&
        (!patterns.checkName || patterns.checkName.test(check.name ?? '')) &&
        (!patterns.marker || patterns.marker.test(text)),
    );
    if (!matched) continue;
    claimedCheckRunIndexes.add(index);
    const { rule, patterns } = matched;
    const verdict = extractVerdict(patterns, text);
    const status = verdict
      ? statusFromVerdict(verdict, rule.statusMap)
      : patterns.verdict
        ? 'inconclusive'
        : mapCheckRunStatus(check.status, check.conclusion);
    const headSha = resolveHeadSha(patterns, text, check.headSha);
    const summary =
      sanitizeSummary(matchCapture(patterns.summary, text)) ??
      sanitizeSummary(check.title) ??
      sanitizeSummary(check.summary);
    const findings = extractFindings(patterns, text);
    const updatedAt = sanitizeTimestamp(check.completedAt);
    const url = sanitizeUrl(check.detailsUrl);
    const author = sanitizeAuthor(check.author);
    const body = sanitizeExcerpt(check.summary);
    const draft: ReportDraft = {
      id: `rule:${rule.id}`,
      name: sanitizeReportName(rule.name) ?? 'Automation report',
      source: 'check_run',
      status,
      ...(verdict ? { verdict } : {}),
      ...(summary ? { summary } : {}),
      ...(findings ? { findings } : {}),
      ...(headSha ? { headSha } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(url ? { url } : {}),
      ...(author ? { author } : {}),
      ...(body ? { body } : {}),
    };
    const timestamp = updatedAt
      ? Date.parse(updatedAt)
      : Number.NEGATIVE_INFINITY;
    const existing = configuredCheckByRuleId.get(rule.id);
    if (
      !existing ||
      timestamp > existing.timestamp ||
      (timestamp === existing.timestamp && index > existing.index)
    ) {
      configuredCheckByRuleId.set(rule.id, { draft, timestamp, index });
    }
  }
  for (const entry of configuredCheckByRuleId.values()) {
    reports.push(finalizeReport(entry.draft, currentHeadSha));
  }

  const genericByKey = new Map<
    string,
    { draft: ReportDraft; timestamp: number; index: number }
  >();
  for (let index = 0; index < checkRuns.length; index += 1) {
    if (claimedCheckRunIndexes.has(index)) continue;
    const check = checkRuns[index];
    if (check === null || typeof check !== 'object') continue;
    const name = sanitizeReportName(check.name);
    if (!name) continue;
    const title = typeof check.title === 'string' ? check.title.trim() : '';
    const rawSummary =
      typeof check.summary === 'string' ? check.summary.trim() : '';
    if (!title && !rawSummary) continue;
    const status = mapCheckRunStatus(check.status, check.conclusion);
    const verdictRaw = (check.conclusion ?? check.status ?? '')
      .trim()
      .toLowerCase();
    const verdict = verdictRaw
      ? sanitizeBoundedText(verdictRaw, MAX_VERDICT_LENGTH)
      : undefined;
    const summary = sanitizeSummary(title) ?? sanitizeSummary(rawSummary);
    const body = sanitizeExcerpt(rawSummary || title);
    const updatedAt = sanitizeTimestamp(check.completedAt);
    const url = sanitizeUrl(check.detailsUrl);
    const author = sanitizeAuthor(check.author);
    const headSha = normalizeHeadSha(check.headSha);
    const normalizedName = name.toLowerCase().replace(/\s+/g, ' ');
    const key = `check:${normalizedName}`;
    const draft: ReportDraft = {
      id: key,
      name,
      source: 'check_run',
      status,
      ...(verdict ? { verdict } : {}),
      ...(summary ? { summary } : {}),
      ...(headSha ? { headSha } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(url ? { url } : {}),
      ...(author ? { author } : {}),
      ...(body ? { body } : {}),
    };
    const timestamp = updatedAt
      ? Date.parse(updatedAt)
      : Number.NEGATIVE_INFINITY;
    const existing = genericByKey.get(key);
    if (
      !existing ||
      timestamp > existing.timestamp ||
      (timestamp === existing.timestamp && index > existing.index)
    ) {
      genericByKey.set(key, { draft, timestamp, index });
    }
  }
  for (const entry of genericByKey.values()) {
    reports.push(finalizeReport(entry.draft, currentHeadSha));
  }

  for (const { rule, patterns } of commentRuleEntries) {
    let best:
      | {
          comment: RawPrCommentForReport;
          index: number;
          timestamp: number;
        }
      | undefined;
    if (!patterns.marker) continue;
    for (let index = 0; index < comments.length; index += 1) {
      const comment = comments[index];
      if (comment === null || typeof comment !== 'object') continue;
      if (!matchesLoginFilter(rule.authorLogins, comment.author)) continue;
      const commentBody = typeof comment.body === 'string' ? comment.body : '';
      if (!patterns.marker.test(commentBody)) continue;
      const updatedScore = timestampScore(comment.updatedAt);
      const timestamp =
        updatedScore === Number.NEGATIVE_INFINITY
          ? timestampScore(comment.createdAt)
          : updatedScore;
      if (
        !best ||
        compareCommentRecency(
          timestamp,
          comment,
          index,
          best.timestamp,
          best.comment,
          best.index,
        ) > 0
      ) {
        best = { comment, index, timestamp };
      }
    }
    if (!best) continue;
    const { comment } = best;
    const commentBody = typeof comment.body === 'string' ? comment.body : '';
    const verdict = extractVerdict(patterns, commentBody);
    const findings = extractFindings(patterns, commentBody);
    const headSha = resolveHeadSha(patterns, commentBody, undefined);
    const summary = sanitizeSummary(
      matchCapture(patterns.summary, commentBody),
    );
    const updatedAt =
      sanitizeTimestamp(comment.updatedAt) ??
      sanitizeTimestamp(comment.createdAt);
    const url = sanitizeUrl(comment.url);
    const author = sanitizeAuthor(comment.author);
    const body = sanitizeExcerpt(commentBody);
    reports.push(
      finalizeReport(
        {
          id: `rule:${rule.id}`,
          name: sanitizeReportName(rule.name) ?? 'Automation report',
          source: 'bot_comment',
          status: statusFromVerdict(verdict, rule.statusMap),
          ...(verdict ? { verdict } : {}),
          ...(summary ? { summary } : {}),
          ...(findings ? { findings } : {}),
          ...(headSha ? { headSha } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          ...(url ? { url } : {}),
          ...(author ? { author } : {}),
          ...(body ? { body } : {}),
          ...(rule.sandboxedVerification
            ? { sandboxedVerification: true }
            : {}),
        },
        currentHeadSha,
      ),
    );
  }

  reports.sort((a, b) => {
    const rankDiff = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    const aTime = a.updatedAt ? Date.parse(a.updatedAt) : Number.NaN;
    const bTime = b.updatedAt ? Date.parse(b.updatedAt) : Number.NaN;
    const aHasTime = Number.isFinite(aTime);
    const bHasTime = Number.isFinite(bTime);
    if (aHasTime && bHasTime && aTime !== bTime) return bTime - aTime;
    if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;
    const nameDiff = compareText(a.name.toLowerCase(), b.name.toLowerCase());
    if (nameDiff !== 0) return nameDiff;
    return compareText(a.id, b.id);
  });
  return reports.slice(0, MAX_REPORTS);
}

interface WorkspaceConfigReadResult {
  text?: string;
  warning?: string;
}

function readBoundedWorkspaceConfig(
  filePath: string,
): WorkspaceConfigReadResult {
  const parentDir = path.dirname(filePath);
  try {
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return {
        warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: parent directory is not a regular directory.`,
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      return {
        warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: parent directory cannot be read.`,
      };
    }
  }
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: not a regular file.`,
      };
    }
    if (stat.size > MAX_CONFIG_BYTES) {
      return {
        warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: file exceeds ${MAX_CONFIG_BYTES} bytes.`,
      };
    }
    const chunkSize = 16 * 1024;
    const buffer = Buffer.alloc(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > MAX_CONFIG_BYTES) {
        return {
          warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: file exceeds ${MAX_CONFIG_BYTES} bytes.`,
        };
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    if (code === 'ELOOP') {
      return {
        warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: refusing to follow a symlink.`,
      };
    }
    return {
      warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: file cannot be read.`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close; the read result or warning is already chosen.
      }
    }
  }
}

function parseWorkspaceRuleList(text: string): {
  rawRules?: unknown[];
  warning?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: invalid JSON.`,
    };
  }
  if (Array.isArray(parsed)) {
    return { rawRules: parsed };
  }
  if (isPlainObject(parsed) && Array.isArray(parsed['rules'])) {
    return { rawRules: parsed['rules'] };
  }
  return {
    warning: `Ignoring ${WORKSPACE_CONFIG_RELATIVE_PATH}: expected an array of rules or { "rules": [...] }.`,
  };
}

export function loadPrAutomationReportRulesFromWorkspace(
  workspaceCwd: string,
  extraRules?: readonly unknown[],
): LoadPrAutomationReportRulesResult {
  const warnings: string[] = [];
  const rawRules: unknown[] = [];
  if (typeof workspaceCwd === 'string' && workspaceCwd.trim().length > 0) {
    const filePath = path.join(
      workspaceCwd,
      '.qwen',
      'pr-automation-reports.json',
    );
    const read = readBoundedWorkspaceConfig(filePath);
    if (read.warning) warnings.push(read.warning);
    if (read.text !== undefined) {
      const parsed = parseWorkspaceRuleList(read.text);
      if (parsed.warning) warnings.push(parsed.warning);
      if (parsed.rawRules) rawRules.push(...parsed.rawRules);
    }
  }
  if (Array.isArray(extraRules)) {
    rawRules.push(...extraRules);
  }
  const compiled = compilePrAutomationReportRules(rawRules);
  warnings.push(...compiled.warnings);
  return { rules: compiled.validRules, warnings };
}

const GH_AUTOMATION_REPORTS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                pageInfo { hasNextPage }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                    completedAt
                    title
                    summary
                    checkSuite {
                      app { name }
                      commit { oid }
                    }
                  }
                }
              }
            }
          }
        }
      }
      recentComments: comments(last: 100) {
        totalCount
        nodes {
          databaseId
          author { login }
          body
          createdAt
          updatedAt
          url
        }
      }
      earlyComments: comments(first: 100) {
        totalCount
        nodes {
          databaseId
          author { login }
          body
          createdAt
          updatedAt
          url
        }
      }
    }
  }
}`;

interface ParsedAutomationReportsData {
  headSha?: string;
  checkRuns: RawPrCheckRunForReport[];
  comments: RawPrCommentForReport[];
  warnings: string[];
}

type ParsedAutomationReportsResult =
  | { kind: 'ok'; data: ParsedAutomationReportsData }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      fromGraphqlPayload?: boolean;
    };

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function classifyGraphqlErrorMessage(
  message: string,
): GitHubPrActionFailureReason {
  if (isGitHubRateLimitMessage(message)) return 'rate_limited';
  if (/forbidden|resource not accessible|insufficient/i.test(message)) {
    return 'forbidden';
  }
  if (/could not resolve|not found/i.test(message)) return 'not_found';
  return 'failed';
}

function parsePrAutomationReportsResponse(
  stdout: string,
): ParsedAutomationReportsResult {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  if (!isPlainObject(payload)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  const errors = Array.isArray(payload['errors']) ? payload['errors'] : [];
  let firstErrorMessage: string | undefined;
  for (const entry of errors) {
    if (isPlainObject(entry) && typeof entry['message'] === 'string') {
      const clean = sanitizeBoundedText(entry['message'], 300);
      if (clean.length > 0) {
        firstErrorMessage = clean;
        break;
      }
    }
  }
  const data = payload['data'];
  const repository = isPlainObject(data) ? data['repository'] : undefined;
  const pr = isPlainObject(repository) ? repository['pullRequest'] : undefined;
  if (!isPlainObject(pr)) {
    if (firstErrorMessage) {
      return {
        kind: 'error',
        reason: classifyGraphqlErrorMessage(firstErrorMessage),
        message: firstErrorMessage,
        fromGraphqlPayload: true,
      };
    }
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
    };
  }

  const headShaRaw = pr['headRefOid'];
  const headSha =
    typeof headShaRaw === 'string' && isValidGitHubHeadSha(headShaRaw)
      ? headShaRaw
      : undefined;
  const warnings: string[] = [];
  if (firstErrorMessage) {
    warnings.push(`GitHub GraphQL returned partial data: ${firstErrorMessage}`);
  }

  const checkRuns: RawPrCheckRunForReport[] = [];
  const commits = pr['commits'];
  const commitNodes =
    isPlainObject(commits) && Array.isArray(commits['nodes'])
      ? commits['nodes']
      : [];
  const latestCommitNode = commitNodes[0];
  const latestCommit = isPlainObject(latestCommitNode)
    ? latestCommitNode['commit']
    : undefined;
  const rollup = isPlainObject(latestCommit)
    ? latestCommit['statusCheckRollup']
    : undefined;
  const contexts = isPlainObject(rollup) ? rollup['contexts'] : undefined;
  const contextNodes =
    isPlainObject(contexts) && Array.isArray(contexts['nodes'])
      ? contexts['nodes']
      : [];
  if (
    isPlainObject(contexts) &&
    isPlainObject(contexts['pageInfo']) &&
    contexts['pageInfo']['hasNextPage'] === true
  ) {
    warnings.push(
      'GitHub returned more than 100 check contexts; only the first 100 were inspected.',
    );
  }
  for (const node of contextNodes) {
    if (!isPlainObject(node)) continue;
    const name = stringField(node['name']);
    if (!name) continue;
    const output = isPlainObject(node['output']) ? node['output'] : undefined;
    const checkSuite = isPlainObject(node['checkSuite'])
      ? node['checkSuite']
      : undefined;
    const app =
      checkSuite && isPlainObject(checkSuite['app'])
        ? checkSuite['app']
        : undefined;
    const suiteCommit =
      checkSuite && isPlainObject(checkSuite['commit'])
        ? checkSuite['commit']
        : undefined;
    const title =
      stringField(node['title']) ??
      (output ? stringField(output['title']) : undefined);
    const summary =
      stringField(node['summary']) ??
      (output ? stringField(output['summary']) : undefined);
    const status = stringField(node['status']);
    const conclusion = stringField(node['conclusion']);
    const detailsUrl = stringField(node['detailsUrl']);
    const completedAt = stringField(node['completedAt']);
    const author = app ? stringField(app['name']) : undefined;
    const suiteHeadSha = suiteCommit
      ? stringField(suiteCommit['oid'])
      : undefined;
    checkRuns.push({
      name,
      ...(status ? { status } : {}),
      ...(conclusion ? { conclusion } : {}),
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(detailsUrl ? { detailsUrl } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(author ? { author } : {}),
      ...(suiteHeadSha ? { headSha: suiteHeadSha } : {}),
    });
  }

  const recentCommentsConnection = pr['recentComments'];
  if (
    isPlainObject(recentCommentsConnection) &&
    typeof recentCommentsConnection['totalCount'] === 'number' &&
    recentCommentsConnection['totalCount'] > 200
  ) {
    warnings.push(
      `GitHub returned ${recentCommentsConnection['totalCount']} comments; only the earliest and latest 100 were inspected.`,
    );
  }
  const comments: RawPrCommentForReport[] = [];
  const seenCommentKeys = new Set<string>();
  for (const field of [
    'comments',
    'recentComments',
    'earlyComments',
  ] as const) {
    const commentsNode = pr[field];
    const commentNodes =
      isPlainObject(commentsNode) && Array.isArray(commentsNode['nodes'])
        ? commentsNode['nodes']
        : [];
    for (const node of commentNodes) {
      if (!isPlainObject(node)) continue;
      const body = stringField(node['body']);
      if (body === undefined) continue;
      const authorNode = isPlainObject(node['author'])
        ? node['author']
        : undefined;
      const author = authorNode ? stringField(authorNode['login']) : undefined;
      const rawId = node['databaseId'];
      const id =
        typeof rawId === 'number' || typeof rawId === 'string'
          ? rawId
          : undefined;
      const createdAt = stringField(node['createdAt']);
      const updatedAt = stringField(node['updatedAt']);
      const url = stringField(node['url']);
      const dedupeKey =
        id !== undefined
          ? `id:${String(id)}`
          : `meta:${author ?? ''}|${createdAt ?? ''}|${updatedAt ?? ''}|${url ?? ''}|${body}`;
      if (seenCommentKeys.has(dedupeKey)) continue;
      seenCommentKeys.add(dedupeKey);
      comments.push({
        ...(id !== undefined ? { id } : {}),
        ...(author ? { author } : {}),
        body,
        ...(createdAt ? { createdAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        ...(url ? { url } : {}),
      });
    }
  }

  return {
    kind: 'ok',
    data: {
      ...(headSha ? { headSha } : {}),
      checkRuns,
      comments,
      warnings,
    },
  };
}

export async function fetchGitHubPrAutomationReports(
  prUrl: string,
  cwd: string,
  options?: FetchGitHubPrAutomationReportsOptions,
): Promise<FetchGitHubPrAutomationReportsResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Invalid GitHub pull request URL',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  let rules: PrAutomationReportRule[];
  let warnings: string[];
  if (options?.loadWorkspaceRules === false) {
    const compiled = compilePrAutomationReportRules(
      options.rules ? [...options.rules] : [],
    );
    rules = compiled.validRules;
    warnings = compiled.warnings;
  } else {
    const loaded = loadPrAutomationReportRulesFromWorkspace(
      cwd,
      options?.rules,
    );
    rules = loaded.rules;
    warnings = loaded.warnings;
  }

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const { error, stdout, stderr, aborted } = await runGhRaw(
    [
      'api',
      'graphql',
      ...hostArgs,
      '-f',
      `query=${GH_AUTOMATION_REPORTS_QUERY}`,
      '-f',
      `owner=${target.owner}`,
      '-f',
      `repo=${target.repo}`,
      '-F',
      `number=${target.number}`,
    ],
    cwd,
    childEnv,
    GH_AUTOMATION_REPORTS_TIMEOUT_MS,
    options?.signal,
  );
  if (error && (aborted || error.killed || !stdout.trim())) {
    return classifyGhFailure(
      Object.assign(error, { stderr }),
      'gh api graphql',
      GH_AUTOMATION_REPORTS_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }
  const parsed = parsePrAutomationReportsResponse(stdout);
  if (parsed.kind === 'error') {
    if (error && !parsed.fromGraphqlPayload) {
      return classifyGhFailure(
        Object.assign(error, { stderr }),
        'gh api graphql',
        GH_AUTOMATION_REPORTS_TIMEOUT_MS,
        childEnv,
        cwd,
      );
    }
    return {
      kind: 'error',
      reason: parsed.reason,
      message: parsed.message,
    };
  }
  const reports = extractPrAutomationReports(
    {
      ...(parsed.data.headSha ? { currentHeadSha: parsed.data.headSha } : {}),
      checkRuns: parsed.data.checkRuns,
      comments: parsed.data.comments,
    },
    rules,
  );
  return {
    kind: 'ok',
    reports,
    warnings: [...warnings, ...parsed.data.warnings],
  };
}
