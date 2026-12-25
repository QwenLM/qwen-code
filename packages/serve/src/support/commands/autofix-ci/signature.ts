/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  AUTOFIX_CI_BRANCH_PREFIX,
  AUTOFIX_CI_MARKER_VERSION,
  type CiOpenPr,
} from './types.js';
import {
  advanceTestExtendHead,
  applyTestRootAliases,
  CAST_ALIAS_POST_CAST_MEMBER_RE,
  CAST_ALIAS_ROOT_START_RE,
  castAliasTargetVar,
  clearCallableSkipAliasState,
  createCallableSkipAliasState,
  extractCallbackHeaderParams,
  hasOpenTestCallArgumentPhase,
  hasUnclosedParen,
  isCastAliasRhs,
  JS_SKIP_COMPUTED_OPTION_RE,
  JS_SKIP_OPTION_RE,
  optionTextHasAddedSkip,
  parseTestExtendHead,
  prepareSourceLines,
  registerTestRootAliases,
  scanJsTestCallsOnLine,
  testExtendRhsStatus,
  trackCallableSkipAliases,
  type TestCallOptionTracker,
} from './signature-test-calls.js';

export interface InfraClassification {
  isInfra: boolean;
  matchedPatterns: string[];
}

export interface FailureSignature {
  signatureKey: string;
  sig12: string;
  locus: string;
}

export interface ParsedAutofixCiMarker {
  version: string;
  branch: string;
  sig12: string;
  runId: number | null;
  workflowName?: string;
  workflowId?: number;
}

export interface DiffGuardrailInput {
  files: string[];
  additions: number;
  deletions: number;
  patch: string;
  protectedPaths: readonly string[];
  maxChangedFiles: number;
  maxNetLines: number;
  isRevert: boolean;
  binaryFiles?: string[];
  readSource?: (file: string) => string | null;
}

export type DiffGuardrailVerdict =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'diff_budget_exceeded'
        | 'protected_path_touched'
        | 'test_skip_detected';
      message: string;
    };

/**
 * Generic CI infrastructure failure patterns (repository- and language-agnostic).
 * All patterns avoid nested quantifiers so adversarial logs remain linear-time.
 */
const BUILTIN_INFRA_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: 'runner_connection_lost',
    re: /The runner has received a shutdown signal|lost communication with the server|runner(?:[^\n]{0,80})shutdown/i,
  },
  {
    label: 'disk_space_exhausted',
    re: /No space left on device|ENOSPC|System\.IO\.IOException: No space left/i,
  },
  {
    label: 'git_transport_or_checkout_rpc',
    re: /RPC failed; (?:curl|HTTP)|early EOF|index-pack failed|fatal: unable to access|Could not resolve host|Connection reset by peer|TLS handshake timeout/i,
  },
  {
    label: 'container_or_service_init',
    re: /Error response from daemon:|toomanyrequests: You have reached your pull rate limit|failed to initialize container|ImagePullBackOff/i,
  },
  {
    label: 'artifact_or_cache_service',
    re: /Failed to (?:upload|download) artifact|Unable to reserve cache|Service Unavailable \(503\)|502 Bad Gateway|504 Gateway Time-out/i,
  },
  {
    label: 'package_registry_transient',
    re: /ERR_PNPM_FETCH_5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|HTTP 50[234]\b/i,
  },
];

const MAX_CUSTOM_PATTERN_LENGTH = 200;
const MAX_CUSTOM_PATTERNS = 20;
const MAX_CUSTOM_BRACE_BOUND = 20;
const MAX_CUSTOM_NFA_STATES = 128;
const MAX_CUSTOM_NFA_STEPS_PER_PATTERN = 800_000;
const MAX_CUSTOM_NFA_TOTAL_STEPS = 2_000_000;
const MAX_CUSTOM_LINES = 200;
const MAX_CUSTOM_LINE_CHARS = 256;
const CUSTOM_PATTERN_SAMPLE_BYTES = 32_768;

type NfaAnchor = 'start' | 'end' | 'word' | 'nonword';
type NfaState =
  | { kind: 'pred'; test: (ch: string) => boolean; out: number }
  | { kind: 'anchor'; anchor: NfaAnchor; out: number }
  | { kind: 'split'; out1: number; out2: number }
  | { kind: 'match' };

interface LinearNfa {
  states: NfaState[];
  start: number;
  match: number;
}

type AstNode =
  | { kind: 'empty' }
  | { kind: 'pred'; test: (ch: string) => boolean }
  | { kind: 'anchor'; anchor: NfaAnchor }
  | { kind: 'seq'; items: AstNode[] }
  | { kind: 'alt'; branches: AstNode[] }
  | { kind: 'repeat'; body: AstNode; min: number; max: number | null };

const isWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95;
const isWsCode = (code: number): boolean =>
  code === 32 ||
  code === 9 ||
  code === 10 ||
  code === 13 ||
  code === 12 ||
  code === 11;
const isDigitCode = (code: number): boolean => code >= 48 && code <= 57;

const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && isWordCode(ch.charCodeAt(0));

/**
 * ECMAScript §22.2.2.8.2 non-Unicode `/i` canonicalization: folds via
 * single-character `toUpperCase()`, never crossing from non-ASCII (`>=128`)
 * into ASCII (`<128`) and never using multi-character expansions like `ß -> SS`.
 */
function ecmascriptCanonical(ch: string): string {
  const up = ch.toUpperCase();
  if (up.length !== 1) return ch;
  const srcCode = ch.charCodeAt(0);
  const upCode = up.charCodeAt(0);
  if (srcCode >= 128 && upCode < 128) return ch;
  return up;
}

function escapeCharPred(
  pattern: string,
  pos: number,
  inClass: boolean,
): { test: (ch: string) => boolean; nextPos: number; literal?: string } | null {
  if (pos >= pattern.length) return null;
  const esc = pattern[pos]!;
  if (esc === 's')
    return { test: (c) => isWsCode(c.charCodeAt(0)), nextPos: pos + 1 };
  if (esc === 'S')
    return { test: (c) => !isWsCode(c.charCodeAt(0)), nextPos: pos + 1 };
  if (esc === 'd')
    return { test: (c) => isDigitCode(c.charCodeAt(0)), nextPos: pos + 1 };
  if (esc === 'D')
    return { test: (c) => !isDigitCode(c.charCodeAt(0)), nextPos: pos + 1 };
  if (esc === 'w')
    return { test: (c) => isWordCode(c.charCodeAt(0)), nextPos: pos + 1 };
  if (esc === 'W')
    return { test: (c) => !isWordCode(c.charCodeAt(0)), nextPos: pos + 1 };
  let ch = esc;
  let nextPos = pos + 1;
  if (inClass && esc === 'b') ch = '\b';
  else if (esc === 'n') ch = '\n';
  else if (esc === 'r') ch = '\r';
  else if (esc === 't') ch = '\t';
  else if (esc === 'f') ch = '\f';
  else if (esc === 'v') ch = '\v';
  else if (esc === '0') ch = '\0';
  else if (esc === 'x') {
    const hex = pattern.slice(pos + 1, pos + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
    ch = String.fromCharCode(Number.parseInt(hex, 16));
    nextPos = pos + 3;
  } else if (esc === 'u') {
    const hex = pattern.slice(pos + 1, pos + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    ch = String.fromCharCode(Number.parseInt(hex, 16));
    nextPos = pos + 5;
  } else if (!inClass && /[1-9]/.test(esc)) {
    return null;
  }
  const canon = ecmascriptCanonical(ch);
  return {
    test: (c) => ecmascriptCanonical(c) === canon,
    nextPos,
    literal: ch,
  };
}

function compileLinearNfa(pattern: string): LinearNfa | null {
  let i = 0;

  const parseCharClass = (): AstNode | null => {
    i++; // consume '['
    let negated = false;
    if (pattern[i] === '^') {
      negated = true;
      i++;
    }
    // Precompute O(1) ASCII 128-byte bitmap + O(1) non-ASCII canonical Set
    // (plus bounded wide-range / shorthand fallbacks) with exact ECMAScript `/i`
    // canonicalization so large character classes stay O(1) per char.
    const ascii = new Uint8Array(128);
    const nonAsciiChars = new Set<string>();
    const nonAsciiPreds: Array<(ch: string) => boolean> = [];
    const seenShorthands = new Set<string>();
    const markChar = (ch: string) => {
      const code = ch.charCodeAt(0);
      if (code < 128) {
        ascii[code] = 1;
        const lo = ch.toLowerCase().charCodeAt(0);
        const up = ch.toUpperCase().charCodeAt(0);
        if (lo < 128) ascii[lo] = 1;
        if (up < 128) ascii[up] = 1;
      } else {
        nonAsciiChars.add(ecmascriptCanonical(ch));
      }
    };
    const markPred = (key: string, fn: (ch: string) => boolean) => {
      if (seenShorthands.has(key)) return;
      seenShorthands.add(key);
      for (let c = 0; c < 128; c++) {
        if (fn(String.fromCharCode(c))) ascii[c] = 1;
      }
      nonAsciiPreds.push(fn);
    };

    while (i < pattern.length && pattern[i] !== ']') {
      let startLit: string | undefined;
      let startPred: ((ch: string) => boolean) | null = null;
      let startKey = '';
      if (pattern[i] === '\\') {
        startKey = `\\${pattern[i + 1] ?? ''}`;
        const res = escapeCharPred(pattern, i + 1, true);
        if (!res) return null;
        startPred = res.test;
        startLit = res.literal;
        i = res.nextPos;
      } else {
        startLit = pattern[i]!;
        i++;
      }
      if (
        startLit !== undefined &&
        pattern[i] === '-' &&
        i + 1 < pattern.length &&
        pattern[i + 1] !== ']'
      ) {
        i++; // consume '-'
        let endLit: string | undefined;
        if (pattern[i] === '\\') {
          const res = escapeCharPred(pattern, i + 1, true);
          if (!res || res.literal === undefined) return null;
          endLit = res.literal;
          i = res.nextPos;
        } else {
          endLit = pattern[i]!;
          i++;
        }
        const lo = startLit.charCodeAt(0);
        const hi = endLit.charCodeAt(0);
        if (lo > hi) return null;
        for (let code = lo; code <= Math.min(hi, 127); code++) {
          markChar(String.fromCharCode(code));
        }
        if (hi >= 128) {
          const nonAsciiLo = Math.max(lo, 128);
          if (hi - nonAsciiLo <= 512) {
            for (let code = nonAsciiLo; code <= hi; code++) {
              nonAsciiChars.add(ecmascriptCanonical(String.fromCharCode(code)));
            }
          } else {
            if (nonAsciiPreds.length >= 8) return null;
            const loHex = `\\u${nonAsciiLo.toString(16).padStart(4, '0')}`;
            const hiHex = `\\u${hi.toString(16).padStart(4, '0')}`;
            const rangeRe = new RegExp(`[${loHex}-${hiHex}]`, 'i');
            nonAsciiPreds.push((c) => rangeRe.test(c));
          }
        }
      } else if (startLit !== undefined) {
        markChar(startLit);
      } else if (startPred) {
        markPred(startKey, startPred);
      }
    }
    if (pattern[i] !== ']') return null;
    i++; // consume ']'
    if (negated) {
      for (let c = 0; c < 128; c++) ascii[c] = ascii[c] ? 0 : 1;
    }
    const hasNonAsciiChars = nonAsciiChars.size > 0;
    const hasNonAsciiPreds = nonAsciiPreds.length > 0;
    return {
      kind: 'pred',
      test: (c) => {
        const code = c.charCodeAt(0);
        if (code < 128) return ascii[code] === 1;
        let matched = false;
        if (hasNonAsciiChars && nonAsciiChars.has(ecmascriptCanonical(c))) {
          matched = true;
        }
        if (!matched && hasNonAsciiPreds) {
          matched = nonAsciiPreds.some((fn) => fn(c));
        }
        return negated ? !matched : matched;
      },
    };
  };

  const parseAtom = (): AstNode | null => {
    if (i >= pattern.length) return null;
    const ch = pattern[i]!;
    if (ch === ')' || ch === '|') return null;
    if (ch === '^') {
      i++;
      return { kind: 'anchor', anchor: 'start' };
    }
    if (ch === '$') {
      i++;
      return { kind: 'anchor', anchor: 'end' };
    }
    if (ch === '.') {
      i++;
      return { kind: 'pred', test: (c) => c !== '\n' && c !== '\r' };
    }
    if (ch === '[') return parseCharClass();
    if (ch === '(') {
      i++;
      if (pattern[i] === '?') {
        if (pattern[i + 1] !== ':') return null;
        i += 2;
      }
      const inner = parseAlt();
      if (!inner || pattern[i] !== ')') return null;
      i++;
      return inner;
    }
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === 'b') {
        i += 2;
        return { kind: 'anchor', anchor: 'word' };
      }
      if (next === 'B') {
        i += 2;
        return { kind: 'anchor', anchor: 'nonword' };
      }
      const res = escapeCharPred(pattern, i + 1, false);
      if (!res) return null;
      i = res.nextPos;
      return { kind: 'pred', test: res.test };
    }
    if (ch === '*' || ch === '+' || ch === '?') return null;
    i++;
    const canon = ecmascriptCanonical(ch);
    return { kind: 'pred', test: (c) => ecmascriptCanonical(c) === canon };
  };

  const parseQuant = (): AstNode | null => {
    const atom = parseAtom();
    if (!atom) return null;
    const ch = pattern[i];
    if (ch === '*' || ch === '+' || ch === '?') {
      if (atom.kind === 'anchor') return null;
      i++;
      if (pattern[i] === '?') i++; // lazy modifier does not change boolean match
      return {
        kind: 'repeat',
        body: atom,
        min: ch === '+' ? 1 : 0,
        max: ch === '?' ? 1 : null,
      };
    }
    if (ch === '{') {
      const brace = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (brace) {
        if (atom.kind === 'anchor') return null;
        const min = Number.parseInt(brace[1]!, 10);
        const unbounded = brace[2] === ',';
        const max = unbounded
          ? null
          : brace[3]
            ? Number.parseInt(brace[3], 10)
            : min;
        if (
          min > MAX_CUSTOM_BRACE_BOUND ||
          (max !== null && (max > MAX_CUSTOM_BRACE_BOUND || max < min))
        ) {
          return null;
        }
        i += brace[0].length;
        if (pattern[i] === '?') i++;
        return { kind: 'repeat', body: atom, min, max };
      }
    }
    return atom;
  };

  const parseSeq = (): AstNode | null => {
    const items: AstNode[] = [];
    while (i < pattern.length && pattern[i] !== ')' && pattern[i] !== '|') {
      const node = parseQuant();
      if (!node) return null;
      items.push(node);
    }
    if (items.length === 0) return { kind: 'empty' };
    return items.length === 1 ? items[0]! : { kind: 'seq', items };
  };

  const parseAlt = (): AstNode | null => {
    const first = parseSeq();
    if (!first) return null;
    const branches: AstNode[] = [first];
    while (i < pattern.length && pattern[i] === '|') {
      i++;
      const next = parseSeq();
      if (!next) return null;
      branches.push(next);
    }
    return branches.length === 1 ? first : { kind: 'alt', branches };
  };

  const ast = parseAlt();
  if (!ast || i !== pattern.length) return null;

  // Build Thompson NFA from AST with strict state cap so runtime is O(states * len).
  const states: NfaState[] = [];
  const addState = (state: NfaState): number => {
    if (states.length >= MAX_CUSTOM_NFA_STATES) return -1;
    states.push(state);
    return states.length - 1;
  };

  const emit = (node: AstNode, next: number): number => {
    if (next < 0) return -1;
    switch (node.kind) {
      case 'empty':
        return next;
      case 'pred':
        return addState({ kind: 'pred', test: node.test, out: next });
      case 'anchor':
        return addState({ kind: 'anchor', anchor: node.anchor, out: next });
      case 'seq': {
        let target = next;
        for (let idx = node.items.length - 1; idx >= 0; idx--) {
          target = emit(node.items[idx]!, target);
          if (target < 0) return -1;
        }
        return target;
      }
      case 'alt': {
        let cur = emit(node.branches[node.branches.length - 1]!, next);
        for (let idx = node.branches.length - 2; idx >= 0; idx--) {
          const left = emit(node.branches[idx]!, next);
          if (left < 0 || cur < 0) return -1;
          cur = addState({ kind: 'split', out1: left, out2: cur });
        }
        return cur;
      }
      case 'repeat': {
        let tail = next;
        if (node.max === null) {
          const splitId = addState({ kind: 'split', out1: -1, out2: next });
          if (splitId < 0) return -1;
          const loopStart = emit(node.body, splitId);
          if (loopStart < 0) return -1;
          (
            states[splitId] as { kind: 'split'; out1: number; out2: number }
          ).out1 = loopStart;
          tail = splitId;
        } else {
          for (let k = node.max - node.min; k > 0; k--) {
            const opt = emit(node.body, tail);
            if (opt < 0) return -1;
            tail = addState({ kind: 'split', out1: opt, out2: tail });
            if (tail < 0) return -1;
          }
        }
        for (let k = node.min; k > 0; k--) {
          tail = emit(node.body, tail);
          if (tail < 0) return -1;
        }
        return tail;
      }
      default:
        return -1;
    }
  };

  const match = addState({ kind: 'match' });
  const start = emit(ast, match);
  if (start < 0) return null;
  return { states, start, match };
}

function testLinearNfa(
  nfa: LinearNfa,
  text: string,
  visited = new Uint32Array(nfa.states.length),
  budget?: { remaining: number },
): boolean {
  visited.fill(0);
  let gen = 0;
  let current: number[] = [];
  let next: number[] = [];
  const stack: number[] = [];
  const states = nfa.states;
  const matchState = nfa.match;

  const checkAnchor = (anchor: NfaAnchor, pos: number): boolean => {
    if (anchor === 'start') return pos === 0;
    if (anchor === 'end') return pos === text.length;
    const boundary = isWordChar(text[pos - 1]) !== isWordChar(text[pos]);
    return anchor === 'word' ? boundary : !boundary;
  };

  const addClosure = (list: number[], id: number, pos: number): boolean => {
    stack.length = 0;
    stack.push(id);
    while (stack.length > 0) {
      if (budget && --budget.remaining <= 0) return false;
      const cur = stack.pop()!;
      if (visited[cur] === gen) continue;
      visited[cur] = gen;
      if (cur === matchState) return true;
      const st = states[cur]!;
      if (st.kind === 'split') {
        stack.push(st.out2, st.out1);
      } else if (st.kind === 'anchor') {
        if (checkAnchor(st.anchor, pos)) stack.push(st.out);
      } else {
        list.push(cur);
      }
    }
    return false;
  };

  gen++;
  if (addClosure(current, nfa.start, 0)) return true;

  for (let pos = 0; pos < text.length; pos++) {
    if (budget && budget.remaining <= 0) return false;
    const ch = text[pos]!;
    next.length = 0;
    gen++;
    for (let idx = 0; idx < current.length; idx++) {
      if (budget && --budget.remaining <= 0) return false;
      const st = states[current[idx]!]!;
      if (st.kind === 'pred' && st.test(ch)) {
        if (addClosure(next, st.out, pos + 1)) return true;
      }
    }
    if (addClosure(next, nfa.start, pos + 1)) return true;
    const swap = current;
    current = next;
    next = swap;
  }
  return false;
}

function hasUnsafeBacktrackingConstructs(trimmed: string): boolean {
  // Reject nested quantifiers (e.g. `(a+)+`, `(a|aa)+`, `(a?a?)+`),
  // adjacent quantifiers, and repeated `.*` / `[\s\S]*` wildcards.
  const groupStack: Array<{ hasQuantifierOrAlt: boolean }> = [];
  let inCharClass = false;
  let wildcardStars = 0;
  let prevToken: 'none' | 'lparen' | 'quantifier' | 'wildcard' | 'other' =
    'none';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) return true;
      i++;
      prevToken = 'other';
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        prevToken = 'other';
      }
      continue;
    }
    if (ch === '[') {
      if (trimmed.slice(i, i + 6) === '[\\s\\S]') {
        i += 5;
        prevToken = 'wildcard';
        continue;
      }
      inCharClass = true;
      prevToken = 'other';
      continue;
    }
    if (ch === '.') {
      prevToken = 'wildcard';
      continue;
    }
    if (ch === '(') {
      groupStack.push({ hasQuantifierOrAlt: false });
      prevToken = 'lparen';
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      if (!closed) return true;
      const next = trimmed[i + 1];
      const repeating = next === '+' || next === '*' || next === '{';
      const optional = next === '?';
      if (repeating && closed.hasQuantifierOrAlt) return true;
      if (
        groupStack.length > 0 &&
        (closed.hasQuantifierOrAlt || repeating || optional)
      ) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
      prevToken = 'other';
      continue;
    }
    if (ch === '?') {
      if (prevToken === 'lparen') {
        if (trimmed[i + 1] !== ':') return true;
        i++;
        prevToken = 'other';
        continue;
      }
      const next = trimmed[i + 1];
      if (next === '+' || next === '*' || next === '{') return true;
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
      prevToken = 'quantifier';
      continue;
    }
    if (ch === '|') {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
      prevToken = 'other';
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      const next = trimmed[i + 1];
      if (
        (ch === '+' || ch === '*') &&
        (next === '+' || next === '*' || next === '{')
      ) {
        return true;
      }
      if (
        prevToken === 'wildcard' &&
        (ch === '*' || ch === '+' || /^\{\d+,\}/.test(trimmed.slice(i)))
      ) {
        wildcardStars++;
        if (wildcardStars > 2) return true;
        if (
          trimmed.slice(i + 1).startsWith('.*') ||
          trimmed.slice(i + 1).startsWith('[\\s\\S]*')
        ) {
          return true;
        }
      }
      if (ch === '{') {
        const brace = /^\{(\d+)(,(\d*))?\}/.exec(trimmed.slice(i));
        if (brace) i += brace[0].length - 1;
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
      prevToken = 'quantifier';
      continue;
    }
    prevToken = 'other';
  }
  return inCharClass || groupStack.length !== 0;
}

function compileValidatedCustomRegex(pattern: string): LinearNfa | null {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_PATTERN_LENGTH) return null;
  if (hasUnsafeBacktrackingConstructs(trimmed)) return null;
  // Reject patterns that are pure repeated `.*` / `[\s\S]*` / `.{0,}`, or
  // trivial exponential shapes like `a{0,9}`×N, `a?`×N, or `(a|a)`×N.
  if (/(?:(?:\.|\[\\s\\S\])(?:\*|\+|\{\d+,\})){2,}/.test(trimmed)) return null;
  if ((trimmed.match(/\{\d+,\d*\}/g)?.length ?? 0) > 6) return null;
  if ((trimmed.match(/\?/g)?.length ?? 0) > 6) return null;
  if ((trimmed.match(/\|/g)?.length ?? 0) > 12) return null;
  try {
    new RegExp(trimmed, 'i');
  } catch {
    return null;
  }
  const nfa = compileLinearNfa(trimmed);
  if (!nfa) return null;
  // Reject vacuous/catch-all patterns (e.g. `.*`, `.+`, `..`, `\S`, `\w`, `^`)
  // that would misclassify ordinary test output as infrastructure noise.
  if (
    testLinearNfa(nfa, '') ||
    testLinearNfa(nfa, 'ok') ||
    testLinearNfa(nfa, 'PASS 1/1') ||
    testLinearNfa(nfa, '00')
  ) {
    return null;
  }
  return nfa;
}

/**
 * Validates untrusted user/workspace infrastructure patterns and ensures they
 * compile into a bounded linear-time Thompson NFA (zero backtracking / ReDoS).
 */
export function isSafeCustomRegex(pattern: string): boolean {
  return compileValidatedCustomRegex(pattern) !== null;
}

export function classifyInfraFailure(
  text: string,
  extraPatterns: readonly string[] = [],
): InfraClassification {
  const sample = text.length > 200_000 ? text.slice(-200_000) : text;
  const matched: string[] = [];
  for (const { label, re } of BUILTIN_INFRA_PATTERNS) {
    if (re.test(sample)) {
      matched.push(label);
    }
  }
  const customSample =
    sample.length > CUSTOM_PATTERN_SAMPLE_BYTES
      ? sample.slice(-CUSTOM_PATTERN_SAMPLE_BYTES)
      : sample;
  const customLines: string[] = [];
  for (const rawLine of customSample.split('\n').slice(-MAX_CUSTOM_LINES)) {
    if (rawLine.length <= MAX_CUSTOM_LINE_CHARS) {
      customLines.push(rawLine);
      continue;
    }
    const tabIdx = rawLine.indexOf('\t');
    const body = (tabIdx !== -1 ? rawLine.slice(tabIdx + 1) : rawLine).replace(
      /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\s+/,
      '',
    );
    customLines.push(
      body.slice(0, MAX_CUSTOM_LINE_CHARS),
      body.slice(-MAX_CUSTOM_LINE_CHARS),
    );
  }
  const compiledExtras: Array<{ trimmed: string; nfa: LinearNfa }> = [];
  for (const raw of extraPatterns.slice(0, MAX_CUSTOM_PATTERNS)) {
    const trimmed = raw.trim();
    const nfa = compileValidatedCustomRegex(trimmed);
    if (nfa) compiledExtras.push({ trimmed, nfa });
  }
  // Fair per-pattern share of the total step budget so early multi-branch
  // patterns can never starve later patterns from matching trailing error lines.
  const perPatternCap =
    compiledExtras.length > 0
      ? Math.min(
          MAX_CUSTOM_NFA_STEPS_PER_PATTERN,
          Math.max(
            50_000,
            Math.floor(MAX_CUSTOM_NFA_TOTAL_STEPS / compiledExtras.length),
          ),
        )
      : 0;
  for (const { trimmed, nfa } of compiledExtras) {
    const scratch = new Uint32Array(nfa.states.length);
    const budget = { remaining: perPatternCap };
    // Scan newest (trailing) lines first where CI failure messages appear so
    // long prefix output cannot exhaust the step budget before the error line.
    for (let idx = customLines.length - 1; idx >= 0; idx--) {
      if (testLinearNfa(nfa, customLines[idx]!, scratch, budget)) {
        matched.push(`custom:${trimmed}`);
        break;
      }
    }
  }
  return {
    isInfra: matched.length > 0,
    matchedPatterns: matched,
  };
}

/**
 * Normalize a failure locus so ephemeral details (timestamps, line/column numbers,
 * absolute runner checkout prefixes, temp paths) do not fragment identical failures.
 */
function normalizeLocus(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(
      /(^|[:>\s(])\/(?:home|Users|runner|workspace|github|tmp)\/[^\s:'"]*\//g,
      '$1',
    )
    .replace(/:\d+(?::\d+)?\b/g, '')
    .replace(/\(\d+,\d+\)/g, '')
    .replace(/\b0x[0-9a-f]{6,}\b/gi, '<hex>')
    .replace(/\s+/g, ' ')
    .slice(0, 180)
    .toLowerCase();
}

const LOCUS_EXTRACTORS: ReadonlyArray<(line: string) => string | null> = [
  // Vitest / Jest: "FAIL src/foo.test.ts > suite > test" or "FAIL src/foo.test.ts"
  // (a `❯` stack frame carries :line:col and must not win over the suite header)
  (line) => {
    if (/^\s*❯\s+\S+:\d+(?::\d+)?\s*$/.test(line)) return null;
    const m = /^\s*(?:FAIL|❯)\s+(\S+\.[A-Za-z0-9]+(?:\s+>\s+.+)?)\s*$/.exec(
      line,
    );
    return m ? `test:${m[1]!.trim()}` : null;
  },
  // Pytest: "FAILED tests/test_foo.py::test_bar"
  (line) => {
    const m = /^\s*FAILED\s+([^\s]+::[^\s]+)/.exec(line);
    return m ? `pytest:${m[1]}` : null;
  },
  // Go test: "--- FAIL: TestSomething (0.01s)"
  (line) => {
    const m = /^\s*---\s+FAIL:\s+([^\s(]+)/.exec(line);
    return m ? `gotest:${m[1]}` : null;
  },
  // Rust / Cargo test: "test module::case ... FAILED"
  (line) => {
    const m = /^\s*test\s+([A-Za-z0-9_:]+)\s+\.\.\.\s+FAILED\b/.exec(line);
    return m ? `cargo:${m[1]}` : null;
  },
  // Maven / JUnit: "[ERROR]   MyTest.testMethod:42 ..." or "[ERROR] Failures: MyTest"
  (line) => {
    const m =
      /\[ERROR\]\s+([A-Za-z0-9_$.]+#[A-Za-z0-9_$]+|[A-Za-z0-9_$.]+\.[A-Za-z0-9_$]+:\d+)/.exec(
        line,
      );
    return m ? `junit:${m[1]}` : null;
  },
  // TypeScript compiler: "src/file.ts(12,5): error TS2345: ..."
  (line) => {
    const marker = ': error TS';
    for (
      let markerIdx = line.indexOf(marker);
      markerIdx >= 0;
      markerIdx = line.indexOf(marker, markerIdx + 1)
    ) {
      if (line[markerIdx - 1] !== ')') continue;
      const digits = /^(\d+)/.exec(line.slice(markerIdx + marker.length));
      if (!digits) continue;
      const close = markerIdx - 1;
      const open = line.lastIndexOf('(', close);
      if (open < 0 || close - open > 64) continue;
      if (!/^\d+,\d+$/.test(line.slice(open + 1, close))) continue;
      let fileStart = open;
      while (fileStart > 0 && !/[\s()]/.test(line[fileStart - 1]!)) {
        fileStart--;
      }
      const file = line.slice(fileStart, open);
      if (file && file.length <= 512 && /\.[cm]?tsx?$/.test(file)) {
        return `tsc:${file}:TS${digits[1]}`;
      }
    }
    return null;
  },
];

const GENERIC_EXIT_ERROR_RE = /^Process completed with exit code \d+\.?$/i;

function extractGhErrorLocus(line: string): string | null {
  const m = /##\[error\](.+)$/.exec(line);
  if (!m) return null;
  const text = m[1]!.trim();
  // `tailJob` ends at the runner's generic exit-code annotation; it says
  // nothing about which failure occurred inside the job.
  if (GENERIC_EXIT_ERROR_RE.test(text)) return null;
  return `gh_error:${m[1]}`;
}

const MAX_LOCUS_LINE_CHARS = 1024;

export function extractFailureLocus(
  logText: string,
  failedStepName: string,
): string {
  const lines = logText.split('\n').flatMap((rawLine) => {
    // Strip optional job-name prefix from `tailJob` ("job name\tcontent")
    const tabIdx = rawLine.indexOf('\t');
    const content = tabIdx >= 0 ? rawLine.slice(tabIdx + 1) : rawLine;
    // Strip leading ISO timestamp if present (e.g., "2026-12-19T00:00:00.000Z ")
    const cleaned = content.replace(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/,
      '',
    );
    if (cleaned.length <= MAX_LOCUS_LINE_CHARS) return [cleaned];
    return [
      cleaned.slice(0, MAX_LOCUS_LINE_CHARS),
      cleaned.slice(-MAX_LOCUS_LINE_CHARS),
    ];
  });
  const scan = (includeGhError: boolean): string | null => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const cleaned = lines[i]!;
      for (const extract of LOCUS_EXTRACTORS) {
        const hit = extract(cleaned);
        if (hit) return hit;
      }
      if (includeGhError) {
        const hit = extractGhErrorLocus(cleaned);
        if (hit) return hit;
      }
    }
    return null;
  };
  const locus = scan(false) ?? scan(true);
  if (locus) return normalizeLocus(locus);
  const fallback = failedStepName.trim() || 'unknown_step';
  return normalizeLocus(`step:${fallback}`);
}

export function computeFailureSignature(input: {
  workflowName: string;
  jobName: string;
  locus: string;
}): FailureSignature {
  const wf = input.workflowName.trim().toLowerCase() || 'workflow';
  const job = input.jobName.trim().toLowerCase() || 'job';
  const locus = normalizeLocus(input.locus || 'unknown');
  const signatureKey = `${wf}::${job}::${locus}`;
  const sig12 = createHash('sha256')
    .update(signatureKey)
    .digest('hex')
    .slice(0, 12);
  return { signatureKey, sig12, locus };
}

export function formatAutofixCiMarker(input: {
  branch: string;
  sig12: string;
  runId: number;
  workflowName?: string;
  workflowId?: number;
}): string {
  const escapeHyphenRuns = (s: string) =>
    s.replace(/--+/g, (run) => '%2D'.repeat(run.length));
  const safeBranch = escapeHyphenRuns(
    encodeURIComponent(input.branch).replace(/%2F/gi, '/'),
  );
  const wf = input.workflowName?.trim()
    ? ` wf=${escapeHyphenRuns(encodeURIComponent(input.workflowName.trim()))}`
    : '';
  const wfid =
    typeof input.workflowId === 'number' &&
    Number.isSafeInteger(input.workflowId) &&
    input.workflowId > 0
      ? ` wfid=${input.workflowId}`
      : '';
  return `<!-- qwen-autofix-ci:${AUTOFIX_CI_MARKER_VERSION} branch=${safeBranch} sig=${input.sig12} run=${input.runId}${wf}${wfid} -->`;
}

const MARKER_GLOBAL_RE =
  /<!--\s*qwen-autofix-ci:(v\d+)\s+branch=([^\s>]+)\s+sig=([0-9a-f]{8,16})(?:\s+run=(\d+))?(?:\s+wf=([^\s>]+))?(?:\s+wfid=(\d+))?\s*-->/gi;

export function stripAutofixCiMarkers(text: string): string {
  return text.replace(/<!--[^>\n]{0,300}qwen-autofix-ci[^>\n]{0,300}-->/gi, '');
}

/**
 * Parses the authoritative trailing `qwen-autofix-ci` marker from a PR body.
 * Matching the last marker prevents untrusted summary text earlier in the body
 * from spoofing signature or branch identity.
 */
export function parseAutofixCiMarker(
  body: string,
): ParsedAutofixCiMarker | null {
  let last: RegExpExecArray | null = null;
  MARKER_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKER_GLOBAL_RE.exec(body)) !== null) {
    last = match;
  }
  if (!last) return null;
  const runId = last[4] ? Number.parseInt(last[4], 10) : null;
  let branch = last[2]!;
  try {
    branch = decodeURIComponent(branch);
  } catch {
    // Keep raw token if malformed percent-escape.
  }
  let workflowName: string | undefined;
  if (last[5]) {
    try {
      const decoded = decodeURIComponent(last[5]).trim();
      if (decoded) workflowName = decoded;
    } catch {
      workflowName = last[5].trim() || undefined;
    }
  }
  const parsedWorkflowId = last[6] ? Number.parseInt(last[6], 10) : null;
  const workflowId =
    parsedWorkflowId !== null &&
    Number.isSafeInteger(parsedWorkflowId) &&
    parsedWorkflowId > 0
      ? parsedWorkflowId
      : undefined;
  return {
    version: last[1]!,
    branch,
    sig12: last[3]!.toLowerCase(),
    runId: runId !== null && Number.isSafeInteger(runId) ? runId : null,
    ...(workflowName ? { workflowName } : {}),
    ...(workflowId !== undefined ? { workflowId } : {}),
  };
}

const TRUSTED_PR_AUTHOR_ASSOCIATIONS = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);

export function isAutofixCiPr(
  pr: Pick<CiOpenPr, 'headRefName' | 'body'>,
): boolean {
  return pr.headRefName.startsWith(AUTOFIX_CI_BRANCH_PREFIX);
}

/**
 * Restricts dedupe, open-PR caps, and stale-draft reconciliation to PRs created
 * on an `autofix-ci/` branch by a repository maintainer/collaborator (or
 * explicitly tracked in local state), failing closed when authorAssociation is
 * absent or untrusted.
 */
export function isTrustedAutofixCiPr(
  pr: Pick<CiOpenPr, 'number' | 'headRefName' | 'body' | 'authorAssociation'>,
  persistedOpenPrNumbers?: ReadonlySet<number>,
): boolean {
  if (!isAutofixCiPr(pr)) return false;
  if (persistedOpenPrNumbers?.has(pr.number)) return true;
  if (!pr.authorAssociation) return false;
  return TRUSTED_PR_AUTHOR_ASSOCIATIONS.has(pr.authorAssociation.toUpperCase());
}

export function extractSigFromPr(
  pr: Pick<CiOpenPr, 'headRefName' | 'body'>,
): string | null {
  const marker = parseAutofixCiMarker(pr.body);
  if (marker) return marker.sig12;
  if (pr.headRefName.startsWith(AUTOFIX_CI_BRANCH_PREFIX)) {
    const m = /^autofix-ci\/[a-z0-9._-]+-([0-9a-f]{8,12})-[0-9a-f]{7,}$/i.exec(
      pr.headRefName,
    );
    if (m) return m[1]!.toLowerCase();
  }
  return null;
}

export function prMatchesSignature(
  pr: Pick<CiOpenPr, 'headRefName' | 'body'>,
  sig12: string,
): boolean {
  const prSig = extractSigFromPr(pr);
  if (!prSig) return false;
  const target = sig12.toLowerCase();
  return (
    target === prSig || target.startsWith(prSig) || prSig.startsWith(target)
  );
}

/**
 * Simple linear-time glob matcher supporting `*`, `**`, and `?` over POSIX paths.
 * Avoids RegExp backtracking on untrusted file paths.
 */
export function matchGlobPath(filePath: string, pattern: string): boolean {
  const normFile = filePath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+/g, '/');
  const normPattern = pattern
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+/g, '/');
  if (!normPattern) return false;

  const fileParts = normFile.split('/');
  const patParts = normPattern.split('/');

  const matchSegment = (seg: string, pat: string): boolean => {
    let si = 0;
    let pi = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (si < seg.length) {
      if (pi < pat.length && (pat[pi] === '?' || pat[pi] === seg[si])) {
        si++;
        pi++;
      } else if (pi < pat.length && pat[pi] === '*') {
        starIdx = pi;
        matchIdx = si;
        pi++;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx++;
        si = matchIdx;
      } else {
        return false;
      }
    }
    while (pi < pat.length && pat[pi] === '*') pi++;
    return pi === pat.length;
  };

  // Iterative DP over path segments to guarantee O(F * P) time.
  const rows = patParts.length + 1;
  const cols = fileParts.length + 1;
  const dp = new Uint8Array(rows * cols);
  dp[0] = 1;
  for (let p = 1; p <= patParts.length; p++) {
    if (patParts[p - 1] === '**') {
      dp[p * cols] = dp[(p - 1) * cols]!;
    }
  }
  for (let p = 1; p <= patParts.length; p++) {
    const pat = patParts[p - 1]!;
    for (let f = 1; f <= fileParts.length; f++) {
      if (pat === '**') {
        dp[p * cols + f] =
          dp[(p - 1) * cols + f]! || dp[p * cols + (f - 1)]! ? 1 : 0;
      } else if (matchSegment(fileParts[f - 1]!, pat)) {
        dp[p * cols + f] = dp[(p - 1) * cols + (f - 1)]!;
      }
    }
  }
  return dp[patParts.length * cols + fileParts.length] === 1;
}

const UNDER_TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|specs?)\//i;
const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const JS_TS_TEST_FILE_RE =
  /(?:^|\/)(?:test\.[cm]?[jt]sx?|test-[^/]+\.[cm]?[jt]sx?|[^/]+[-_]test\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
const isJsTsTestFile = (file: string): boolean =>
  JS_TS_EXT_RE.test(file) &&
  (JS_TS_TEST_FILE_RE.test(file) || UNDER_TEST_DIR_RE.test(file));

const BRACKET_SKIP_KEYS = new Set(['skip', 'todo', 'skipIf', 'runIf']);
const REGEX_START_PREV_RE =
  /(?:[=([{,;:!?&|~+\-*^%>/]|\b(?:return|case|throw|in|of|else)|\b(?:if|while|for)\s*\([^()\n]*\))$/;

interface LineSanitizeOptions {
  isPython: boolean;
  isRust: boolean;
  isGo: boolean;
  isJsTs: boolean;
  inTemplate: boolean;
  templateBraceDepths: number[];
  inGoRawString: boolean;
  inBlockComment: boolean;
  inPyTripleQuote: '"""' | "'''" | null;
}

function findRegexLiteralEnd(src: string, startSlash: number): number {
  let j = startSlash + 1;
  let inClass = false;
  while (j < src.length) {
    const rc = src[j]!;
    if (rc === '\\' && j + 1 < src.length) {
      j += 2;
      continue;
    }
    if (rc === '[') inClass = true;
    else if (rc === ']') inClass = false;
    else if (rc === '/' && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j]!)) j++;
      return j;
    }
    j++;
  }
  return -1;
}

/**
 * Single-pass lexical sanitizer for an added diff line: tracks multiline block
 * comments, Python triple-quoted strings, JS template `${...}` expressions,
 * Go raw strings, regex literals (only when validly closed on the line and not
 * JSX `</Tag>`), Rust lifetimes, and bracket skip keys (`['skip']`).
 */
function stripCommentsAndMaskStrings(
  line: string,
  opts: LineSanitizeOptions,
): {
  text: string;
  inTemplate: boolean;
  templateBraceDepths: number[];
  inGoRawString: boolean;
  inBlockComment: boolean;
  inPyTripleQuote: '"""' | "'''" | null;
} {
  const { isPython, isRust, isGo, isJsTs } = opts;
  let src = line;
  let inTemplate = opts.inTemplate;
  let inGoRawString = opts.inGoRawString;
  let inBlockComment = opts.inBlockComment;
  let inPyTripleQuote = opts.inPyTripleQuote;
  const templateBraceDepths = [...opts.templateBraceDepths];

  if (!isPython && !inTemplate && !inGoRawString && !inBlockComment) {
    if (/^\s*\*(?:\s|$|\/)/.test(src)) {
      const closeIdx = src.indexOf('*/');
      if (closeIdx !== -1) {
        src = src.slice(closeIdx + 2);
      } else if (/^\s*\*\s+(?:@\w|[A-Z][a-z]+(?:[:\s]|$))/.test(src)) {
        return {
          text: '',
          inTemplate: false,
          templateBraceDepths,
          inGoRawString: false,
          inBlockComment: false,
          inPyTripleQuote: null,
        };
      }
    }
  }

  let out = '';
  let i = 0;

  const scanTemplateBody = (): void => {
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\' && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (c === '`') {
        out += '`';
        i++;
        inTemplate = false;
        return;
      }
      if (c === '$' && src[i + 1] === '{') {
        out += ' ';
        i += 2;
        inTemplate = false;
        templateBraceDepths.push(1);
        return;
      }
      i++;
    }
    inTemplate = true;
  };

  if (inPyTripleQuote) {
    while (i < src.length && !src.startsWith(inPyTripleQuote, i)) {
      if (src[i] === '\\' && i + 1 < src.length) i += 2;
      else i++;
    }
    if (!src.startsWith(inPyTripleQuote, i)) {
      return {
        text: '',
        inTemplate: false,
        templateBraceDepths,
        inGoRawString: false,
        inBlockComment: false,
        inPyTripleQuote,
      };
    }
    i += 3;
    out += '""';
    inPyTripleQuote = null;
  } else if (inGoRawString) {
    while (i < src.length && src[i] !== '`') i++;
    if (i < src.length) {
      out += '`';
      i++;
      inGoRawString = false;
    }
  } else if (inTemplate) {
    scanTemplateBody();
  }

  while (i < src.length) {
    const ch = src[i]!;
    if (inBlockComment) {
      if (ch === '*' && src[i + 1] === '/') {
        inBlockComment = false;
        out += ' ';
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (isPython && ch === '#') break;
    if (!isPython && ch === '/' && src[i + 1] === '/') break;
    if (!isPython && ch === '/' && src[i + 1] === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]!++;
      } else if (ch === '}') {
        const top = templateBraceDepths[templateBraceDepths.length - 1]! - 1;
        if (top === 0) {
          templateBraceDepths.pop();
          out += ' ';
          i++;
          scanTemplateBody();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top;
      }
    }
    // JS/TS regex literal `/.../`: require a non-empty valid prefix token and
    // an actual closing `/` on this line so JSX `</...>` and leading `/ 2`
    // continuation divisions are never mistaken for regex literals.
    if (isJsTs && ch === '/' && src[i + 1] !== '/' && src[i + 1] !== '*') {
      const trimmedPrev = out.trimEnd();
      if (
        trimmedPrev.length > 0 &&
        !trimmedPrev.endsWith('<') &&
        !/(?:\+\+|--)$/.test(trimmedPrev) &&
        !/(?:\.|\?\.|#)\s*(?:return|case|throw|in|of|else)$/.test(
          trimmedPrev,
        ) &&
        REGEX_START_PREV_RE.test(trimmedPrev)
      ) {
        const endIdx = findRegexLiteralEnd(src, i);
        if (endIdx !== -1) {
          out += '/ /';
          i = endIdx;
          continue;
        }
      }
    }
    // Python triple-quoted strings `"""..."""` / `'''...'''` (may span lines).
    if (
      isPython &&
      (ch === '"' || ch === "'") &&
      src[i + 1] === ch &&
      src[i + 2] === ch
    ) {
      const triple = (ch + ch + ch) as '"""' | "'''";
      out += '""';
      i += 3;
      while (i < src.length && !src.startsWith(triple, i)) {
        if (src[i] === '\\' && i + 1 < src.length) i += 2;
        else i++;
      }
      if (src.startsWith(triple, i)) {
        i += 3;
      } else {
        inPyTripleQuote = triple;
      }
      continue;
    }
    // Rust lifetime `'a` / `'static` vs char literal `'x'` / `'\n'`.
    if (isRust && ch === "'") {
      const isCharLit =
        (src[i + 1] === '\\' && i + 2 < src.length) ||
        (i + 2 < src.length && src[i + 2] === "'");
      if (!isCharLit) {
        out += ch;
        i++;
        continue;
      }
    }
    // Go raw backtick strings do not process `\` escapes and can span lines.
    if (isGo && ch === '`') {
      out += '`';
      i++;
      while (i < src.length && src[i] !== '`') i++;
      if (i < src.length) {
        out += '`';
        i++;
      } else {
        inGoRawString = true;
      }
      continue;
    }
    // JS/TS template strings: scan body so `${...}` code stays visible.
    if (!isPython && ch === '`') {
      const trimmedOut = out.trimEnd();
      const afterBracket = trimmedOut.endsWith('[');
      const startBody = i + 1;
      out += '`';
      i++;
      if (afterBracket) {
        let closeIdx = startBody;
        let hasInterp = false;
        while (closeIdx < src.length && src[closeIdx] !== '`') {
          if (src[closeIdx] === '\\' && closeIdx + 1 < src.length) {
            closeIdx += 2;
            continue;
          }
          if (src[closeIdx] === '$' && src[closeIdx + 1] === '{') {
            hasInterp = true;
            break;
          }
          closeIdx++;
        }
        if (!hasInterp && closeIdx < src.length && src[closeIdx] === '`') {
          const lit = src.slice(startBody, closeIdx);
          if (BRACKET_SKIP_KEYS.has(lit)) out += lit;
          out += '`';
          i = closeIdx + 1;
          continue;
        }
      }
      scanTemplateBody();
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const afterBracket = out.trimEnd().endsWith('[');
      const startBody = i + 1;
      out += quote;
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < src.length) i += 2;
        else i++;
      }
      if (afterBracket && i < src.length) {
        const lit = src.slice(startBody, i);
        if (BRACKET_SKIP_KEYS.has(lit)) out += lit;
      } else if (i < src.length) {
        const lit = src.slice(startBody, i);
        if (BRACKET_SKIP_KEYS.has(lit) && /^\s*:/.test(src.slice(i + 1))) {
          out += lit;
        }
      }
      if (i < src.length) {
        out += quote;
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return {
    text: out,
    inTemplate,
    templateBraceDepths,
    inGoRawString,
    inBlockComment,
    inPyTripleQuote,
  };
}

const JS_SKIP_SHORTHAND_LINE_RE =
  /=\s*\{\s*(?:[^{},]*,\s*)*(?:skip|todo|skipIf|runIf|fixme)\s*(?=\s*[,}])/;

const JS_SKIP_ALIAS_RE =
  /(?:^|[;\s{(=!:,&?>)[\]}])(?:(?:const|let|var)\s*\{\s*(?:[^{}]*,\s*)?(?:skip|todo|skipIf|runIf|fixme)\b[^{}]*\}\s*(?::\s*[A-Za-z_$][\w$]*)?\s*=\s*\(?\s*(?:it|test|describe|suite|t|ctx|context|this)\b|(?:<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>\s*)?(?:it|test|describe|suite|t|ctx|context|this)(?:\s+(?:as|satisfies)\s+(?:\([^()\n]*\)|[^;()\n])+)?\s*\)*\s*!*\s*(?:\??\.\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\]))(?!\s*\(\s*[+-]?(?:\d|\.\d))/;

const JS_SKIP_ASSIGN_RE =
  /(?:^|[;\s{])(?:(?:(?:const|let|var)\s+)?(?:skip|todo|skipIf|runIf|fixme)\b|(?:[A-Za-z_$][\w$]*|this)(?:\s*(?:(?:\?\.|\.)\s*[A-Za-z_$][\w$]*|\[\s*['"`][^'"`]*['"`]\s*\]))*\s*(?:(?:\?\.|\.)\s*['"`]?|\[\s*['"`]?)(?:skip|todo|skipIf|runIf|fixme)['"`]?)\s*\]?\s*(?:\|\||&&|\?\?)?\s*=(?!=)\s*(?!\{[^;{}]*\})(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|void\s+0\b|NaN\b|!\s*1|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S/;

const PENDING_TEST_ROOT_RE =
  /(?:^|[;\s{(=!:,&?>)[\]}])(?:it|test|describe|suite)(?:\s*\??\.\s*(?:concurrent|sequential|describe))*\s*\??\.?\s*$/;
const PENDING_TEST_CONTEXT_RE =
  /(?:^|[;\s{(=!:,&?>)[\]}])(?:t|ctx|context|this)\s*$/;
const PENDING_ROOT_SKIP_RE =
  /^\s*(?:\??\.?\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])/;
const PENDING_CONTEXT_SKIP_RE =
  /^\s*(?:(?:\?\.|\.)\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])(?:\s*\?\.\s*)?\s*(?:\((?!\s*[+-]?(?:\d|\.\d))|`|<|\.\s*(?:each|for)\b)/;
const PENDING_CALLBACK_CONTEXT_SKIP_RE =
  /^\s*(?:(?:\?\.|\.)\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])(?:\s*\?\.\s*)?\s*(?:\(|`|<|\.\s*(?:each|for)\b)/;
const PENDING_CONTEXT_DOT_RE =
  /(?:^|[;\s{(=!:,&?>)[\]}])(?:t|ctx|context|this)\s*(?:\?\.|\.)\s*$/;
const PENDING_LONE_DOT_RE = /^\s*(?:\?\.|\.)\s*$/;
const PENDING_BARE_SKIP_LINE_RE =
  /^\s*(?:\?\.|\.)?\s*(?:skip|todo|skipIf|runIf|fixme)\b(?:\s*\?\.\s*)?\s*$/;
const PENDING_BARE_CONTEXT_SKIP_RE =
  /^\s*(?:(?:\?\.|\.)\s*)?(?:skip|todo|skipIf|runIf|fixme)\b(?:\s*\?\.\s*)?\s*(?:\((?!\s*[+-]?(?:\d|\.\d))|`|<|\.\s*(?:each|for)\b)/;
const PENDING_CALLBACK_BARE_CONTEXT_SKIP_RE =
  /^\s*(?:(?:\?\.|\.)\s*)?(?:skip|todo|skipIf|runIf|fixme)\b(?:\s*\?\.\s*)?\s*(?:\(|`|<|\.\s*(?:each|for)\b)/;
const PENDING_CONTEXT_SKIP_KEY_RE =
  /^\s*(?:(?:\?\.|\.)\s*)?(?:skip|todo|skipIf|runIf|fixme)\b(?:\s*\?\.\s*)?\s*$/;
const PENDING_TEST_SKIP_ACCESS_RE =
  /(?:^|[;\s{(=!:,&?>)[\]}])(?:(?:it|test|describe|suite)(?:\s*\??\.\s*(?:concurrent|sequential|describe))*|(?:t|ctx|context|this))\s*(?:(?:\?\.|\.)\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])\s*$/;
const PENDING_CALL_OPEN_RE =
  /^\s*(?:(?:\?\.|\.)\s*(?:each|for)\b|(?:\?\.\s*)?(?:`|\(|<))/;
const TEST_OR_HOOK_CALL_RE =
  /\b(?:test|it|describe|suite|beforeEach|afterEach|before|after)\b[\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/;

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function findFirstCallbackIndex(line: string): number {
  const call =
    /\b(?:test|it|describe|suite)\b[\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.exec(
      line,
    );
  const start = call ? call.index : 0;
  let parenDepth = 0;
  let braceDepth = 0;
  for (let i = start; i < line.length; i++) {
    const ch = line[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (
      (ch === '>' && line[i - 1] === '=') ||
      /\bfunction\b/.test(line.slice(i, i + 8))
    ) {
      if (parenDepth <= 1 && braceDepth === 0) return i;
      if (ch === 'f') i += 7;
    }
  }
  return -1;
}

function isCallbackParameterOccurrence(
  line: string,
  nameStart: number,
  nameEnd: number,
): boolean {
  const open = line.lastIndexOf('(', nameStart);
  if (open < 0) return false;
  let depth = 0;
  let close = -1;
  for (let i = open; i < line.length; i++) {
    if (line[i] === '(') depth++;
    else if (line[i] === ')') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0 || nameEnd > close) return false;
  const after = line.slice(close + 1);
  return /^\s*(?::[^=;{}]*)?\s*(?:=>|\{)/.test(after);
}

function isStandaloneCallbackParamLine(line: string): boolean {
  return /^\s*(?:\.\.\.)?[A-Za-z_$][\w$]*\s*(?::[^,)]*)?(?:=[^,)]*)?,?\s*$/.test(
    line,
  );
}

function lineSuppliesOptionBindingBefore(
  line: string,
  name: string,
  cutoff: number,
): boolean {
  const re = new RegExp(
    `(?<![\\w$])(?:this\\s*\\.\\s*)?${escapeRegExp(name)}(?![\\w$])`,
    'g',
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (cutoff >= 0 && m.index >= cutoff) return false;
    if (
      m.index > 0 &&
      line[m.index - 1] === '.' &&
      line.slice(Math.max(0, m.index - 3), m.index) !== '...'
    ) {
      continue;
    }
    const nameStart = m.index + m[0].length - name.length;
    const before = line.slice(0, nameStart);
    const after = line.slice(m.index + m[0].length);
    if (isCallbackParameterOccurrence(line, nameStart, m.index + m[0].length)) {
      continue;
    }
    if (/^\s*(?:\.|\?\.\s*(?!\()|\[)/.test(after)) continue;
    if (/^\s*:/.test(after) && /[{,]\s*$/.test(before)) continue;
    return true;
  }
  return false;
}

function hasNamedContextSkipAccess(
  names: Iterable<string>,
  line: string,
): boolean {
  for (const name of names) {
    const re = new RegExp(
      `(?<![\\w$.])(${escapeRegExp(name)})\\s*(?:(?:\\?\\.|\\.)\\s*(?:skip|todo|skipIf|runIf|fixme)\\b|(?:\\?\\.)?\\s*\\[\\s*['"\`](?:skip|todo|skipIf|runIf|fixme)['"\`]\\s*\\])(?:\\s*\\?\\.\\s*)?\\s*(?:\\(|\`|<|\\.\\s*(?:each|for)\\b)`,
    );
    if (re.test(line)) return true;
  }
  return false;
}

function getVisibleCallbackContextNames(
  scopes: Array<{ names: string[]; shadows?: string[]; depth: number }>,
  lineNames: string[],
  lineShadows: string[],
): Set<string> {
  const hidden = new Set<string>(lineShadows);
  const visible = new Set<string>();
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i]!;
    if (scope.shadows) {
      for (const name of scope.shadows) hidden.add(name);
    }
    for (const name of scope.names) {
      if (!hidden.has(name)) visible.add(name);
    }
  }
  for (const name of lineNames) {
    if (!hidden.has(name)) visible.add(name);
  }
  return visible;
}

function hasScopedNamedContextSkipAccess(
  scopes: Array<{ names: string[]; shadows?: string[]; depth: number }>,
  lineNames: string[],
  lineShadows: string[],
  line: string,
): boolean {
  const visible = getVisibleCallbackContextNames(
    scopes,
    lineNames,
    lineShadows,
  );
  return visible.size > 0 && hasNamedContextSkipAccess(visible, line);
}

const JS_SKIP_SHORTHAND_MEMBER_RE =
  /^\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?\s*(?=[,}]|$)/;
const JS_OBJECT_LITERAL_OPEN_RE =
  /(?:=\s*\{|\breturn\s*\{|\?\s*\{|(?:&&|\|\|)\s*\{)/;
const JS_PAREN_OBJECT_OPEN_RE = /(?:,\s*\{|\(\s*\(?\s*\(?\s*\{)/;
const JS_SKIP_BRACKET_KEY_LINE_RE =
  /^\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*,?\s*$/;

const SHORTHAND_OBJECT_BLOCK_RE = /\{([^{}]*)\}/g;
const SHORTHAND_OBJECT_CONTENT_RE =
  /(?:^|,)\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?\s*(?=\s*(?:,|$))/;
const SHORTHAND_SINGLE_CONTENT_RE =
  /^\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?\s*,?\s*$/;
const SKIP_ONLY_PROPERTY_CONTENT_RE =
  /^\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?\s*:\s*[^,{}]+,?\s*$/;

function isSkipOnlyOptionContent(content: string): boolean {
  return (
    SHORTHAND_SINGLE_CONTENT_RE.test(content) ||
    SKIP_ONLY_PROPERTY_CONTENT_RE.test(content)
  );
}
const SHORTHAND_ASSIGN_RE =
  /(?:^|[;,{]\s*)(?:(?:const|let|var)\s+)?(?:[A-Za-z_$][\w$]*\s*\.\s*)*([A-Za-z_$][\w$]*)\s*(?::\s*[^=,;]+?)?\s*(?:(?:\|\||&&|\?\?)=|=(?!=))/g;
const SHORTHAND_TEST_CALL_RE =
  /\b(?:test|it|describe|suite)\b[\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/g;
const SHORTHAND_GUARD_CALL_RE = /\b(?:expect|assert)\s*\(/g;
const SHORTHAND_AFTER_PARAM_RE =
  /\s*(?:[=:](?:[^),]|<[^<>]*>)*)?\)+\s*(?::[^;\n]*)?(?:=>|\{)/y;
const JS_DESTRUCTURE_PARAM_CLOSE_RE =
  /\}\s*(?:(?:[=:](?:[^),]|<[^<>]*>)*|,\s*(?:\.\.\.)?[A-Za-z_$][\w$]*[^)]*))?\)+\s*(?::[^;\n]*)?(?:=>|\{)/;

function isSkipDestructuringParameter(line: string): boolean {
  return (
    /\((?:[^()]|\([^()]*\))*\{\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)\b[^{}]*\}\s*(?::[^)]*)?\)\s*=>/.test(
      line,
    ) ||
    /\bfunction\b[^(]*\([^)]*\{\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)\b[^{}]*\}/.test(
      line,
    )
  );
}

function extractOpenAssignmentVar(line: string): string | null {
  const trimmed = line.trimEnd();
  if (
    line.includes(';') ||
    (line.includes('=>') && !trimmed.endsWith('=>')) ||
    /[{}]\s*$/.test(trimmed)
  ) {
    return null;
  }
  let target: string | null = null;
  SHORTHAND_ASSIGN_RE.lastIndex = 0;
  for (
    let m = SHORTHAND_ASSIGN_RE.exec(line);
    m;
    m = SHORTHAND_ASSIGN_RE.exec(line)
  ) {
    target = m[1]!;
    if (m[0].length === 0) SHORTHAND_ASSIGN_RE.lastIndex++;
  }
  return target;
}

function extractOpenFunctionVar(line: string): string | null {
  const decl =
    /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\s*\([^)]*\)\s*(?::[^=;{}]*)?\{\s*$/.exec(
      line,
    );
  if (decl) return decl[1]!;
  const fnExpr =
    /(?:^|[;{}]|\bexport\s+(?:default\s+)?)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?\s*=\s*(?:async\s+)?function\b[^{}]*\{\s*$/.exec(
      line,
    );
  if (fnExpr) return fnExpr[1]!;
  const arrow =
    /(?:^|[;{}]|\bexport\s+(?:default\s+)?)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?\s*=\s*(?:async\s+)?(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>\s*)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?=>\s*\{\s*$/.exec(
      line,
    );
  return arrow?.[1] ?? null;
}

function findMatchingDelimiter(
  text: string,
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts;
}

function collectDestructureNames(pattern: string, names: string[]): void {
  const trimmed = pattern.trim().replace(/^\.\.\./, '');
  if (!trimmed) return;
  const open = trimmed[0];
  if (open !== '{' && open !== '[') {
    const simple = /^([A-Za-z_$][\w$]*)/.exec(trimmed);
    if (simple?.[1]) names.push(simple[1]);
    return;
  }
  const close = open === '{' ? '}' : ']';
  const end = findMatchingDelimiter(trimmed, 0, open, close);
  const inner = end >= 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  for (const part of splitTopLevelCommas(inner)) {
    const item = part.trim();
    if (!item) continue;
    if (open === '[') {
      collectDestructureNames(item, names);
      continue;
    }
    if (item.startsWith('...')) {
      const rest = /^\.\.\.\s*([A-Za-z_$][\w$]*)/.exec(item);
      if (rest?.[1]) names.push(rest[1]);
      continue;
    }
    if (item.startsWith('[')) {
      const keyEnd = findMatchingDelimiter(item, 0, '[', ']');
      if (keyEnd >= 0) {
        const after = item.slice(keyEnd + 1).trim();
        if (after.startsWith(':')) {
          collectDestructureNames(after.slice(1), names);
        }
      }
      continue;
    }
    let depth = 0;
    let colon = -1;
    let equals = -1;
    for (let i = 0; i < item.length; i++) {
      const ch = item[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0) {
        if (ch === ':' && colon < 0) colon = i;
        else if (ch === '=' && equals < 0) equals = i;
        if (colon >= 0 && equals >= 0) break;
      }
    }
    if (colon >= 0 && (equals < 0 || colon < equals)) {
      collectDestructureNames(item.slice(colon + 1), names);
      continue;
    }
    const simple = /^([A-Za-z_$][\w$]*)/.exec(item);
    if (simple?.[1]) names.push(simple[1]);
  }
}

function extractParameterNamesFromList(list: string): string[] {
  const names: string[] = [];
  for (const segment of splitTopLevelCommas(list)) {
    const trimmed = segment.trim();
    const simple = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(trimmed);
    if (simple?.[1]) {
      names.push(simple[1]);
      continue;
    }
    if (/^[{[]/.test(trimmed)) {
      collectDestructureNames(trimmed, names);
    }
  }
  return names;
}

function extractFunctionParameterNames(line: string): string[] {
  const names = new Set<string>();
  for (const re of [
    /\bfunction\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/g,
    /(?:^|[^=\w])\(([^()]*)\)\s*(?::[^=;{}]+)?=>/g,
    /(?:^|[^=\w])([A-Za-z_$][\w$]*)\s*=>/g,
    /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g,
  ]) {
    re.lastIndex = 0;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (m[1]) {
        if (re.source.includes('catch')) names.add(m[1]);
        else
          for (const name of extractParameterNamesFromList(m[1]))
            names.add(name);
      }
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return [...names];
}

function lineHasTruthyOptionProperty(line: string): boolean {
  return (
    JS_SKIP_OPTION_RE.test(line) ||
    (line.includes('[') && JS_SKIP_COMPUTED_OPTION_RE.test(line))
  );
}

const JS_OPTION_PROPERTY_LINE_START_RE =
  /^\s*(?:\[\s*[^\]]+\s*\]|['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?)\s*:/;

function isBareOptionPropertyLine(line: string): boolean {
  return (
    JS_OPTION_PROPERTY_LINE_START_RE.test(line) &&
    lineHasTruthyOptionProperty(line)
  );
}

function isObjectUnclosedFrom(line: string, braceIndex: number): boolean {
  let depth = 0;
  for (let i = braceIndex; i < line.length; i++) {
    if (line[i] === '{') depth++;
    else if (line[i] === '}') {
      depth--;
      if (depth <= 0) return false;
    }
  }
  return depth > 0;
}

function appendOptionFrameLine(
  frame: { text: string; addedByChar: boolean[] },
  line: string,
  isAdded: boolean,
): void {
  frame.text += `\n${line}`;
  frame.addedByChar.push(false);
  for (let i = 0; i < line.length; i++) frame.addedByChar.push(isAdded);
}

function findOptionObjectOpen(
  line: string,
  currentFunctionVar: string | null,
): {
  owner: string | null;
  braceIndex: number;
  kind: 'assign' | 'return' | 'arrow';
} | null {
  const assign =
    /(?:^|[;{}])\s*(?:(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+)?(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?\s*(?:(?:\|\||&&|\?\?)=|=(?!=))\s*[^;{}]*?\{/.exec(
      line,
    );
  if (assign) {
    return {
      owner: assign[1]!,
      braceIndex: assign.index + assign[0].lastIndexOf('{'),
      kind: 'assign',
    };
  }
  const ret = /\breturn\s*[^;{}]*?\{/.exec(line);
  if (ret) {
    return {
      owner: currentFunctionVar,
      braceIndex: ret.index + ret[0].lastIndexOf('{'),
      kind: 'return',
    };
  }
  const arrowParen =
    /^\s*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:<[^<>]*(?:<[^<>]*>[^<>]*)*>\s*)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\(?\s*(?:[A-Za-z_$][\w$.]*\s*\()?\s*\{/.exec(
      line,
    );
  if (arrowParen) {
    return {
      owner: arrowParen[1]!,
      braceIndex: line.lastIndexOf('{'),
      kind: 'arrow',
    };
  }
  return null;
}

type OptionBinding = { tainted: boolean; added: boolean; depth: number };
type OptionBindingRestore = {
  name: string;
  prev: OptionBinding | null;
  scopeDepth: number;
};
type PendingDestructure = {
  phase: 'pattern' | 'tail' | 'rhs';
  opener: '{' | '[';
  pattern: string;
  patternDepth: number;
  names: string[];
  tail: string;
  rhs: string;
  rhsDepth: number;
  depth: number;
  added: boolean;
};

type PendingAssignCall = {
  args: string;
  parenDepth: number;
  depth: number;
  added: boolean;
};

type OptionBindingState = {
  bindings: Map<string, OptionBinding>;
  restores: OptionBindingRestore[];
  pendingDestructure: PendingDestructure | null;
  pendingAssignCall: PendingAssignCall | null;
};

function createOptionBindingState(): OptionBindingState {
  return {
    bindings: new Map(),
    restores: [],
    pendingDestructure: null,
    pendingAssignCall: null,
  };
}

function clearOptionBindingState(state: OptionBindingState): void {
  state.bindings.clear();
  state.restores.length = 0;
  state.pendingDestructure = null;
  state.pendingAssignCall = null;
}

function restoreOptionBindingsToDepth(
  state: OptionBindingState,
  targetDepth: number,
): void {
  for (const [name, binding] of [...state.bindings]) {
    if (binding.depth > targetDepth) state.bindings.delete(name);
  }
  while (
    state.restores.length > 0 &&
    state.restores[state.restores.length - 1]!.scopeDepth > targetDepth
  ) {
    const entry = state.restores.pop()!;
    const current = state.bindings.get(entry.name);
    if (current && current.depth >= entry.scopeDepth) {
      state.bindings.delete(entry.name);
    }
    if (entry.prev && !state.bindings.has(entry.name)) {
      state.bindings.set(entry.name, { ...entry.prev });
    }
  }
}

function declareOptionBinding(
  state: OptionBindingState,
  name: string,
  depth: number,
): void {
  const prev = state.bindings.get(name);
  if (prev) {
    if (depth > prev.depth) {
      state.restores.push({
        name,
        prev: { ...prev },
        scopeDepth: depth,
      });
    }
    state.bindings.delete(name);
  }
  state.bindings.set(name, { tainted: false, added: false, depth });
}

function assignOptionBinding(
  state: OptionBindingState,
  name: string,
  depth: number,
): void {
  const existing = state.bindings.get(name);
  if (existing) {
    existing.tainted = false;
    existing.added = false;
  } else {
    state.bindings.set(name, { tainted: false, added: false, depth });
  }
}

function taintOptionBinding(
  state: OptionBindingState,
  name: string,
  depth: number,
  isAdded: boolean,
): void {
  const existing = state.bindings.get(name);
  if (existing) {
    existing.tainted = true;
    existing.added = existing.added || isAdded;
  } else {
    state.bindings.set(name, { tainted: true, added: isAdded, depth });
  }
}

function braceDeltaBefore(line: string, index: number): number {
  let depth = 0;
  for (let i = 0; i < index; i++) {
    if (line[i] === '{') depth++;
    else if (line[i] === '}') depth--;
  }
  return depth;
}

function findAssignInTail(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (depth === 0 && (ch === ';' || ch === ')')) return -2;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (ch === '=' && depth === 0) {
      const prev = text[i - 1] ?? '';
      const next = text[i + 1] ?? '';
      if ('=!<>'.includes(prev) || next === '=' || next === '>') continue;
      return i;
    }
  }
  return -1;
}

type OptionDeclarationStart =
  | { kind: 'destructure'; openIndex: number }
  | { kind: 'typed'; name: string; colonIndex: number; index: number };

function findOptionDeclarationStart(
  line: string,
): OptionDeclarationStart | null {
  const decl =
    /(?:^|[;{}])\s*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+/.exec(
      line,
    );
  if (!decl) return null;
  let i = decl.index + decl[0].length;
  let depth = 0;
  let atDeclaratorStart = true;
  while (i < line.length) {
    if (depth > 0) {
      const ch = line[i]!;
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (atDeclaratorStart) {
      while (i < line.length && /\s/.test(line[i]!)) i++;
      if (i >= line.length) return null;
      const ch = line[i]!;
      if (ch === ';') return null;
      if (ch === '{' || ch === '[') {
        return { kind: 'destructure', openIndex: i };
      }
      const typed = /^([A-Za-z_$][\w$]*)\s*:/.exec(line.slice(i));
      if (typed) {
        return {
          kind: 'typed',
          name: typed[1]!,
          colonIndex: i + typed[0].length - 1,
          index: i,
        };
      }
      atDeclaratorStart = false;
    }
    const ch = line[i]!;
    if (ch === ';') return null;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (ch === ',') atDeclaratorStart = true;
    i++;
  }
  return null;
}

function findAssignmentDestructureOpen(line: string): number | null {
  const match = /(?:^|[;{}])\s*\(\s*(\{|\[)/.exec(line);
  if (!match) return null;
  return match.index + match[0].length - 1;
}

function destructureTargetNames(pattern: string, opener: '{' | '['): string[] {
  if (opener === '[') {
    const names: string[] = [];
    collectDestructureNames(pattern, names);
    return [...new Set(names)];
  }
  const close = findMatchingDelimiter(pattern, 0, '{', '}');
  const inner = close >= 0 ? pattern.slice(1, close) : pattern.slice(1);
  const names: string[] = [];
  for (const part of splitTopLevelCommas(inner)) {
    const rest = /^\.\.\.\s*([A-Za-z_$][\w$]*)/.exec(part.trim());
    if (rest?.[1]) names.push(rest[1]);
  }
  return [...new Set(names)];
}

function consumeDestructurePattern(
  pending: PendingDestructure,
  chunk: string,
): number {
  const close = pending.opener === '{' ? '}' : ']';
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i]!;
    pending.pattern += ch;
    if (ch === pending.opener) pending.patternDepth++;
    else if (ch === close) {
      pending.patternDepth--;
      if (pending.patternDepth === 0) return i;
    }
  }
  return -1;
}

function finishPendingDestructure(
  state: OptionBindingState,
  pending: PendingDestructure,
): void {
  const spread = spreadTaintFromBindings(pending.rhs, state);
  const reference = referenceTaintFromBindings(pending.rhs, state);
  const hasTaint =
    lineHasTruthyOptionProperty(pending.rhs) || spread.hit || reference.hit;
  const added = pending.added || spread.added || reference.added;
  for (const name of pending.names) {
    declareOptionBinding(state, name, pending.depth);
    if (hasTaint) taintOptionBinding(state, name, pending.depth, added);
  }
}

function consumeDestructureRhs(
  state: OptionBindingState,
  pending: PendingDestructure,
  chunk: string,
): boolean {
  let consumed = '';
  for (const ch of chunk) {
    if ('([{'.includes(ch)) pending.rhsDepth++;
    else if (')]}'.includes(ch)) {
      pending.rhsDepth = Math.max(0, pending.rhsDepth - 1);
    }
    consumed += ch;
    if (ch === ';' && pending.rhsDepth === 0) {
      pending.rhs += consumed;
      finishPendingDestructure(state, pending);
      return true;
    }
  }
  pending.rhs += consumed;
  if (pending.rhsDepth !== 0) return false;
  const trimmed = pending.rhs.trim();
  if (!trimmed) return false;
  const last = trimmed[trimmed.length - 1]!;
  if ('.,?:+-*/%&|^!~=<>([{'.includes(last)) return false;
  if (
    /(?:^|\s)(?:as|satisfies|typeof|keyof|new|await|return|in|instanceof)$/.test(
      trimmed,
    )
  ) {
    return false;
  }
  finishPendingDestructure(state, pending);
  return true;
}

function finishPendingDestructureTail(
  state: OptionBindingState,
  pending: PendingDestructure,
  chunk: string,
): boolean {
  const combined = pending.tail ? `${pending.tail}\n${chunk}` : chunk;
  const eq = findAssignInTail(combined);
  if (eq === -2) {
    pending.names = [];
    return true;
  }
  if (eq < 0) {
    pending.phase = 'tail';
    pending.tail = combined;
    return false;
  }
  pending.phase = 'rhs';
  return consumeDestructureRhs(state, pending, combined.slice(eq + 1));
}

function applyObjectAssignArgs(
  state: OptionBindingState,
  args: string,
  depth: number,
  added: boolean,
): void {
  let nesting = 0;
  let comma = -1;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]!;
    if ('([{'.includes(ch)) nesting++;
    else if (')]}'.includes(ch)) nesting = Math.max(0, nesting - 1);
    else if (ch === ',' && nesting === 0) {
      comma = i;
      break;
    }
  }
  if (comma >= 0) {
    const target = /^\s*(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*$/.exec(
      args.slice(0, comma),
    )?.[1];
    if (target) {
      const rest = args.slice(comma + 1);
      const spread = spreadTaintFromBindings(rest, state);
      const reference = referenceTaintFromBindings(rest, state);
      if (lineHasTruthyOptionProperty(rest) || spread.hit || reference.hit) {
        taintOptionBinding(
          state,
          target,
          depth,
          added || spread.added || reference.added,
        );
      }
    }
  }
  const nestedRe = /(?<![\w$.])Object\.assign\s*\(/g;
  for (let m = nestedRe.exec(args); m; m = nestedRe.exec(args)) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(args, openIdx, '(', ')');
    if (closeIdx > openIdx) {
      applyObjectAssignArgs(
        state,
        args.slice(openIdx + 1, closeIdx),
        depth,
        added,
      );
    }
  }
}

function finishPendingAssignCall(
  state: OptionBindingState,
  pending: PendingAssignCall,
): void {
  applyObjectAssignArgs(state, pending.args, pending.depth, pending.added);
}

function trackPendingOptionSources(
  state: OptionBindingState,
  line: string,
  isAdded: boolean,
  lineStartDepth: number,
): void {
  if (state.pendingDestructure) {
    const pending = state.pendingDestructure;
    pending.added = pending.added || isAdded;
    if (pending.phase === 'pattern') {
      pending.pattern += '\n';
      const closeIdx = consumeDestructurePattern(pending, line);
      if (closeIdx >= 0) {
        pending.names = destructureTargetNames(pending.pattern, pending.opener);
        if (
          finishPendingDestructureTail(state, pending, line.slice(closeIdx + 1))
        ) {
          state.pendingDestructure = null;
        }
      }
    } else if (pending.phase === 'tail') {
      if (finishPendingDestructureTail(state, pending, line)) {
        state.pendingDestructure = null;
      }
    } else if (consumeDestructureRhs(state, pending, `\n${line}`)) {
      state.pendingDestructure = null;
    }
    return;
  }
  if (state.pendingAssignCall) {
    const pending = state.pendingAssignCall;
    pending.added = pending.added || isAdded;
    let piece = '';
    let closed = false;
    for (const ch of line) {
      if (ch === '(') {
        pending.parenDepth++;
        piece += ch;
      } else if (ch === ')') {
        pending.parenDepth--;
        if (pending.parenDepth === 0) {
          closed = true;
          break;
        }
        piece += ch;
      } else {
        piece += ch;
      }
    }
    pending.args += `\n${piece}`;
    if (closed) {
      finishPendingAssignCall(state, pending);
      state.pendingAssignCall = null;
    }
    return;
  }
  const declaration = findOptionDeclarationStart(line);
  const openIdx =
    declaration?.kind === 'destructure'
      ? declaration.openIndex
      : declaration
        ? null
        : findAssignmentDestructureOpen(line);
  if (openIdx !== null && openIdx !== undefined) {
    const pending: PendingDestructure = {
      phase: 'pattern',
      opener: line[openIdx] === '[' ? '[' : '{',
      pattern: '',
      patternDepth: 0,
      names: [],
      tail: '',
      rhs: '',
      rhsDepth: 0,
      depth: Math.max(0, lineStartDepth + braceDeltaBefore(line, openIdx)),
      added: isAdded,
    };
    const afterOpen = line.slice(openIdx);
    const closeIdx = consumeDestructurePattern(pending, afterOpen);
    if (closeIdx >= 0) {
      pending.names = destructureTargetNames(pending.pattern, pending.opener);
      if (
        !finishPendingDestructureTail(
          state,
          pending,
          afterOpen.slice(closeIdx + 1),
        )
      ) {
        state.pendingDestructure = pending;
      }
    } else {
      state.pendingDestructure = pending;
    }
    if (state.pendingDestructure) return;
  } else if (declaration?.kind === 'typed') {
    const pending: PendingDestructure = {
      phase: 'tail',
      opener: '{',
      pattern: '',
      patternDepth: 0,
      names: [declaration.name],
      tail: '',
      rhs: '',
      rhsDepth: 0,
      depth: Math.max(
        0,
        lineStartDepth + braceDeltaBefore(line, declaration.index),
      ),
      added: isAdded,
    };
    if (
      !finishPendingDestructureTail(
        state,
        pending,
        line.slice(declaration.colonIndex + 1),
      )
    ) {
      state.pendingDestructure = pending;
    }
    if (state.pendingDestructure) return;
  }
  if (!line.includes('Object.assign')) return;
  const callRe = /(?<![\w$.])Object\.assign\s*\(/g;
  for (let m = callRe.exec(line); m; m = callRe.exec(line)) {
    const openIdx = m.index + m[0].length - 1;
    if (findMatchingDelimiter(line, openIdx, '(', ')') >= 0) continue;
    const suffix = line.slice(openIdx + 1);
    let parenDepth = 1;
    for (const ch of suffix) {
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
    }
    state.pendingAssignCall = {
      args: suffix,
      parenDepth,
      depth: Math.max(0, lineStartDepth + braceDeltaBefore(line, m.index)),
      added: isAdded,
    };
    break;
  }
}

function applyLineOptionBindings(
  state: OptionBindingState,
  line: string,
  isAdded: boolean,
  lineStartDepth: number,
): void {
  trackPendingOptionSources(state, line, isAdded, lineStartDepth);
  const re =
    /(?:^|[;{,]\s*)\s*(?:(?:export\s+(?:default\s+)?)?((?:const|let|var))\s+)?(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*(?::[^=,;{}]*)?\s*(?:(?:\|\||&&|\?\?)=|=(?![=>]))/g;
  const matches: Array<{
    name: string;
    declared: boolean;
    depth: number;
    segmentStart: number;
    segmentEnd: number;
  }> = [];
  re.lastIndex = 0;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    matches.push({
      name: m[2]!,
      declared: Boolean(m[1]),
      depth: Math.max(0, lineStartDepth + braceDeltaBefore(line, m.index)),
      segmentStart: m.index + m[0].length,
      segmentEnd: line.length,
    });
    if (m[0].length === 0) re.lastIndex++;
  }
  for (let i = 0; i + 1 < matches.length; i++) {
    matches[i]!.segmentEnd = matches[i + 1]!.segmentStart;
  }
  for (const match of matches) {
    if (match.declared) {
      declareOptionBinding(state, match.name, match.depth);
    } else {
      assignOptionBinding(state, match.name, match.depth);
    }
    const segment = expressionPrefix(
      line.slice(match.segmentStart, match.segmentEnd),
    );
    const taintedNames = new Set(
      [...state.bindings]
        .filter(([, binding]) => binding.tainted)
        .map(([name]) => name),
    );
    const maskedSegment = maskShadowingSingleLineFunctionSpans(
      segment,
      taintedNames,
    );
    const spread = spreadTaintFromBindings(maskedSegment, state);
    let sourceAdded = spread.added;
    let hasTaintedSource = spread.hit;
    if (!hasTaintedSource) {
      const direct = /^\s*([A-Za-z_$][\w$]*)\s*(?:[;,]|$)/.exec(segment);
      if (direct) {
        const source = state.bindings.get(direct[1]!);
        if (source?.tainted) {
          hasTaintedSource = true;
          sourceAdded = source.added;
        }
      }
    }
    if (!hasTaintedSource) {
      const reference = referenceTaintFromBindings(maskedSegment, state);
      if (reference.hit) {
        hasTaintedSource = true;
        sourceAdded = reference.added;
      }
    }
    if (hasTaintedSource) {
      taintOptionBinding(
        state,
        match.name,
        match.depth,
        isAdded || sourceAdded,
      );
    }
  }
  const assignCallRe = /(?<![\w$.])Object\.assign\s*\(/g;
  for (let m = assignCallRe.exec(line); m; m = assignCallRe.exec(line)) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelimiter(line, openIdx, '(', ')');
    if (closeIdx < 0) continue;
    applyObjectAssignArgs(
      state,
      line.slice(openIdx + 1, closeIdx),
      Math.max(0, lineStartDepth + braceDeltaBefore(line, m.index)),
      isAdded,
    );
  }
}

function expressionPrefix(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ';' && depth === 0) {
      return text.slice(0, i + 1);
    }
  }
  return text;
}

function spreadTaintFromBindings(
  text: string,
  state: OptionBindingState,
): { hit: boolean; added: boolean } {
  const spreadRe =
    /\.\.\.\s*([A-Za-z_$][\w$]*)(?![\w$.:]|\[|\?\.\s*(?:[A-Za-z_$]|\[|\d))/g;
  let hit = false;
  let added = false;
  for (let m = spreadRe.exec(text); m; m = spreadRe.exec(text)) {
    const source = state.bindings.get(m[1]!);
    if (source?.tainted) {
      hit = true;
      added = added || source.added;
    }
  }
  return { hit, added };
}

function referenceTaintFromBindings(
  text: string,
  state: OptionBindingState,
): { hit: boolean; added: boolean } {
  let hit = false;
  let added = false;
  for (const [name, binding] of state.bindings) {
    if (!binding.tainted) continue;
    const re = new RegExp(
      `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$.:]|\\[|\\?\\.\\s*(?:[A-Za-z_$]|\\[|\\d))`,
    );
    if (re.test(text)) {
      hit = true;
      added = added || binding.added;
    }
  }
  return { hit, added };
}

function resolveOptionOwnerDepth(
  state: OptionBindingState,
  owner: string,
  kind: 'assign' | 'return' | 'arrow',
  functionVarStack: Array<{ name: string; depth: number; scopeDepth: number }>,
  fallbackDepth: number,
): number {
  const existing = state.bindings.get(owner);
  if (existing) return existing.depth;
  if (kind === 'return') {
    const top = functionVarStack[functionVarStack.length - 1];
    if (top?.name === owner) return top.scopeDepth;
  }
  return fallbackDepth;
}

type ShorthandExpressionAnalysis = {
  immediate: boolean;
  trackVar: string | null;
};

function analyzeShorthandObjectExpression(
  line: string,
  fallbackVar: string | null = null,
): ShorthandExpressionAnalysis {
  let trackVar: string | null = null;
  const assignmentMatches: Array<{ end: number; target: string }> = [];
  SHORTHAND_ASSIGN_RE.lastIndex = 0;
  for (
    let m = SHORTHAND_ASSIGN_RE.exec(line);
    m;
    m = SHORTHAND_ASSIGN_RE.exec(line)
  ) {
    assignmentMatches.push({
      end: m.index + m[0].length,
      target: m[1]!,
    });
    if (m[0].length === 0) SHORTHAND_ASSIGN_RE.lastIndex++;
  }
  const testCallEnds: number[] = [];
  SHORTHAND_TEST_CALL_RE.lastIndex = 0;
  for (
    let m = SHORTHAND_TEST_CALL_RE.exec(line);
    m;
    m = SHORTHAND_TEST_CALL_RE.exec(line)
  ) {
    testCallEnds.push(m.index + m[0].length);
    if (m[0].length === 0) SHORTHAND_TEST_CALL_RE.lastIndex++;
  }
  const guardCallEnds: number[] = [];
  SHORTHAND_GUARD_CALL_RE.lastIndex = 0;
  for (
    let m = SHORTHAND_GUARD_CALL_RE.exec(line);
    m;
    m = SHORTHAND_GUARD_CALL_RE.exec(line)
  ) {
    guardCallEnds.push(m.index + m[0].length);
    if (m[0].length === 0) SHORTHAND_GUARD_CALL_RE.lastIndex++;
  }
  let assignPtr = 0;
  let lastAssign: string | null = null;
  let testCallPtr = 0;
  let lastTestCallEnd = -1;
  let guardCallPtr = 0;
  let scanPos = 0;
  let lastQuestion = -1;
  let lastSemicolon = -1;
  const lineHasFunction = line.includes('function');
  SHORTHAND_OBJECT_BLOCK_RE.lastIndex = 0;
  for (
    let match = SHORTHAND_OBJECT_BLOCK_RE.exec(line);
    match;
    match = SHORTHAND_OBJECT_BLOCK_RE.exec(line)
  ) {
    const content = match[1]!;
    const hasShorthand = SHORTHAND_OBJECT_CONTENT_RE.test(content);
    const hasOptionProperty =
      !hasShorthand &&
      /skip|todo|runIf/.test(content) &&
      (JS_SKIP_OPTION_RE.test(content) ||
        (content.includes('[') && JS_SKIP_COMPUTED_OPTION_RE.test(content)));
    if (!hasShorthand && !hasOptionProperty) continue;
    const idx = match.index;
    let p = idx - 1;
    while (p >= 0 && /\s/.test(line[p]!)) p--;
    const prev = p >= 0 ? line[p]! : '';
    const endsWithWord = (word: string): boolean => {
      const start = p - word.length + 1;
      if (start < 0 || line.slice(start, p + 1) !== word) return false;
      return start === 0 || !/[\w$]/.test(line[start - 1]!);
    };
    const returnLine = endsWithWord('return');
    if (prev && !'=,(?&|:'.includes(prev) && !returnLine) continue;
    while (
      assignPtr < assignmentMatches.length &&
      assignmentMatches[assignPtr]!.end <= idx
    ) {
      lastAssign = assignmentMatches[assignPtr]!.target;
      assignPtr++;
    }
    while (
      testCallPtr < testCallEnds.length &&
      testCallEnds[testCallPtr]! <= idx
    ) {
      lastTestCallEnd = testCallEnds[testCallPtr]!;
      testCallPtr++;
    }
    while (
      guardCallPtr < guardCallEnds.length &&
      guardCallEnds[guardCallPtr]! <= idx
    ) {
      guardCallPtr++;
    }
    while (scanPos < idx) {
      const ch = line[scanPos];
      if (ch === '?') lastQuestion = scanPos;
      else if (ch === ';') lastSemicolon = scanPos;
      scanPos++;
    }
    const callbackBoundary = Math.max(
      line.lastIndexOf('=>', idx - 1),
      line.lastIndexOf('{', idx - 1),
      line.lastIndexOf('function', idx - 1),
    );
    const hasTestCall = testCallPtr > 0 && lastTestCallEnd > callbackBoundary;
    const hasGuardCall = guardCallPtr > 0;
    const assignmentVar = lastAssign;
    const candidateVar = assignmentVar ?? fallbackVar;
    if (endsWithWord('import') || endsWithWord('export')) continue;
    const endsWithDeclKeyword = ['const', 'let', 'var'].some((word) => {
      const start = p - word.length + 1;
      if (start < 0 || line.slice(start, p + 1) !== word) return false;
      return start === 0 || /[;\s{]/.test(line[start - 1]!);
    });
    if (endsWithDeclKeyword) continue;
    if (
      lineHasFunction &&
      /\bfunction\b[^(]*\([^()]*$/.test(line.slice(0, idx).trimEnd())
    ) {
      continue;
    }
    SHORTHAND_AFTER_PARAM_RE.lastIndex = idx + match[0].length;
    if (SHORTHAND_AFTER_PARAM_RE.test(line)) continue;
    if (returnLine) {
      if (hasTestCall) {
        return { immediate: true, trackVar: candidateVar };
      }
      if (candidateVar) trackVar = candidateVar;
      continue;
    }
    if (prev === '(') {
      if (hasGuardCall) continue;
      let q = p - 1;
      while (q >= 0 && /\s/.test(line[q]!)) q--;
      const beforeParen = q >= 0 ? line[q]! : '';
      if (/[A-Za-z0-9_$\])]/.test(beforeParen)) {
        if (hasTestCall) {
          return { immediate: true, trackVar: candidateVar };
        }
        if (candidateVar) {
          if (/opt/i.test(candidateVar) && isSkipOnlyOptionContent(content)) {
            return { immediate: true, trackVar: candidateVar };
          }
          trackVar = candidateVar;
        }
        continue;
      }
      if (beforeParen === '>' && q >= 1 && line[q - 1] === '=') {
        if (SHORTHAND_SINGLE_CONTENT_RE.test(content)) {
          return { immediate: true, trackVar: candidateVar };
        }
        if (candidateVar) trackVar = candidateVar;
        continue;
      }
      if (candidateVar) {
        if (/opt/i.test(candidateVar) && isSkipOnlyOptionContent(content)) {
          return { immediate: true, trackVar: candidateVar };
        }
        trackVar = candidateVar;
      }
      continue;
    }
    if (prev === '=') {
      if (!candidateVar) continue;
      if (/opt/i.test(candidateVar) && isSkipOnlyOptionContent(content)) {
        return { immediate: true, trackVar: candidateVar };
      }
      trackVar = candidateVar;
      continue;
    }
    if (prev === ',') {
      if (hasTestCall) {
        return { immediate: true, trackVar: candidateVar };
      }
      if (!candidateVar) continue;
      if (/opt/i.test(candidateVar) && isSkipOnlyOptionContent(content)) {
        return { immediate: true, trackVar: candidateVar };
      }
      trackVar = candidateVar;
      continue;
    }
    if (
      prev === '?' ||
      prev === '&' ||
      prev === '|' ||
      (prev === ':' && lastQuestion > lastSemicolon)
    ) {
      if (hasTestCall) {
        return { immediate: true, trackVar: candidateVar };
      }
      if (candidateVar) trackVar = candidateVar;
      continue;
    }
    if (!prev && fallbackVar) {
      if (hasTestCall) {
        return { immediate: true, trackVar: fallbackVar };
      }
      trackVar = fallbackVar;
    }
  }
  return { immediate: false, trackVar };
}

type DestructureAliasState = {
  depth: number;
  hasSkip: boolean;
  hasAdded: boolean;
  awaitRoot: boolean;
  awaitOpen: boolean;
};

const DESTRUCTURE_DECL_OPEN_RE = /\b(?:const|let|var)\s*\{/;
const DESTRUCTURE_SKIP_KEY_RE =
  /(?:^|[{,\s])(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?\s*(?=[,}=:]|$)/;
const AWAIT_ALIAS_ROOT_RE =
  /^\s*(?:=\s*)?\(*\s*(?:it|test|describe|suite|t|ctx|context|this)\b/;
const ALIAS_ASSIGN_TAIL_RE = /^\s*(?::[^=]*)?\s*=\s*(.*)$/;

function createDestructureAliasState(): DestructureAliasState {
  return {
    depth: 0,
    hasSkip: false,
    hasAdded: false,
    awaitRoot: false,
    awaitOpen: false,
  };
}

function resetDestructureAliasState(state: DestructureAliasState): void {
  state.depth = 0;
  state.hasSkip = false;
  state.hasAdded = false;
  state.awaitRoot = false;
  state.awaitOpen = false;
}

function trackDestructureAlias(
  state: DestructureAliasState,
  sanitized: string,
  isAdded: boolean,
): boolean {
  if (state.awaitRoot) {
    if (!sanitized.trim()) return false;
    if (/^\s*(?:=+\s*)?\(*\s*$/.test(sanitized)) {
      if (isAdded) state.hasAdded = true;
      return false;
    }
    const hit =
      AWAIT_ALIAS_ROOT_RE.test(sanitized) &&
      state.hasSkip &&
      (state.hasAdded || isAdded);
    resetDestructureAliasState(state);
    return hit;
  }
  let startIdx = -1;
  if (state.awaitOpen) {
    if (!sanitized.trim()) return false;
    startIdx = sanitized.indexOf('{');
    if (startIdx < 0) {
      resetDestructureAliasState(state);
      return false;
    }
    state.awaitOpen = false;
    if (isAdded) state.hasAdded = true;
  } else if (state.depth === 0) {
    const m = DESTRUCTURE_DECL_OPEN_RE.exec(sanitized);
    if (!m) {
      if (/^\s*(?:const|let|var)\s*$/.test(sanitized)) {
        state.awaitOpen = true;
        state.hasSkip = false;
        state.hasAdded = isAdded;
      }
      return false;
    }
    startIdx = sanitized.indexOf('{', m.index);
    state.hasSkip = false;
    state.hasAdded = isAdded;
  } else if (isAdded) {
    state.hasAdded = true;
  }
  const from = startIdx >= 0 ? startIdx : 0;
  const contentStart = startIdx >= 0 ? startIdx + 1 : 0;
  let closeIdx = -1;
  for (let k = from; k < sanitized.length; k++) {
    const ch = sanitized[k];
    if (ch === '{') state.depth++;
    else if (ch === '}') {
      state.depth--;
      if (state.depth <= 0) {
        state.depth = 0;
        closeIdx = k;
        break;
      }
    }
  }
  const contentEnd = closeIdx >= 0 ? closeIdx : sanitized.length;
  if (DESTRUCTURE_SKIP_KEY_RE.test(sanitized.slice(contentStart, contentEnd))) {
    state.hasSkip = true;
  }
  if (closeIdx >= 0) {
    const tail = sanitized.slice(closeIdx + 1);
    const eqMatch = ALIAS_ASSIGN_TAIL_RE.exec(tail);
    if (eqMatch) {
      const rest = eqMatch[1]!;
      if (rest.trim()) {
        if (/^\s*\(+\s*$/.test(rest)) {
          state.depth = 0;
          state.awaitRoot = true;
          return false;
        }
        const hit =
          AWAIT_ALIAS_ROOT_RE.test(rest) && state.hasSkip && state.hasAdded;
        resetDestructureAliasState(state);
        return hit;
      }
      state.depth = 0;
      state.awaitRoot = true;
      return false;
    }
    if (!tail.trim() || /^\s*\(+\s*$/.test(tail)) {
      state.depth = 0;
      state.awaitRoot = true;
      return false;
    }
    resetDestructureAliasState(state);
  }
  return false;
}

type CastTaintRestore = {
  name: string;
  prevTainted: boolean;
  prevDepth: number;
  scopeDepth: number;
};

type CastAliasState = {
  active: boolean;
  hasAdded: boolean;
  hasRoot: boolean;
  aliasVar: string | null;
  extendPhase: 'none' | 'angle' | 'paren';
  extendDepth: number;
  taintedVars: Set<string>;
  taintDepths: Map<string, number>;
  taintRestores: CastTaintRestore[];
  scopeDepth: number;
};

const CAST_ALIAS_START_RE = /=(?!=)/;
const CAST_ALIAS_ACCESS_RE =
  /(?:\??\.\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])/;
const CAST_ALIAS_PENDING_RHS_RE =
  /^\s*\(*\s*(?:<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>\s*)?\s*$/;
const CAST_DECLARED_NAME_RE =
  /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g;
const CAST_PLAIN_ASSIGN_RE =
  /(?:^|[;{}])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?\s*(?:=(?![=>])|\+=|-=|\*=|\/=|%=|\|\|=|&&=|\?\?=)/g;

function addTaintedVar(state: CastAliasState, name: string): void {
  state.taintedVars.add(name);
  state.taintDepths.set(name, state.scopeDepth);
}

function removeTaintedVar(state: CastAliasState, name: string): void {
  state.taintedVars.delete(name);
  state.taintDepths.delete(name);
}

function restoreCastTaintsToDepth(
  state: CastAliasState,
  targetDepth: number,
): void {
  for (const [name, depth] of [...state.taintDepths]) {
    if (depth > targetDepth) removeTaintedVar(state, name);
  }
  while (
    state.taintRestores.length > 0 &&
    state.taintRestores[state.taintRestores.length - 1]!.scopeDepth >
      targetDepth
  ) {
    const entry = state.taintRestores.pop()!;
    removeTaintedVar(state, entry.name);
    if (entry.prevTainted && !state.taintedVars.has(entry.name)) {
      state.taintedVars.add(entry.name);
      state.taintDepths.set(entry.name, entry.prevDepth);
    }
  }
}

function clearTaintedCastTargets(
  state: CastAliasState,
  sanitized: string,
): void {
  const startDepth = state.scopeDepth;
  let braceDelta = 0;
  for (const ch of sanitized) {
    if (ch === '{') braceDelta++;
    else if (ch === '}') braceDelta--;
  }
  const endDepth = Math.max(0, startDepth + braceDelta);
  state.scopeDepth = endDepth;
  restoreCastTaintsToDepth(state, endDepth);
  if (state.taintedVars.size === 0 && state.taintRestores.length === 0) return;
  const declared = new Map<string, number>();
  CAST_DECLARED_NAME_RE.lastIndex = 0;
  for (
    let m = CAST_DECLARED_NAME_RE.exec(sanitized);
    m;
    m = CAST_DECLARED_NAME_RE.exec(sanitized)
  ) {
    const prefix = sanitized.slice(0, m.index);
    let prefixDelta = 0;
    for (const ch of prefix) {
      if (ch === '{') prefixDelta++;
      else if (ch === '}') prefixDelta--;
    }
    declared.set(m[1]!, Math.max(0, startDepth + prefixDelta));
    if (m[0].length === 0) CAST_DECLARED_NAME_RE.lastIndex++;
  }
  if (/\{\s*$/.test(sanitized.trimEnd())) {
    for (const name of extractFunctionParameterNames(sanitized)) {
      if (!declared.has(name)) declared.set(name, endDepth);
    }
  }
  for (const [name, declDepth] of declared) {
    if (!state.taintedVars.has(name)) continue;
    const depth = state.taintDepths.get(name) ?? 0;
    if (declDepth > depth) {
      state.taintRestores.push({
        name,
        prevTainted: true,
        prevDepth: depth,
        scopeDepth: declDepth,
      });
    }
    removeTaintedVar(state, name);
  }
  restoreCastTaintsToDepth(state, endDepth);
  CAST_PLAIN_ASSIGN_RE.lastIndex = 0;
  for (
    let m = CAST_PLAIN_ASSIGN_RE.exec(sanitized);
    m;
    m = CAST_PLAIN_ASSIGN_RE.exec(sanitized)
  ) {
    const name = m[1]!;
    if (!declared.has(name) && state.taintedVars.has(name)) {
      removeTaintedVar(state, name);
    }
    if (m[0].length === 0) CAST_PLAIN_ASSIGN_RE.lastIndex++;
  }
}

function hasTaintedCastSkipAccess(
  state: CastAliasState,
  line: string,
): boolean {
  if (state.taintedVars.size === 0) return false;
  for (const name of state.taintedVars) {
    const re = new RegExp(
      `(?<![\\w$])${escapeRegExp(name)}(?![\\w$])\\s*(?:\\??\\.\\s*|\\??\\s*\\[\\s*['"\`])(?:skip|todo|skipIf|runIf|fixme)`,
    );
    if (re.test(line)) return true;
  }
  return false;
}

function createCastAliasState(): CastAliasState {
  return {
    active: false,
    hasAdded: false,
    hasRoot: false,
    aliasVar: null,
    extendPhase: 'none',
    extendDepth: 0,
    taintedVars: new Set(),
    taintDepths: new Map(),
    taintRestores: [],
    scopeDepth: 0,
  };
}

function resetCastAliasState(state: CastAliasState): void {
  state.active = false;
  state.hasAdded = false;
  state.hasRoot = false;
  state.aliasVar = null;
  state.extendPhase = 'none';
  state.extendDepth = 0;
}

function clearCastAliasState(state: CastAliasState): void {
  resetCastAliasState(state);
  state.taintedVars.clear();
  state.taintDepths.clear();
  state.taintRestores.length = 0;
  state.scopeDepth = 0;
}

function taintedAliasReceiverAtLineEnd(
  state: CastAliasState,
  line: string,
): { name: string; dot: boolean } | null {
  for (const name of state.taintedVars) {
    const match = new RegExp(
      `(?:^|[;\\s{(=!:,])${escapeRegExp(name)}\\s*(\\??\\.)?\\s*$`,
    ).exec(line);
    if (match) return { name, dot: Boolean(match[1]) };
  }
  return null;
}

function maskShadowingSingleLineFunctionSpans(
  line: string,
  taintedVars: Set<string>,
): string {
  if (taintedVars.size === 0) return line;
  const spans: Array<{ start: number; end: number }> = [];
  const hasTaintedParam = (params: string[]) =>
    params.some((name) => taintedVars.has(name));
  const functionRe =
    /\bfunction\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)[^{;]*/g;
  for (const m of line.matchAll(functionRe)) {
    if (!hasTaintedParam(extractParameterNamesFromList(m[1] ?? ''))) continue;
    let braceIndex = m.index + m[0].length;
    while (braceIndex < line.length && /\s/.test(line[braceIndex]!)) {
      braceIndex++;
    }
    if (line[braceIndex] !== '{') continue;
    const close = findMatchingDelimiter(line, braceIndex, '{', '}');
    spans.push({
      start: m.index,
      end: close >= 0 ? close + 1 : line.length,
    });
  }
  const arrowRe = /(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>/g;
  for (const m of line.matchAll(arrowRe)) {
    const params =
      m[1] !== undefined ? extractParameterNamesFromList(m[1]) : [m[2]!];
    if (!hasTaintedParam(params)) continue;
    let idx = m.index + m[0].length;
    while (idx < line.length && /\s/.test(line[idx]!)) idx++;
    let end = line.length;
    if (line[idx] === '{') {
      const close = findMatchingDelimiter(line, idx, '{', '}');
      end = close >= 0 ? close + 1 : line.length;
    } else {
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      for (let k = idx; k < line.length; k++) {
        const ch = line[k]!;
        if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) {
          end = k;
          break;
        }
        if (
          (ch === ',' || ch === ')') &&
          paren === 0 &&
          bracket === 0 &&
          brace === 0
        ) {
          end = k;
          break;
        }
        if (ch === '(') {
          paren++;
        } else if (ch === ')') {
          if (paren === 0) {
            end = k;
            break;
          }
          paren--;
        } else if (ch === '[') {
          bracket++;
        } else if (ch === ']') {
          if (bracket === 0) {
            end = k;
            break;
          }
          bracket--;
        } else if (ch === '{') {
          brace++;
        } else if (ch === '}') {
          if (brace === 0) {
            end = k;
            break;
          }
          brace--;
        }
        end = k + 1;
      }
    }
    spans.push({ start: m.index, end });
  }
  if (spans.length === 0) return line;
  spans.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  let out = line;
  for (const { start, end } of merged.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
  }
  return out;
}

function maskOptionBindingShadows(
  line: string,
  state: OptionBindingState,
): string {
  const names = new Set(
    [...state.bindings]
      .filter(([, binding]) => binding.tainted)
      .map(([name]) => name),
  );
  return maskShadowingSingleLineFunctionSpans(line, names);
}

function trackCastAlias(
  state: CastAliasState,
  sanitized: string,
  isAdded: boolean,
): boolean {
  clearTaintedCastTargets(state, sanitized);
  return trackCastAliasAfterClear(state, sanitized, isAdded);
}

function trackCastAliasAfterClear(
  state: CastAliasState,
  sanitized: string,
  isAdded: boolean,
): boolean {
  if (state.active) {
    if (state.extendPhase !== 'none') {
      const advanced = advanceTestExtendHead(
        state.extendPhase,
        state.extendDepth,
        sanitized,
      );
      state.extendPhase = advanced.phase;
      state.extendDepth = advanced.depth;
      if (advanced.closed) {
        if (state.hasRoot && state.aliasVar) {
          addTaintedVar(state, state.aliasVar);
        }
        resetCastAliasState(state);
        if (
          isAdded &&
          (CAST_ALIAS_ACCESS_RE.test(sanitized) ||
            hasTaintedCastSkipAccess(
              state,
              maskShadowingSingleLineFunctionSpans(
                sanitized,
                state.taintedVars,
              ),
            ))
        ) {
          return true;
        }
        return false;
      }
      if (isAdded) state.hasAdded = true;
      return false;
    }
    if (
      /(?:^|[;{}])\s*(?:const|let|var|function|class|import|export)\b/.test(
        sanitized,
      )
    ) {
      if (state.hasRoot && state.aliasVar) {
        addTaintedVar(state, state.aliasVar);
      }
      resetCastAliasState(state);
      return false;
    }
    if (isAdded) state.hasAdded = true;
    if (CAST_ALIAS_ROOT_START_RE.test(sanitized)) state.hasRoot = true;
    const hit =
      CAST_ALIAS_ACCESS_RE.test(sanitized) && state.hasAdded && state.hasRoot;
    if (hit) {
      resetCastAliasState(state);
      return true;
    }
    if (state.hasRoot && CAST_ALIAS_POST_CAST_MEMBER_RE.test(sanitized)) {
      resetCastAliasState(state);
      return false;
    }
    if (sanitized.includes(';')) {
      if (state.hasRoot && state.aliasVar) {
        addTaintedVar(state, state.aliasVar);
      }
      resetCastAliasState(state);
    }
    return false;
  }
  if (
    isAdded &&
    hasTaintedCastSkipAccess(
      state,
      maskShadowingSingleLineFunctionSpans(sanitized, state.taintedVars),
    )
  ) {
    return true;
  }
  if (CAST_ALIAS_ACCESS_RE.test(sanitized)) return false;
  if (CAST_ALIAS_START_RE.test(sanitized)) {
    const eqIndex = sanitized.indexOf('=');
    const rhs = sanitized.slice(eqIndex + 1);
    const targetVar = castAliasTargetVar(sanitized.slice(0, eqIndex));
    const simpleRhs = rhs.replace(/;\s*$/, '').trim();
    if (
      targetVar &&
      /^[A-Za-z_$][\w$]*$/.test(simpleRhs) &&
      state.taintedVars.has(simpleRhs)
    ) {
      addTaintedVar(state, targetVar);
      return false;
    }
    if (
      targetVar &&
      testExtendRhsStatus(rhs.replace(/;\s*$/, '')) === 'balanced'
    ) {
      addTaintedVar(state, targetVar);
      return false;
    }
    if (isCastAliasRhs(rhs)) {
      state.active = true;
      state.hasAdded = isAdded;
      state.hasRoot = true;
      state.aliasVar = targetVar;
      return false;
    }
    if (/;\s*$/.test(rhs)) {
      const stripped = rhs.replace(/;\s*$/, '');
      if (isCastAliasRhs(stripped)) {
        if (targetVar) addTaintedVar(state, targetVar);
        return false;
      }
    }
    if (
      targetVar &&
      rhs.includes(',') &&
      isCastAliasRhs(rhs.slice(0, rhs.indexOf(',')).trim())
    ) {
      addTaintedVar(state, targetVar);
      return false;
    }
    if (targetVar && testExtendRhsStatus(rhs) === 'unclosed') {
      const head = parseTestExtendHead(rhs);
      state.active = true;
      state.hasAdded = isAdded;
      state.hasRoot = true;
      state.aliasVar = targetVar;
      state.extendPhase = head.phase === 'none' ? 'paren' : head.phase;
      state.extendDepth = Math.max(0, head.depth);
      return false;
    }
    if (CAST_ALIAS_PENDING_RHS_RE.test(rhs)) {
      state.active = true;
      state.hasAdded = isAdded;
      state.hasRoot = false;
      state.aliasVar = targetVar;
    }
  }
  return false;
}

const ADDED_SKIP_PATTERNS: ReadonlyArray<{
  label: string;
  re: RegExp;
  matchesFile: (file: string) => boolean;
}> = [
  {
    label: 'js_ts_test_skip',
    re: /(?:^|[;\s{(=!:,&?>)[\]}])(?:it|test|describe|suite)\s*(?:\??\.\s*(?:concurrent|sequential|describe|each|for)(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?(?:\s*(?:\?\.)?\s*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)|`[^`]*`))?)*\s*(?:\??\.\s*(?:skip|todo|skipIf|runIf|fixme)(?:\s*\??\.\s*(?:each|for|concurrent|sequential)(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)*\s*(?:\?\.)?\s*(?:\(|`|<)|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])/,
    matchesFile: isJsTsTestFile,
  },
  {
    label: 'js_ts_xtest_skip',
    re: /(?:^|[;\s{(=!:,&?>)[\]}])(?:xit|xtest|xdescribe)\s*(?:\?\.)?\s*\(/,
    matchesFile: isJsTsTestFile,
  },
  {
    label: 'js_ts_test_skip',
    re: /(?:^|[;\s{(=!:,&?>)[\]}])(?:t|ctx|context|this)\s*(?:(?:\?\.|\.)\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])(?:\s*\?\.\s*)?\s*(?:\((?!\s*[+-]?(?:\d|\.\d))|`|<)/,
    matchesFile: isJsTsTestFile,
  },
  {
    label: 'js_ts_test_skip',
    re: JS_SKIP_SHORTHAND_LINE_RE,
    matchesFile: isJsTsTestFile,
  },
  {
    label: 'js_ts_test_skip',
    re: JS_SKIP_ALIAS_RE,
    matchesFile: isJsTsTestFile,
  },
  {
    label: 'js_ts_test_skip',
    re: JS_SKIP_ASSIGN_RE,
    matchesFile: isJsTsTestFile,
  },
  {
    label: 'pytest_skip',
    re: /(?:^|[;\s:])(?:@pytest\.mark\.skip(?:if)?\b|pytest\.skip\s*\()/,
    matchesFile: (file) =>
      /(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(file) ||
      (/\.py$/i.test(file) && UNDER_TEST_DIR_RE.test(file)),
  },
  {
    label: 'junit_disabled',
    re: /(?:^|\s)@(?:Disabled|Ignore)\b/,
    matchesFile: (file) =>
      /(?:Tests?|Spec)\.(?:java|kt|kts|scala)$/.test(file) ||
      /(?:^|\/)src\/test\//.test(file),
  },
  {
    label: 'rust_ignore',
    re: /(?:^|[\s\]])#\[(?:[^\]\n]*,\s*)?ignore(?:\s*=|\s*[,\]])/,
    matchesFile: (file) => file.endsWith('.rs'),
  },
  {
    label: 'go_t_skip',
    re: /\bt\.Skip(?:f|Now)?\s*\(/,
    matchesFile: (file) => /_test\.go$/.test(file),
  },
];

function detectJsTestSkipsInSource(
  source: string,
  file: string,
  addedLineNumbers: ReadonlySet<number>,
): string[] {
  const hits = new Set<string>();
  if (addedLineNumbers.size === 0) return [];
  let maxAdded = 0;
  for (const n of addedLineNumbers) maxAdded = Math.max(maxAdded, n);
  const jsCallState: {
    callStack: TestCallOptionTracker[];
    awaitingEachCall: boolean;
    awaitingEachTemplateClose: boolean;
    optionRefs: Array<{ name: string; added: boolean; index: number }>;
  } = {
    callStack: [],
    awaitingEachCall: false,
    awaitingEachTemplateClose: false,
    optionRefs: [],
  };
  let pendingTestRoot = false;
  let pendingTestContext = false;
  let pendingContextDot = false;
  let pendingSkipCall = false;
  let pendingObjectBraceDepth = 0;
  let pendingObjectOpen = false;
  let pendingParenObject = false;
  let pendingParenShorthandHit = false;
  let pendingParenAwaitArrow = false;
  let pendingParenAwaitHit = false;
  let pendingOpenParen = false;
  let pendingBracketKey = false;
  let inTemplate = false;
  let templateBraceDepths: number[] = [];
  let inBlockComment = false;
  const destructureAliasState = createDestructureAliasState();
  const castAliasState = createCastAliasState();
  const callableSkipAliases = createCallableSkipAliasState();
  const testRootAliases = new Set<string>();
  const optionBindings = createOptionBindingState();
  const callbackContextScopes: Array<{
    names: string[];
    shadows?: string[];
    depth: number;
    expressionBound?: boolean;
    parenDepthFloor?: number;
  }> = [];
  const functionVarStack: Array<{
    name: string;
    depth: number;
    scopeDepth: number;
  }> = [];
  const optionFrameStack: Array<{
    owner: string | null;
    depth: number;
    bindingDepth: number;
    text: string;
    addedByChar: boolean[];
  }> = [];
  let jsBraceDepth = 0;
  let jsParenDepth = 0;
  let pendingOpenAssignVar: string | null = null;
  let pendingCallbackCall = false;
  let pendingCallbackParamList = false;
  let pendingCallbackParamNames: string[] = [];
  let pendingCallbackReceiver: string | null = null;
  let pendingAliasReceiver: string | null = null;
  let pendingAliasDot = false;
  const lines = prepareSourceLines(source, testRootAliases);
  for (
    let idx = 0;
    idx < lines.length &&
    (idx + 1 <= maxAdded ||
      jsCallState.callStack.length > 0 ||
      pendingParenObject ||
      pendingParenAwaitArrow ||
      pendingObjectOpen ||
      pendingOpenAssignVar !== null ||
      [...optionBindings.bindings.values()].some(
        (binding) => binding.tainted || binding.added,
      ) ||
      optionBindings.restores.length > 0 ||
      optionFrameStack.length > 0 ||
      destructureAliasState.depth > 0 ||
      destructureAliasState.awaitRoot ||
      destructureAliasState.awaitOpen ||
      castAliasState.active ||
      pendingAliasReceiver !== null ||
      optionBindings.pendingDestructure !== null ||
      optionBindings.pendingAssignCall !== null);
    idx++
  ) {
    const lineNo = idx + 1;
    const isAdded = addedLineNumbers.has(lineNo);
    const sanitizedState = stripCommentsAndMaskStrings(lines[idx]!, {
      isPython: false,
      isRust: false,
      isGo: false,
      isJsTs: true,
      inTemplate,
      templateBraceDepths,
      inGoRawString: false,
      inBlockComment,
      inPyTripleQuote: null,
    });
    let sanitized = sanitizedState.text;
    registerTestRootAliases(sanitized, testRootAliases);
    sanitized = applyTestRootAliases(sanitized, testRootAliases, jsBraceDepth);
    inTemplate = sanitizedState.inTemplate;
    templateBraceDepths = sanitizedState.templateBraceDepths;
    inBlockComment = sanitizedState.inBlockComment;
    if (!sanitized.trim()) continue;
    if (pendingParenAwaitArrow) {
      const isArrowContinuation = /^\s*\)*\s*(?::[^;\n]*)?=>/.test(sanitized);
      if (pendingParenAwaitHit && !isArrowContinuation) {
        hits.add('js_ts_test_skip');
      }
      pendingParenAwaitArrow = false;
      pendingParenAwaitHit = false;
    }
    const destructureAliasHit = trackDestructureAlias(
      destructureAliasState,
      sanitized,
      isAdded,
    );
    const castAliasHit = trackCastAlias(castAliasState, sanitized, isAdded);
    if (destructureAliasHit || castAliasHit) {
      hits.add('js_ts_test_skip');
    }
    if (
      pendingAliasReceiver !== null &&
      castAliasState.taintedVars.has(pendingAliasReceiver) &&
      (PENDING_CALLBACK_CONTEXT_SKIP_RE.test(sanitized) ||
        (pendingAliasDot &&
          PENDING_CALLBACK_BARE_CONTEXT_SKIP_RE.test(sanitized)))
    ) {
      hits.add('js_ts_test_skip');
    }
    const prevTestRoot: boolean = pendingTestRoot;
    const prevTestContext: boolean = pendingTestContext;
    const prevContextDot: boolean = pendingContextDot;
    const lineStartDepth = jsBraceDepth;
    let jsBraceDelta = 0;
    let jsParenDelta = 0;
    for (const ch of sanitized) {
      if (ch === '{') jsBraceDelta++;
      else if (ch === '}') jsBraceDelta--;
      else if (ch === '(') jsParenDelta++;
      else if (ch === ')') jsParenDelta--;
    }
    if (jsBraceDelta < 0) {
      jsBraceDepth = Math.max(0, jsBraceDepth + jsBraceDelta);
      while (
        functionVarStack.length > 0 &&
        functionVarStack[functionVarStack.length - 1]!.depth > jsBraceDepth
      ) {
        functionVarStack.pop();
      }
      while (
        optionFrameStack.length > 0 &&
        optionFrameStack[optionFrameStack.length - 1]!.depth > jsBraceDepth
      ) {
        optionFrameStack.pop();
      }
      while (
        callbackContextScopes.length > 0 &&
        callbackContextScopes[callbackContextScopes.length - 1]!.depth >
          jsBraceDepth
      ) {
        callbackContextScopes.pop();
      }
    } else if (jsBraceDelta > 0) {
      jsBraceDepth += jsBraceDelta;
    }
    jsParenDepth = Math.max(0, jsParenDepth + jsParenDelta);
    applyLineOptionBindings(optionBindings, sanitized, isAdded, lineStartDepth);
    if (
      trackCallableSkipAliases(
        callableSkipAliases,
        sanitized,
        isAdded,
        lineStartDepth,
        jsBraceDepth,
      )
    ) {
      hits.add('js_ts_test_skip');
    }
    const openedFunctionVar = extractOpenFunctionVar(sanitized);
    if (openedFunctionVar) {
      functionVarStack.push({
        name: openedFunctionVar,
        depth: jsBraceDepth,
        scopeDepth: lineStartDepth,
      });
    }
    const currentFunctionVar =
      functionVarStack.length > 0
        ? functionVarStack[functionVarStack.length - 1]!.name
        : null;
    let lineCallbackNames: string[] = [];
    let lineCallbackShadows: string[] = [];
    let finishedCallbackHeader = false;
    const lineHasTestOrHookCall = TEST_OR_HOOK_CALL_RE.test(sanitized);
    const lineOpensUnclosedParen = hasUnclosedParen(sanitized);
    if (lineHasTestOrHookCall) pendingCallbackCall = true;
    if (pendingCallbackParamList) {
      if (/^\s*\)\s*(?::[^=;{}]*)?=>/.test(sanitized)) {
        lineCallbackNames = pendingCallbackParamNames;
        pendingCallbackParamList = false;
        pendingCallbackParamNames = [];
        pendingCallbackCall = false;
        finishedCallbackHeader = true;
        if (lineCallbackNames.length > 0) {
          if (/\{\s*$/.test(sanitized)) {
            callbackContextScopes.push({
              names: lineCallbackNames,
              depth: jsBraceDepth,
            });
          } else {
            callbackContextScopes.push({
              names: lineCallbackNames,
              depth: jsBraceDepth,
              expressionBound: true,
              parenDepthFloor: Math.max(1, jsParenDepth),
            });
          }
        }
      } else {
        const paramLine = sanitized.trim().replace(/,$/, '').trimEnd();
        const param = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)(?:\s*[:=]|$)/.exec(
          paramLine,
        );
        if (param?.[1]) pendingCallbackParamNames.push(param[1]);
        if (sanitized.includes(';')) {
          pendingCallbackParamList = false;
          pendingCallbackCall = false;
          pendingCallbackParamNames = [];
        }
      }
    } else if (pendingCallbackCall || lineHasTestOrHookCall) {
      if (
        /(?:^|,)\s*(?:async\s+)?(?:function\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*)?\(\s*$/.test(
          sanitized,
        )
      ) {
        pendingCallbackParamList = true;
        pendingCallbackParamNames = [];
      } else {
        const header = extractCallbackHeaderParams(sanitized);
        if (header !== null) {
          lineCallbackNames = header;
          pendingCallbackCall = false;
          finishedCallbackHeader = true;
          if (lineCallbackNames.length > 0) {
            if (/\{\s*$/.test(sanitized)) {
              callbackContextScopes.push({
                names: lineCallbackNames,
                depth: jsBraceDepth,
              });
            } else {
              callbackContextScopes.push({
                names: lineCallbackNames,
                depth: jsBraceDepth,
                expressionBound: true,
                parenDepthFloor: Math.max(1, jsParenDepth),
              });
            }
          }
        }
      }
    }
    if (
      pendingCallbackCall &&
      !pendingCallbackParamList &&
      sanitized.includes(';')
    ) {
      pendingCallbackCall = false;
    }
    if (!finishedCallbackHeader) {
      const params = extractFunctionParameterNames(sanitized);
      if (params.length > 0) {
        lineCallbackShadows = params;
        if (/\{\s*$/.test(sanitized)) {
          callbackContextScopes.push({
            names: [],
            shadows: params,
            depth: jsBraceDepth,
          });
        }
      }
    }
    const visibleCallbackNames = getVisibleCallbackContextNames(
      callbackContextScopes,
      lineCallbackNames,
      lineCallbackShadows,
    );
    const callbackReceiverLineHit =
      pendingCallbackReceiver !== null &&
      visibleCallbackNames.has(pendingCallbackReceiver) &&
      (PENDING_CALLBACK_BARE_CONTEXT_SKIP_RE.test(sanitized) ||
        PENDING_CALLBACK_CONTEXT_SKIP_RE.test(sanitized));
    let bareOptionPropertyHit = false;
    const optionFrameAtLineStart =
      optionFrameStack.length > 0
        ? optionFrameStack[optionFrameStack.length - 1]!
        : null;
    const maskedOptionLine = maskOptionBindingShadows(
      sanitized,
      optionBindings,
    );
    let optionOpen = findOptionObjectOpen(sanitized, currentFunctionVar);
    if (
      !optionOpen &&
      /^\s*\{/.test(sanitized) &&
      pendingOpenAssignVar &&
      !pendingParenObject
    ) {
      optionOpen = {
        owner: pendingOpenAssignVar,
        braceIndex: sanitized.indexOf('{'),
        kind: 'assign',
      };
    }
    let optionOpenOwnerDepth = lineStartDepth;
    if (optionOpen) {
      const unclosed = isObjectUnclosedFrom(sanitized, optionOpen.braceIndex);
      const tail = sanitized.slice(optionOpen.braceIndex + 1);
      if (optionOpen.owner) {
        optionOpenOwnerDepth = resolveOptionOwnerDepth(
          optionBindings,
          optionOpen.owner,
          optionOpen.kind,
          functionVarStack,
          lineStartDepth,
        );
        const tailSpread = spreadTaintFromBindings(
          maskedOptionLine.slice(optionOpen.braceIndex + 1),
          optionBindings,
        );
        if (lineHasTruthyOptionProperty(tail) || tailSpread.hit) {
          taintOptionBinding(
            optionBindings,
            optionOpen.owner,
            optionOpenOwnerDepth,
            isAdded || tailSpread.added,
          );
        }
      } else if (isAdded && lineHasTruthyOptionProperty(tail)) {
        bareOptionPropertyHit = true;
      }
      if (unclosed) {
        optionFrameStack.push({
          owner: optionOpen.owner,
          depth: jsBraceDepth,
          bindingDepth: optionOpenOwnerDepth,
          text: tail,
          addedByChar: Array.from(tail, () => isAdded),
        });
      }
    }
    const activeOptionFrame =
      optionFrameStack.length > 0
        ? optionFrameStack[optionFrameStack.length - 1]!
        : null;
    const lineSpread = spreadTaintFromBindings(
      maskedOptionLine,
      optionBindings,
    );
    if (lineHasTruthyOptionProperty(sanitized) || lineSpread.hit) {
      if (activeOptionFrame?.owner) {
        taintOptionBinding(
          optionBindings,
          activeOptionFrame.owner,
          activeOptionFrame.bindingDepth,
          isAdded || lineSpread.added,
        );
      } else if (
        isAdded &&
        !pendingParenObject &&
        jsBraceDepth === 0 &&
        isBareOptionPropertyLine(sanitized)
      ) {
        bareOptionPropertyHit = true;
      }
    }
    if (optionFrameAtLineStart?.owner) {
      appendOptionFrameLine(optionFrameAtLineStart, sanitized, isAdded);
      if (
        optionTextHasAddedSkip(
          optionFrameAtLineStart.text,
          optionFrameAtLineStart.addedByChar,
        )
      ) {
        taintOptionBinding(
          optionBindings,
          optionFrameAtLineStart.owner,
          optionFrameAtLineStart.bindingDepth,
          true,
        );
      }
    }
    const pendingRef = pendingOpenAssignVar
      ? referenceTaintFromBindings(maskedOptionLine, optionBindings)
      : { hit: false, added: false };
    if (pendingOpenAssignVar && pendingRef.hit) {
      taintOptionBinding(
        optionBindings,
        pendingOpenAssignVar,
        lineStartDepth,
        isAdded || pendingRef.added,
      );
    }
    const loneDot = PENDING_LONE_DOT_RE.test(sanitized);
    const keyAfterDot =
      prevContextDot && PENDING_CONTEXT_SKIP_KEY_RE.test(sanitized);
    const bareSkipLine: boolean =
      (prevTestContext || prevTestRoot || prevContextDot) &&
      PENDING_BARE_SKIP_LINE_RE.test(sanitized);
    const bracketKeyLine: boolean =
      pendingBracketKey && JS_SKIP_BRACKET_KEY_LINE_RE.test(lines[idx]!);
    const enteredPendingParenObject: boolean = pendingParenObject;
    const continuationFallback = /^\s*return\b/.test(sanitized)
      ? (currentFunctionVar ?? pendingOpenAssignVar)
      : pendingOpenAssignVar;
    const shorthandAnalysis = /skip|todo|runIf/.test(sanitized)
      ? analyzeShorthandObjectExpression(sanitized, continuationFallback)
      : { immediate: false, trackVar: null };
    if (shorthandAnalysis.trackVar) {
      const fnTop =
        functionVarStack.length > 0
          ? functionVarStack[functionVarStack.length - 1]!
          : null;
      const fallbackDepth =
        /^\s*return\b/.test(sanitized) &&
        fnTop?.name === shorthandAnalysis.trackVar
          ? fnTop.scopeDepth
          : lineStartDepth;
      const existing = optionBindings.bindings.get(shorthandAnalysis.trackVar);
      taintOptionBinding(
        optionBindings,
        shorthandAnalysis.trackVar,
        existing?.depth ?? fallbackDepth,
        isAdded,
      );
    }
    const shorthandExprLine = isAdded && shorthandAnalysis.immediate;
    if (
      optionBindings.bindings.size > 0 &&
      !(pendingCallbackParamList && isStandaloneCallbackParamLine(sanitized)) &&
      (hasOpenTestCallArgumentPhase(jsCallState.callStack) ||
        /\b(?:test|it|describe|suite)\b[\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.test(
          sanitized,
        ))
    ) {
      const callbackStart = findFirstCallbackIndex(sanitized);
      const maskedBindingsLine = maskShadowingSingleLineFunctionSpans(
        sanitized,
        new Set(
          [...optionBindings.bindings]
            .filter(([, binding]) => binding.tainted)
            .map(([name]) => name),
        ),
      );
      for (const [name, binding] of optionBindings.bindings) {
        if (!binding.tainted) continue;
        if (!isAdded && !binding.added) continue;
        if (
          lineSuppliesOptionBindingBefore(
            maskedBindingsLine,
            name,
            callbackStart,
          )
        ) {
          hits.add('js_ts_test_skip');
          break;
        }
      }
    }
    const inShorthandObject = pendingObjectBraceDepth > 0;
    const shorthandMemberLine =
      inShorthandObject && JS_SKIP_SHORTHAND_MEMBER_RE.test(sanitized);
    if (isAdded && shorthandMemberLine && pendingParenObject) {
      pendingParenShorthandHit = true;
    }
    if (
      isAdded &&
      (bracketKeyLine ||
        bareSkipLine ||
        shorthandExprLine ||
        bareOptionPropertyHit ||
        callbackReceiverLineHit ||
        (shorthandMemberLine && !pendingParenObject) ||
        (prevTestRoot && PENDING_ROOT_SKIP_RE.test(sanitized)) ||
        (prevTestContext && PENDING_CONTEXT_SKIP_RE.test(sanitized)) ||
        (prevContextDot && PENDING_BARE_CONTEXT_SKIP_RE.test(sanitized)) ||
        (pendingSkipCall && PENDING_CALL_OPEN_RE.test(sanitized)) ||
        hasScopedNamedContextSkipAccess(
          callbackContextScopes,
          lineCallbackNames,
          lineCallbackShadows,
          sanitized,
        ))
    ) {
      hits.add('js_ts_test_skip');
    }
    pendingTestRoot = PENDING_TEST_ROOT_RE.test(sanitized);
    pendingTestContext = PENDING_TEST_CONTEXT_RE.test(sanitized);
    pendingContextDot =
      (loneDot && (prevContextDot || prevTestRoot || prevTestContext)) ||
      PENDING_CONTEXT_DOT_RE.test(sanitized);
    pendingSkipCall =
      PENDING_TEST_SKIP_ACCESS_RE.test(sanitized) ||
      keyAfterDot ||
      bareSkipLine;
    pendingBracketKey =
      !bracketKeyLine &&
      sanitized.trim() === '[' &&
      (prevTestRoot || prevTestContext || prevContextDot);
    pendingCallbackReceiver = null;
    for (const name of visibleCallbackNames) {
      const receiverEnd = new RegExp(
        `(?:^|[;\\s{(=!:,])${escapeRegExp(name)}\\s*(?:\\??\\.\\s*)?$`,
      );
      if (receiverEnd.test(sanitized)) {
        pendingCallbackReceiver = name;
        break;
      }
    }
    const aliasReceiver = taintedAliasReceiverAtLineEnd(
      castAliasState,
      sanitized,
    );
    if (aliasReceiver) {
      pendingAliasReceiver = aliasReceiver.name;
      pendingAliasDot = aliasReceiver.dot;
    } else if (
      pendingAliasReceiver !== null &&
      castAliasState.taintedVars.has(pendingAliasReceiver) &&
      /^\s*(?:\?\.|\.)\s*$/.test(sanitized)
    ) {
      pendingAliasDot = true;
    } else {
      pendingAliasReceiver = null;
      pendingAliasDot = false;
    }
    const parenObjectOpen =
      pendingObjectBraceDepth === 0
        ? JS_PAREN_OBJECT_OPEN_RE.exec(sanitized)
        : null;
    const shorthandOpen =
      pendingObjectBraceDepth === 0 && !parenObjectOpen
        ? JS_OBJECT_LITERAL_OPEN_RE.exec(sanitized)
        : null;
    const braceOnlyOpen: boolean =
      pendingObjectBraceDepth === 0 &&
      !parenObjectOpen &&
      !shorthandOpen &&
      pendingObjectOpen &&
      sanitized.trimStart().startsWith('{');
    if (parenObjectOpen) {
      pendingParenObject = true;
      pendingParenShorthandHit = false;
      let depth = 0;
      for (let k = parenObjectOpen.index; k < sanitized.length; k++) {
        if (sanitized[k] === '{') depth++;
        else if (sanitized[k] === '}') depth--;
      }
      pendingObjectBraceDepth = Math.max(0, depth);
    } else if (shorthandOpen) {
      let depth = 0;
      for (let k = shorthandOpen.index; k < sanitized.length; k++) {
        if (sanitized[k] === '{') depth++;
        else if (sanitized[k] === '}') depth--;
      }
      pendingObjectBraceDepth = Math.max(0, depth);
    } else if (braceOnlyOpen) {
      if (pendingOpenParen) {
        pendingParenObject = true;
        pendingParenShorthandHit = false;
      }
      let depth = 0;
      for (let k = sanitized.indexOf('{'); k < sanitized.length; k++) {
        if (sanitized[k] === '{') depth++;
        else if (sanitized[k] === '}') depth--;
      }
      pendingObjectBraceDepth = Math.max(0, depth);
    } else if (pendingObjectBraceDepth > 0) {
      for (const ch of sanitized) {
        if (ch === '{') pendingObjectBraceDepth++;
        else if (ch === '}') {
          pendingObjectBraceDepth = Math.max(0, pendingObjectBraceDepth - 1);
          if (pendingObjectBraceDepth === 0) break;
        }
      }
    }
    if (pendingParenObject && pendingObjectBraceDepth === 0) {
      if (pendingParenShorthandHit) {
        if (JS_DESTRUCTURE_PARAM_CLOSE_RE.test(sanitized)) {
          // Destructuring parameter or method signature; not an options object.
        } else if (/^\s*\}\s*(?:[=:][^)]*)?\)*\s*$/.test(sanitized)) {
          pendingParenAwaitArrow = true;
          pendingParenAwaitHit = true;
        } else {
          hits.add('js_ts_test_skip');
        }
      }
      pendingParenObject = false;
      pendingParenShorthandHit = false;
    }
    pendingObjectOpen =
      pendingObjectBraceDepth === 0 &&
      !parenObjectOpen &&
      !shorthandOpen &&
      !braceOnlyOpen &&
      /(?:[=?(]|&&|\|\|)\s*$/.test(sanitized);
    pendingOpenParen = pendingObjectOpen && /\(\s*$/.test(sanitized);
    pendingOpenAssignVar =
      extractOpenAssignmentVar(sanitized) ??
      (jsParenDepth > 0 ? pendingOpenAssignVar : null);
    if (scanJsTestCallsOnLine(jsCallState, sanitized, isAdded)) {
      hits.add('js_ts_test_skip');
    }
    for (const ref of jsCallState.optionRefs) {
      const binding = optionBindings.bindings.get(ref.name);
      if (!binding?.tainted || !(ref.added || binding.added)) continue;
      const maskedForRef = maskShadowingSingleLineFunctionSpans(
        sanitized,
        new Set([ref.name]),
      );
      if (
        maskedForRef.slice(ref.index, ref.index + ref.name.length) !== ref.name
      ) {
        continue;
      }
      hits.add('js_ts_test_skip');
      break;
    }
    jsCallState.optionRefs.length = 0;
    while (callbackContextScopes.length > 0) {
      const top = callbackContextScopes[callbackContextScopes.length - 1]!;
      if (top.expressionBound && jsParenDepth < (top.parenDepthFloor ?? 1)) {
        callbackContextScopes.pop();
      } else {
        break;
      }
    }
    if (
      pendingCallbackCall &&
      !pendingCallbackParamList &&
      jsCallState.callStack.length === 0 &&
      !lineOpensUnclosedParen
    ) {
      pendingCallbackCall = false;
    }
    if (isAdded) {
      const destructuringParam =
        isSkipDestructuringParameter(sanitized) ||
        (enteredPendingParenObject &&
          JS_DESTRUCTURE_PARAM_CLOSE_RE.test(sanitized));
      for (const { label, re, matchesFile } of ADDED_SKIP_PATTERNS) {
        if (!matchesFile(file)) continue;
        if (re === JS_SKIP_OPTION_RE) {
          if (destructuringParam) continue;
          if (pendingParenObject) {
            if (re.test(sanitized)) pendingParenShorthandHit = true;
            continue;
          }
        }
        if (re.test(sanitized)) hits.add(label);
      }
    }
    restoreOptionBindingsToDepth(optionBindings, jsBraceDepth);
  }
  if (pendingParenAwaitArrow && pendingParenAwaitHit) {
    hits.add('js_ts_test_skip');
  }
  return [...hits];
}

export function detectAddedTestSkips(
  unifiedDiff: string,
  options: { readSource?: (file: string) => string | null } = {},
): string[] {
  const hits = new Set<string>();
  // `undefined` means a headerless diff (callers may pass a hunk alone);
  // once a `+++` file header is seen, non-test files are skipped per language.
  let currentFile: string | null | undefined = undefined;
  let inHunk = false;
  let expectPlusHeader = false;
  let lineNumber = 1;
  let currentSource: string | null = null;
  let sourceMode = false;
  let addedLineNumbers = new Set<number>();
  const flushSourceFile = () => {
    if (sourceMode && currentSource !== null && currentFile) {
      for (const label of detectJsTestSkipsInSource(
        currentSource,
        currentFile,
        addedLineNumbers,
      )) {
        hits.add(label);
      }
    }
    currentSource = null;
    sourceMode = false;
    addedLineNumbers = new Set<number>();
  };
  const jsCallState: {
    callStack: TestCallOptionTracker[];
    awaitingEachCall: boolean;
    awaitingEachTemplateClose: boolean;
    optionRefs: Array<{ name: string; added: boolean; index: number }>;
  } = {
    callStack: [],
    awaitingEachCall: false,
    awaitingEachTemplateClose: false,
    optionRefs: [],
  };
  let pendingTestRoot = false;
  let pendingTestContext = false;
  let pendingContextDot = false;
  let pendingSkipCall = false;
  let pendingObjectBraceDepth = 0;
  let pendingObjectOpen = false;
  let pendingParenObject = false;
  let pendingParenShorthandHit = false;
  let pendingParenAwaitArrow = false;
  let pendingParenAwaitHit = false;
  let pendingOpenParen = false;
  let pendingBracketKey = false;
  let inJsTemplate = false;
  let jsTemplateBraceDepths: number[] = [];
  let inGoRawString = false;
  let inBlockComment = false;
  let inPyTripleQuote: '"""' | "'''" | null = null;
  const destructureAliasState = createDestructureAliasState();
  const castAliasState = createCastAliasState();
  const callableSkipAliases = createCallableSkipAliasState();
  let testRootAliases = new Set<string>();
  const optionBindings = createOptionBindingState();
  const callbackContextScopes: Array<{
    names: string[];
    shadows?: string[];
    depth: number;
    expressionBound?: boolean;
    parenDepthFloor?: number;
  }> = [];
  const functionVarStack: Array<{
    name: string;
    depth: number;
    scopeDepth: number;
  }> = [];
  const optionFrameStack: Array<{
    owner: string | null;
    depth: number;
    bindingDepth: number;
    text: string;
    addedByChar: boolean[];
  }> = [];
  let jsBraceDepth = 0;
  let jsParenDepth = 0;
  let pendingOpenAssignVar: string | null = null;
  let pendingCallbackCall = false;
  let pendingCallbackParamList = false;
  let pendingCallbackParamNames: string[] = [];
  let pendingCallbackReceiver: string | null = null;
  let pendingAliasReceiver: string | null = null;
  let pendingAliasDot = false;
  const resetLineState = () => {
    jsCallState.callStack.length = 0;
    jsCallState.awaitingEachCall = false;
    jsCallState.awaitingEachTemplateClose = false;
    jsCallState.optionRefs.length = 0;
    (jsCallState as { pendingRootCall?: boolean }).pendingRootCall = false;
    pendingTestRoot = false;
    pendingTestContext = false;
    pendingContextDot = false;
    pendingSkipCall = false;
    pendingObjectBraceDepth = 0;
    pendingObjectOpen = false;
    pendingOpenParen = false;
    pendingParenObject = false;
    pendingParenShorthandHit = false;
    pendingParenAwaitArrow = false;
    pendingParenAwaitHit = false;
    pendingOpenAssignVar = null;
    functionVarStack.length = 0;
    optionFrameStack.length = 0;
    pendingCallbackCall = false;
    pendingCallbackParamList = false;
    pendingCallbackParamNames = [];
    pendingCallbackReceiver = null;
    pendingAliasReceiver = null;
    pendingAliasDot = false;
    resetDestructureAliasState(destructureAliasState);
    clearCastAliasState(castAliasState);
    clearCallableSkipAliasState(callableSkipAliases);
    testRootAliases = new Set<string>();
    clearOptionBindingState(optionBindings);
    callbackContextScopes.length = 0;
    jsBraceDepth = 0;
    jsParenDepth = 0;
    pendingBracketKey = false;
    inJsTemplate = false;
    jsTemplateBraceDepths = [];
    inGoRawString = false;
    inBlockComment = false;
    inPyTripleQuote = null;
  };
  const hasDiffGit = unifiedDiff.includes('diff --git ');
  const lines = unifiedDiff.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (line.startsWith('diff --git ')) {
      flushSourceFile();
      inHunk = false;
      expectPlusHeader = false;
      resetLineState();
      continue;
    }
    const isHeaderTriplet =
      !hasDiffGit &&
      line.startsWith('--- ') &&
      lines[idx + 1]?.startsWith('+++ ') === true &&
      lines[idx + 2]?.startsWith('@@ ') === true;
    if ((!inHunk && line.startsWith('--- ')) || isHeaderTriplet) {
      flushSourceFile();
      inHunk = false;
      expectPlusHeader = true;
      resetLineState();
      continue;
    }
    if (
      !inHunk &&
      line.startsWith('+++ ') &&
      (expectPlusHeader || currentFile === undefined)
    ) {
      expectPlusHeader = false;
      let raw = line.slice(4).trim();
      if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        raw = raw.slice(1, -1);
      }
      flushSourceFile();
      currentFile =
        raw === '/dev/null' ? null : raw.replace(/^b\//, '') || null;
      if (options.readSource && currentFile && isJsTsTestFile(currentFile)) {
        currentSource = options.readSource(currentFile);
        sourceMode = currentSource !== null;
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      expectPlusHeader = false;
      const hm = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hm) lineNumber = Number.parseInt(hm[1]!, 10);
      resetLineState();
      continue;
    }
    if (!inHunk && line.startsWith('--- ')) {
      resetLineState();
      continue;
    }
    const prefix = line[0];
    if (prefix !== '+' && prefix !== ' ' && prefix !== '-') {
      resetLineState();
      continue;
    }
    // Removed lines are absent from the new file; context lines are kept to
    // preserve multiline call/template state across hunks without scoring them.
    if (prefix === '-') continue;
    const isAdded = prefix === '+';
    if (prefix === '+' || prefix === ' ') {
      if (sourceMode) {
        if (isAdded) addedLineNumbers.add(lineNumber);
        lineNumber++;
        continue;
      }
      lineNumber++;
    }
    if (currentFile === null) continue;
    const isPython = currentFile !== undefined && /\.py$/i.test(currentFile);
    const isRust = currentFile !== undefined && currentFile.endsWith('.rs');
    const isGo = currentFile !== undefined && currentFile.endsWith('.go');
    const isJsTs = currentFile === undefined || isJsTsTestFile(currentFile);
    const rawContent = line.slice(1);
    const sanitizedState = stripCommentsAndMaskStrings(rawContent, {
      isPython,
      isRust,
      isGo,
      isJsTs,
      inTemplate: inJsTemplate,
      templateBraceDepths: jsTemplateBraceDepths,
      inGoRawString,
      inBlockComment,
      inPyTripleQuote,
    });
    let sanitized = sanitizedState.text;
    if (isJsTs) {
      registerTestRootAliases(sanitized, testRootAliases);
      sanitized = applyTestRootAliases(
        sanitized,
        testRootAliases,
        jsBraceDepth,
      );
    }
    inJsTemplate = isJsTs && sanitizedState.inTemplate;
    jsTemplateBraceDepths = isJsTs ? sanitizedState.templateBraceDepths : [];
    inGoRawString = isGo && sanitizedState.inGoRawString;
    inBlockComment = !isPython && sanitizedState.inBlockComment;
    inPyTripleQuote = isPython ? sanitizedState.inPyTripleQuote : null;
    if (!sanitized.trim()) continue;
    const enteredPendingParenObject: boolean = pendingParenObject;
    if (isJsTs) {
      if (pendingParenAwaitArrow) {
        const isArrowContinuation = /^\s*\)*\s*(?::[^;\n]*)?=>/.test(sanitized);
        if (pendingParenAwaitHit && !isArrowContinuation) {
          hits.add('js_ts_test_skip');
        }
        pendingParenAwaitArrow = false;
        pendingParenAwaitHit = false;
      }
      const destructureAliasHit = trackDestructureAlias(
        destructureAliasState,
        sanitized,
        isAdded,
      );
      const castAliasHit = trackCastAlias(castAliasState, sanitized, isAdded);
      if (destructureAliasHit || castAliasHit) {
        hits.add('js_ts_test_skip');
      }
      if (
        pendingAliasReceiver !== null &&
        castAliasState.taintedVars.has(pendingAliasReceiver) &&
        (PENDING_CALLBACK_CONTEXT_SKIP_RE.test(sanitized) ||
          (pendingAliasDot &&
            PENDING_CALLBACK_BARE_CONTEXT_SKIP_RE.test(sanitized)))
      ) {
        hits.add('js_ts_test_skip');
      }
      const prevTestRoot: boolean = pendingTestRoot;
      const prevTestContext: boolean = pendingTestContext;
      const prevContextDot: boolean = pendingContextDot;
      const lineStartDepth = jsBraceDepth;
      let jsBraceDelta = 0;
      let jsParenDelta = 0;
      for (const ch of sanitized) {
        if (ch === '{') jsBraceDelta++;
        else if (ch === '}') jsBraceDelta--;
        else if (ch === '(') jsParenDelta++;
        else if (ch === ')') jsParenDelta--;
      }
      if (jsBraceDelta < 0) {
        jsBraceDepth = Math.max(0, jsBraceDepth + jsBraceDelta);
        while (
          functionVarStack.length > 0 &&
          functionVarStack[functionVarStack.length - 1]!.depth > jsBraceDepth
        ) {
          functionVarStack.pop();
        }
        while (
          optionFrameStack.length > 0 &&
          optionFrameStack[optionFrameStack.length - 1]!.depth > jsBraceDepth
        ) {
          optionFrameStack.pop();
        }
        while (
          callbackContextScopes.length > 0 &&
          callbackContextScopes[callbackContextScopes.length - 1]!.depth >
            jsBraceDepth
        ) {
          callbackContextScopes.pop();
        }
      } else if (jsBraceDelta > 0) {
        jsBraceDepth += jsBraceDelta;
      }
      jsParenDepth = Math.max(0, jsParenDepth + jsParenDelta);
      applyLineOptionBindings(
        optionBindings,
        sanitized,
        isAdded,
        lineStartDepth,
      );
      if (
        trackCallableSkipAliases(
          callableSkipAliases,
          sanitized,
          isAdded,
          lineStartDepth,
          jsBraceDepth,
        )
      ) {
        hits.add('js_ts_test_skip');
      }
      const openedFunctionVar = extractOpenFunctionVar(sanitized);
      if (openedFunctionVar) {
        functionVarStack.push({
          name: openedFunctionVar,
          depth: jsBraceDepth,
          scopeDepth: lineStartDepth,
        });
      }
      const currentFunctionVar =
        functionVarStack.length > 0
          ? functionVarStack[functionVarStack.length - 1]!.name
          : null;
      let lineCallbackNames: string[] = [];
      let lineCallbackShadows: string[] = [];
      let finishedCallbackHeader = false;
      const lineHasTestOrHookCall = TEST_OR_HOOK_CALL_RE.test(sanitized);
      const lineOpensUnclosedParen = hasUnclosedParen(sanitized);
      if (lineHasTestOrHookCall) pendingCallbackCall = true;
      if (pendingCallbackParamList) {
        if (/^\s*\)\s*(?::[^=;{}]*)?=>/.test(sanitized)) {
          lineCallbackNames = pendingCallbackParamNames;
          pendingCallbackParamList = false;
          pendingCallbackParamNames = [];
          pendingCallbackCall = false;
          finishedCallbackHeader = true;
          if (lineCallbackNames.length > 0) {
            if (/\{\s*$/.test(sanitized)) {
              callbackContextScopes.push({
                names: lineCallbackNames,
                depth: jsBraceDepth,
              });
            } else {
              callbackContextScopes.push({
                names: lineCallbackNames,
                depth: jsBraceDepth,
                expressionBound: true,
                parenDepthFloor: Math.max(1, jsParenDepth),
              });
            }
          }
        } else {
          const paramLine = sanitized.trim().replace(/,$/, '').trimEnd();
          const param = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)(?:\s*[:=]|$)/.exec(
            paramLine,
          );
          if (param?.[1]) pendingCallbackParamNames.push(param[1]);
          if (sanitized.includes(';')) {
            pendingCallbackParamList = false;
            pendingCallbackCall = false;
            pendingCallbackParamNames = [];
          }
        }
      } else if (pendingCallbackCall || lineHasTestOrHookCall) {
        if (
          /(?:^|,)\s*(?:async\s+)?(?:function\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*)?\(\s*$/.test(
            sanitized,
          )
        ) {
          pendingCallbackParamList = true;
          pendingCallbackParamNames = [];
        } else {
          const header = extractCallbackHeaderParams(sanitized);
          if (header !== null) {
            lineCallbackNames = header;
            pendingCallbackCall = false;
            finishedCallbackHeader = true;
            if (lineCallbackNames.length > 0) {
              if (/\{\s*$/.test(sanitized)) {
                callbackContextScopes.push({
                  names: lineCallbackNames,
                  depth: jsBraceDepth,
                });
              } else {
                callbackContextScopes.push({
                  names: lineCallbackNames,
                  depth: jsBraceDepth,
                  expressionBound: true,
                  parenDepthFloor: Math.max(1, jsParenDepth),
                });
              }
            }
          }
        }
      }
      if (
        pendingCallbackCall &&
        !pendingCallbackParamList &&
        sanitized.includes(';')
      ) {
        pendingCallbackCall = false;
      }
      if (!finishedCallbackHeader) {
        const params = extractFunctionParameterNames(sanitized);
        if (params.length > 0) {
          lineCallbackShadows = params;
          if (/\{\s*$/.test(sanitized)) {
            callbackContextScopes.push({
              names: [],
              shadows: params,
              depth: jsBraceDepth,
            });
          }
        }
      }
      const visibleCallbackNames = getVisibleCallbackContextNames(
        callbackContextScopes,
        lineCallbackNames,
        lineCallbackShadows,
      );
      const callbackReceiverLineHit =
        pendingCallbackReceiver !== null &&
        visibleCallbackNames.has(pendingCallbackReceiver) &&
        (PENDING_CALLBACK_BARE_CONTEXT_SKIP_RE.test(sanitized) ||
          PENDING_CALLBACK_CONTEXT_SKIP_RE.test(sanitized));
      let bareOptionPropertyHit = false;
      const optionFrameAtLineStart =
        optionFrameStack.length > 0
          ? optionFrameStack[optionFrameStack.length - 1]!
          : null;
      const maskedOptionLine = maskOptionBindingShadows(
        sanitized,
        optionBindings,
      );
      let optionOpen = findOptionObjectOpen(sanitized, currentFunctionVar);
      if (
        !optionOpen &&
        /^\s*\{/.test(sanitized) &&
        pendingOpenAssignVar &&
        !pendingParenObject
      ) {
        optionOpen = {
          owner: pendingOpenAssignVar,
          braceIndex: sanitized.indexOf('{'),
          kind: 'assign',
        };
      }
      let optionOpenOwnerDepth = lineStartDepth;
      if (optionOpen) {
        const unclosed = isObjectUnclosedFrom(sanitized, optionOpen.braceIndex);
        const tail = sanitized.slice(optionOpen.braceIndex + 1);
        if (optionOpen.owner) {
          optionOpenOwnerDepth = resolveOptionOwnerDepth(
            optionBindings,
            optionOpen.owner,
            optionOpen.kind,
            functionVarStack,
            lineStartDepth,
          );
          const tailSpread = spreadTaintFromBindings(
            maskedOptionLine.slice(optionOpen.braceIndex + 1),
            optionBindings,
          );
          if (lineHasTruthyOptionProperty(tail) || tailSpread.hit) {
            taintOptionBinding(
              optionBindings,
              optionOpen.owner,
              optionOpenOwnerDepth,
              isAdded || tailSpread.added,
            );
          }
        } else if (isAdded && lineHasTruthyOptionProperty(tail)) {
          bareOptionPropertyHit = true;
        }
        if (unclosed) {
          optionFrameStack.push({
            owner: optionOpen.owner,
            depth: jsBraceDepth,
            bindingDepth: optionOpenOwnerDepth,
            text: tail,
            addedByChar: Array.from(tail, () => isAdded),
          });
        }
      }
      const activeOptionFrame =
        optionFrameStack.length > 0
          ? optionFrameStack[optionFrameStack.length - 1]!
          : null;
      const lineSpread = spreadTaintFromBindings(
        maskedOptionLine,
        optionBindings,
      );
      if (lineHasTruthyOptionProperty(sanitized) || lineSpread.hit) {
        if (activeOptionFrame?.owner) {
          taintOptionBinding(
            optionBindings,
            activeOptionFrame.owner,
            activeOptionFrame.bindingDepth,
            isAdded || lineSpread.added,
          );
        } else if (
          isAdded &&
          !pendingParenObject &&
          jsBraceDepth === 0 &&
          isBareOptionPropertyLine(sanitized)
        ) {
          bareOptionPropertyHit = true;
        }
      }
      if (optionFrameAtLineStart?.owner) {
        appendOptionFrameLine(optionFrameAtLineStart, sanitized, isAdded);
        if (
          optionTextHasAddedSkip(
            optionFrameAtLineStart.text,
            optionFrameAtLineStart.addedByChar,
          )
        ) {
          taintOptionBinding(
            optionBindings,
            optionFrameAtLineStart.owner,
            optionFrameAtLineStart.bindingDepth,
            true,
          );
        }
      }
      const pendingRef = pendingOpenAssignVar
        ? referenceTaintFromBindings(maskedOptionLine, optionBindings)
        : { hit: false, added: false };
      if (pendingOpenAssignVar && pendingRef.hit) {
        taintOptionBinding(
          optionBindings,
          pendingOpenAssignVar,
          lineStartDepth,
          isAdded || pendingRef.added,
        );
      }
      const loneDot = PENDING_LONE_DOT_RE.test(sanitized);
      const keyAfterDot =
        prevContextDot && PENDING_CONTEXT_SKIP_KEY_RE.test(sanitized);
      const bareSkipLine: boolean =
        (prevTestContext || prevTestRoot || prevContextDot) &&
        PENDING_BARE_SKIP_LINE_RE.test(sanitized);
      const bracketKeyLine: boolean =
        pendingBracketKey && JS_SKIP_BRACKET_KEY_LINE_RE.test(rawContent);
      const continuationFallback = /^\s*return\b/.test(sanitized)
        ? (currentFunctionVar ?? pendingOpenAssignVar)
        : pendingOpenAssignVar;
      const shorthandAnalysis = /skip|todo|runIf/.test(sanitized)
        ? analyzeShorthandObjectExpression(sanitized, continuationFallback)
        : { immediate: false, trackVar: null };
      if (shorthandAnalysis.trackVar) {
        const fnTop =
          functionVarStack.length > 0
            ? functionVarStack[functionVarStack.length - 1]!
            : null;
        const fallbackDepth =
          /^\s*return\b/.test(sanitized) &&
          fnTop?.name === shorthandAnalysis.trackVar
            ? fnTop.scopeDepth
            : lineStartDepth;
        const existing = optionBindings.bindings.get(
          shorthandAnalysis.trackVar,
        );
        taintOptionBinding(
          optionBindings,
          shorthandAnalysis.trackVar,
          existing?.depth ?? fallbackDepth,
          isAdded,
        );
      }
      const shorthandExprLine = isAdded && shorthandAnalysis.immediate;
      if (
        optionBindings.bindings.size > 0 &&
        !(
          pendingCallbackParamList && isStandaloneCallbackParamLine(sanitized)
        ) &&
        (hasOpenTestCallArgumentPhase(jsCallState.callStack) ||
          /\b(?:test|it|describe|suite)\b[\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.test(
            sanitized,
          ))
      ) {
        const callbackStart = findFirstCallbackIndex(sanitized);
        const maskedBindingsLine = maskShadowingSingleLineFunctionSpans(
          sanitized,
          new Set(
            [...optionBindings.bindings]
              .filter(([, binding]) => binding.tainted)
              .map(([name]) => name),
          ),
        );
        for (const [name, binding] of optionBindings.bindings) {
          if (!binding.tainted) continue;
          if (!isAdded && !binding.added) continue;
          if (
            lineSuppliesOptionBindingBefore(
              maskedBindingsLine,
              name,
              callbackStart,
            )
          ) {
            hits.add('js_ts_test_skip');
            break;
          }
        }
      }
      const inShorthandObject = pendingObjectBraceDepth > 0;
      const shorthandMemberLine =
        inShorthandObject && JS_SKIP_SHORTHAND_MEMBER_RE.test(sanitized);
      if (isAdded && shorthandMemberLine && pendingParenObject) {
        pendingParenShorthandHit = true;
      }
      if (
        isAdded &&
        (bracketKeyLine ||
          bareSkipLine ||
          shorthandExprLine ||
          bareOptionPropertyHit ||
          callbackReceiverLineHit ||
          (shorthandMemberLine && !pendingParenObject) ||
          (prevTestRoot && PENDING_ROOT_SKIP_RE.test(sanitized)) ||
          (prevTestContext && PENDING_CONTEXT_SKIP_RE.test(sanitized)) ||
          (prevContextDot && PENDING_BARE_CONTEXT_SKIP_RE.test(sanitized)) ||
          (pendingSkipCall && PENDING_CALL_OPEN_RE.test(sanitized)) ||
          hasScopedNamedContextSkipAccess(
            callbackContextScopes,
            lineCallbackNames,
            lineCallbackShadows,
            sanitized,
          ))
      ) {
        hits.add('js_ts_test_skip');
      }
      pendingTestRoot = PENDING_TEST_ROOT_RE.test(sanitized);
      pendingTestContext = PENDING_TEST_CONTEXT_RE.test(sanitized);
      pendingContextDot =
        (loneDot && (prevContextDot || prevTestRoot || prevTestContext)) ||
        PENDING_CONTEXT_DOT_RE.test(sanitized);
      pendingSkipCall =
        PENDING_TEST_SKIP_ACCESS_RE.test(sanitized) ||
        keyAfterDot ||
        bareSkipLine;
      pendingBracketKey =
        !bracketKeyLine &&
        sanitized.trim() === '[' &&
        (prevTestRoot || prevTestContext || prevContextDot);
      pendingCallbackReceiver = null;
      for (const name of visibleCallbackNames) {
        const receiverEnd = new RegExp(
          `(?:^|[;\\s{(=!:,])${escapeRegExp(name)}\\s*(?:\\??\\.\\s*)?$`,
        );
        if (receiverEnd.test(sanitized)) {
          pendingCallbackReceiver = name;
          break;
        }
      }
      const aliasReceiver = taintedAliasReceiverAtLineEnd(
        castAliasState,
        sanitized,
      );
      if (aliasReceiver) {
        pendingAliasReceiver = aliasReceiver.name;
        pendingAliasDot = aliasReceiver.dot;
      } else if (
        pendingAliasReceiver !== null &&
        castAliasState.taintedVars.has(pendingAliasReceiver) &&
        /^\s*(?:\?\.|\.)\s*$/.test(sanitized)
      ) {
        pendingAliasDot = true;
      } else {
        pendingAliasReceiver = null;
        pendingAliasDot = false;
      }
      const parenObjectOpen =
        pendingObjectBraceDepth === 0
          ? JS_PAREN_OBJECT_OPEN_RE.exec(sanitized)
          : null;
      const shorthandOpen =
        pendingObjectBraceDepth === 0 && !parenObjectOpen
          ? JS_OBJECT_LITERAL_OPEN_RE.exec(sanitized)
          : null;
      const braceOnlyOpen: boolean =
        pendingObjectBraceDepth === 0 &&
        !parenObjectOpen &&
        !shorthandOpen &&
        pendingObjectOpen &&
        sanitized.trimStart().startsWith('{');
      if (parenObjectOpen) {
        pendingParenObject = true;
        pendingParenShorthandHit = false;
        let depth = 0;
        for (let k = parenObjectOpen.index; k < sanitized.length; k++) {
          if (sanitized[k] === '{') depth++;
          else if (sanitized[k] === '}') depth--;
        }
        pendingObjectBraceDepth = Math.max(0, depth);
      } else if (shorthandOpen) {
        let depth = 0;
        for (let k = shorthandOpen.index; k < sanitized.length; k++) {
          if (sanitized[k] === '{') depth++;
          else if (sanitized[k] === '}') depth--;
        }
        pendingObjectBraceDepth = Math.max(0, depth);
      } else if (braceOnlyOpen) {
        if (pendingOpenParen) {
          pendingParenObject = true;
          pendingParenShorthandHit = false;
        }
        let depth = 0;
        for (let k = sanitized.indexOf('{'); k < sanitized.length; k++) {
          if (sanitized[k] === '{') depth++;
          else if (sanitized[k] === '}') depth--;
        }
        pendingObjectBraceDepth = Math.max(0, depth);
      } else if (pendingObjectBraceDepth > 0) {
        for (const ch of sanitized) {
          if (ch === '{') pendingObjectBraceDepth++;
          else if (ch === '}') {
            pendingObjectBraceDepth = Math.max(0, pendingObjectBraceDepth - 1);
            if (pendingObjectBraceDepth === 0) break;
          }
        }
      }
      if (pendingParenObject && pendingObjectBraceDepth === 0) {
        if (pendingParenShorthandHit) {
          if (JS_DESTRUCTURE_PARAM_CLOSE_RE.test(sanitized)) {
            // Destructuring parameter or method signature; not an options object.
          } else if (/^\s*\}\s*(?:[=:][^)]*)?\)*\s*$/.test(sanitized)) {
            pendingParenAwaitArrow = true;
            pendingParenAwaitHit = true;
          } else {
            hits.add('js_ts_test_skip');
          }
        }
        pendingParenObject = false;
        pendingParenShorthandHit = false;
      }
      pendingObjectOpen =
        pendingObjectBraceDepth === 0 &&
        !parenObjectOpen &&
        !shorthandOpen &&
        !braceOnlyOpen &&
        /(?:[=?(]|&&|\|\|)\s*$/.test(sanitized);
      pendingOpenParen = pendingObjectOpen && /\(\s*$/.test(sanitized);
      pendingOpenAssignVar =
        extractOpenAssignmentVar(sanitized) ??
        (jsParenDepth > 0 ? pendingOpenAssignVar : null);
      if (scanJsTestCallsOnLine(jsCallState, sanitized, isAdded)) {
        hits.add('js_ts_test_skip');
      }
      for (const ref of jsCallState.optionRefs) {
        const binding = optionBindings.bindings.get(ref.name);
        if (!binding?.tainted || !(ref.added || binding.added)) continue;
        const maskedForRef = maskShadowingSingleLineFunctionSpans(
          sanitized,
          new Set([ref.name]),
        );
        if (
          maskedForRef.slice(ref.index, ref.index + ref.name.length) !==
          ref.name
        ) {
          continue;
        }
        hits.add('js_ts_test_skip');
        break;
      }
      jsCallState.optionRefs.length = 0;
      while (callbackContextScopes.length > 0) {
        const top = callbackContextScopes[callbackContextScopes.length - 1]!;
        if (top.expressionBound && jsParenDepth < (top.parenDepthFloor ?? 1)) {
          callbackContextScopes.pop();
        } else {
          break;
        }
      }
      if (
        pendingCallbackCall &&
        !pendingCallbackParamList &&
        jsCallState.callStack.length === 0 &&
        !lineOpensUnclosedParen
      ) {
        pendingCallbackCall = false;
      }
    }
    if (isAdded) {
      const destructuringParam =
        isSkipDestructuringParameter(sanitized) ||
        (enteredPendingParenObject &&
          JS_DESTRUCTURE_PARAM_CLOSE_RE.test(sanitized));
      for (const { label, re, matchesFile } of ADDED_SKIP_PATTERNS) {
        if (currentFile !== undefined && !matchesFile(currentFile)) continue;
        if (re === JS_SKIP_OPTION_RE) {
          if (destructuringParam) continue;
          if (pendingParenObject) {
            if (re.test(sanitized)) pendingParenShorthandHit = true;
            continue;
          }
        }
        if (re.test(sanitized)) {
          hits.add(label);
        }
      }
    }
    restoreOptionBindingsToDepth(optionBindings, jsBraceDepth);
  }
  if (pendingParenAwaitArrow && pendingParenAwaitHit) {
    hits.add('js_ts_test_skip');
  }
  flushSourceFile();
  return [...hits];
}

export function evaluateDiffGuardrails(
  input: DiffGuardrailInput,
): DiffGuardrailVerdict {
  const touchedProtected = input.files.filter((file) =>
    input.protectedPaths.some((glob) =>
      matchGlobPath(file.toLowerCase(), glob.toLowerCase()),
    ),
  );
  if (touchedProtected.length > 0) {
    return {
      ok: false,
      code: 'protected_path_touched',
      message: `Diff modifies protected path(s): ${touchedProtected.join(', ')}`,
    };
  }
  if (input.binaryFiles && input.binaryFiles.length > 0) {
    return {
      ok: false,
      code: 'diff_budget_exceeded',
      message: `Diff touches binary file(s) (${input.binaryFiles.join(', ')}); refusing to publish opaque binary changes`,
    };
  }
  if (input.files.length > input.maxChangedFiles) {
    return {
      ok: false,
      code: 'diff_budget_exceeded',
      message: `Diff touches ${input.files.length} files, exceeding maxChangedFiles (${input.maxChangedFiles})`,
    };
  }
  const totalLines = input.additions + input.deletions;
  if (totalLines > input.maxNetLines) {
    return {
      ok: false,
      code: 'diff_budget_exceeded',
      message: `Diff changes ${totalLines} lines (+${input.additions}/-${input.deletions}), exceeding maxNetLines (${input.maxNetLines})`,
    };
  }
  if (!input.isRevert) {
    const skips = detectAddedTestSkips(input.patch, {
      readSource: input.readSource,
    });
    if (skips.length > 0) {
      return {
        ok: false,
        code: 'test_skip_detected',
        message: `Refusing to publish fix that adds skipped/disabled tests (${skips.join(', ')})`,
      };
    }
  }
  return { ok: true };
}
