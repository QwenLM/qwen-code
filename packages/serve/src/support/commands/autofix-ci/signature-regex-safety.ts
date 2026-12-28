/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const MAX_CUSTOM_PATTERN_LENGTH = 200;
export const MAX_CUSTOM_PATTERNS = 20;
const MAX_CUSTOM_BRACE_BOUND = 20;
const MAX_CUSTOM_NFA_STATES = 128;
export const MAX_CUSTOM_NFA_STEPS_PER_PATTERN = 800_000;
export const MAX_CUSTOM_NFA_TOTAL_STEPS = 2_000_000;
export const MAX_CUSTOM_LINES = 200;
export const MAX_CUSTOM_LINE_CHARS = 256;
export const CUSTOM_PATTERN_SAMPLE_BYTES = 32_768;

type NfaAnchor = 'start' | 'end' | 'word' | 'nonword';
type NfaState =
  | { kind: 'pred'; test: (ch: string) => boolean; out: number }
  | { kind: 'anchor'; anchor: NfaAnchor; out: number }
  | { kind: 'split'; out1: number; out2: number }
  | { kind: 'match' };

export interface LinearNfa {
  states: NfaState[];
  start: number;
  match: number;
}

type AstNode =
  | { kind: 'empty' }
  | {
      kind: 'pred';
      test: (ch: string) => boolean;
      literal?: string;
      wildcard?: boolean;
    }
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
  (code >= 9 && code <= 13) ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000 ||
  code === 0xfeff;
const isDigitCode = (code: number): boolean => code >= 48 && code <= 57;
const IDENTITY_ESCAPES = new Set('^$\\.*+?()[]{}|/'.split(''));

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
  else if (esc === '0') {
    if (/[0-9]/.test(pattern[pos + 1] ?? '')) return null;
    ch = '\0';
  } else if (esc === 'x') {
    const hex = pattern.slice(pos + 1, pos + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
    ch = String.fromCharCode(Number.parseInt(hex, 16));
    nextPos = pos + 3;
  } else if (esc === 'u') {
    const hex = pattern.slice(pos + 1, pos + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    ch = String.fromCharCode(Number.parseInt(hex, 16));
    nextPos = pos + 5;
  } else if (!IDENTITY_ESCAPES.has(esc) && !(inClass && esc === '-')) {
    return null;
  }
  const canon = ecmascriptCanonical(ch);
  return {
    test: (c) => ecmascriptCanonical(c) === canon,
    nextPos,
    literal: ch,
  };
}

const MAX_CUSTOM_QUANTIFIERS = 6;

function firstLiteralChar(node: AstNode): string | undefined {
  switch (node.kind) {
    case 'pred':
      return node.literal;
    case 'seq': {
      for (const item of node.items) {
        const ch = firstLiteralChar(item);
        if (ch !== undefined) return ch;
        if (!isNullableNode(item)) return undefined;
      }
      return undefined;
    }
    case 'alt': {
      for (const branch of node.branches) {
        const ch = firstLiteralChar(branch);
        if (ch !== undefined) return ch;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function isNullableNode(node: AstNode): boolean {
  switch (node.kind) {
    case 'empty':
      return true;
    case 'seq':
      return node.items.every(isNullableNode);
    case 'alt':
      return node.branches.some(isNullableNode);
    case 'repeat':
      return node.min === 0 || isNullableNode(node.body);
    default:
      return false;
  }
}

function containsWildcard(node: AstNode): boolean {
  switch (node.kind) {
    case 'pred':
      return node.wildcard === true;
    case 'seq':
      return node.items.some(containsWildcard);
    case 'alt':
      return node.branches.some(containsWildcard);
    case 'repeat':
      return containsWildcard(node.body);
    default:
      return false;
  }
}

function normalizeAst(node: AstNode): AstNode {
  switch (node.kind) {
    case 'seq': {
      const items = node.items
        .map(normalizeAst)
        .filter((item) => item.kind !== 'empty');
      if (items.length === 0) return { kind: 'empty' };
      return items.length === 1 ? items[0]! : { kind: 'seq', items };
    }
    case 'alt': {
      const branches = node.branches.map(normalizeAst);
      const nonEmpty = branches.filter((b) => b.kind !== 'empty');
      if (nonEmpty.length === 0) return { kind: 'empty' };
      const hasEmpty = nonEmpty.length < branches.length;
      if (nonEmpty.length === 1) {
        return hasEmpty
          ? { kind: 'repeat', body: nonEmpty[0]!, min: 0, max: 1 }
          : nonEmpty[0]!;
      }
      return hasEmpty
        ? {
            kind: 'repeat',
            body: { kind: 'alt', branches: nonEmpty },
            min: 0,
            max: 1,
          }
        : { kind: 'alt', branches: nonEmpty };
    }
    case 'repeat': {
      let body = node.body;
      let min = node.min;
      if (body.kind === 'alt') {
        const branches = body.branches.map(normalizeAst);
        const nonEmpty = branches.filter((b) => b.kind !== 'empty');
        if (nonEmpty.length === 0) return { kind: 'empty' };
        if (nonEmpty.length < branches.length) {
          body =
            nonEmpty.length === 1
              ? nonEmpty[0]!
              : { kind: 'alt', branches: nonEmpty };
          // `(?:x|)+` is equivalent to `(?:x)*`: an empty iteration can
          // satisfy the minimum, so the repeated form is zero-or-more.
          min = 0;
        } else {
          body = normalizeAst(body);
        }
      } else {
        body = normalizeAst(body);
      }
      if (body.kind === 'empty') return { kind: 'empty' };
      return { ...node, body, min };
    }
    default:
      return node;
  }
}

function hasUnsafeAst(ast: AstNode): boolean {
  let quantifiers = 0;
  let wildcardRepeats = 0;
  const visit = (node: AstNode, insideRepeat: boolean): boolean => {
    switch (node.kind) {
      case 'seq':
        return node.items.some((item) => visit(item, insideRepeat));
      case 'alt': {
        const firsts = node.branches
          .map(firstLiteralChar)
          .filter((ch): ch is string => ch !== undefined);
        for (const branch of node.branches) {
          if (visit(branch, insideRepeat)) return true;
        }
        if (
          node.branches.length > 1 &&
          (node.branches.some(isNullableNode) ||
            new Set(firsts).size !== firsts.length)
        ) {
          return true;
        }
        return false;
      }
      case 'repeat': {
        if (insideRepeat) return true;
        if (++quantifiers > MAX_CUSTOM_QUANTIFIERS) return true;
        if (containsWildcard(node.body) && ++wildcardRepeats > 1) return true;
        return visit(node.body, true);
      }
      default:
        return false;
    }
  };
  return visit(ast, false);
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
    const test = (c: string): boolean => {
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
    };
    const hasComplementPair =
      (seenShorthands.has('\\s') && seenShorthands.has('\\S')) ||
      (seenShorthands.has('\\d') && seenShorthands.has('\\D')) ||
      (seenShorthands.has('\\w') && seenShorthands.has('\\W'));
    return { kind: 'pred', test, wildcard: negated || hasComplementPair };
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
      return {
        kind: 'pred',
        test: (c) =>
          c !== '\n' && c !== '\r' && c !== '\u2028' && c !== '\u2029',
        wildcard: true,
      };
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
      return {
        kind: 'pred',
        test: res.test,
        wildcard: next === 'S' || next === 'D' || next === 'W',
      };
    }
    if (ch === '*' || ch === '+' || ch === '?') return null;
    i++;
    const canon = ecmascriptCanonical(ch);
    return {
      kind: 'pred',
      test: (c) => ecmascriptCanonical(c) === canon,
      literal: ch,
    };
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
  const normalizedAst = normalizeAst(ast);
  if (hasUnsafeAst(normalizedAst)) return null;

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
  const start = emit(normalizedAst, match);
  if (start < 0) return null;
  return { states, start, match };
}

export function testLinearNfa(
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

export function compileValidatedCustomRegex(pattern: string): LinearNfa | null {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_PATTERN_LENGTH) return null;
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
