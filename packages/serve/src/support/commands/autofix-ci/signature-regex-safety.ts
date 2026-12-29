/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RegExpParser, type AST } from '@eslint-community/regexpp';

const MAX_CUSTOM_PATTERN_LENGTH = 200;
export const MAX_CUSTOM_PATTERNS = 20;
const MAX_CUSTOM_BRACE_BOUND = 20;
const MAX_CUSTOM_NFA_STATES = 4096;
export const MAX_CUSTOM_NFA_STEPS_PER_PATTERN = 800_000;
export const MAX_CUSTOM_NFA_TOTAL_STEPS = 2_000_000;
export const MAX_CUSTOM_LINES = 200;
export const MAX_CUSTOM_LINE_CHARS = 256;
export const CUSTOM_PATTERN_SAMPLE_BYTES = 32_768;
const MAX_CUSTOM_QUANTIFIERS = 6;

type NfaAnchor = 'start' | 'end' | 'word' | 'nonword';
type NfaState =
  | { kind: 'pred'; test: (ch: string) => boolean; out: number }
  | { kind: 'anchor'; anchor: NfaAnchor; out: number }
  | { kind: 'lookahead'; sub: LinearNfa; negated: boolean; out: number }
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
  | { kind: 'lookahead'; body: AstNode; negated: boolean }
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
const isLineTerminator = (ch: string): boolean =>
  ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';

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

function characterSetMatches(
  kind: AST.CharacterSet['kind'],
  negate: boolean,
  ch: string,
): boolean {
  const code = ch.charCodeAt(0);
  let matched: boolean;
  switch (kind) {
    case 'any':
      matched = !isLineTerminator(ch);
      break;
    case 'digit':
      matched = isDigitCode(code);
      break;
    case 'space':
      matched = isWsCode(code);
      break;
    case 'word':
      matched = isWordCode(code);
      break;
    default:
      matched = false;
  }
  return negate ? !matched : matched;
}

function rangeMatcher(min: number, max: number): (ch: string) => boolean {
  if (max - min <= 512) {
    const canon = new Set<string>();
    for (let code = min; code <= Math.min(max, 0xffff); code++) {
      canon.add(ecmascriptCanonical(String.fromCharCode(code)));
    }
    return (ch) => canon.has(ecmascriptCanonical(ch));
  }
  const hex = (value: number) =>
    `\\u${Math.min(0xffff, Math.max(0, value)).toString(16).padStart(4, '0')}`;
  const re = new RegExp(`[${hex(min)}-${hex(max)}]`, 'i');
  return (ch) => re.test(ch);
}

function characterClassWildcard(
  node: AST.CharacterClass | AST.CharacterClassRange,
): boolean {
  if (node.type === 'CharacterClassRange') return false;
  if (node.negate) return true;
  const seen = new Set<AST.CharacterSet['kind']>();
  const negated = new Set<AST.CharacterSet['kind']>();
  for (const el of node.elements) {
    if (el.type === 'CharacterClassRange') {
      if (el.min.value <= 0 && el.max.value >= 0xffff) return true;
      continue;
    }
    if (el.type !== 'CharacterSet') continue;
    if (el.negate) {
      negated.add(el.kind);
      return true;
    }
    seen.add(el.kind);
  }
  return [...negated].some((kind) => seen.has(kind));
}

function compileCharacterClass(node: AST.CharacterClass): AstNode | null {
  const matchers: Array<(ch: string) => boolean> = [];
  for (const el of node.elements) {
    if (el.type === 'Character') {
      if (!isSupportedCharacterRaw(el.raw)) return null;
      const target = ecmascriptCanonical(String.fromCharCode(el.value));
      matchers.push((ch) => ecmascriptCanonical(ch) === target);
    } else if (el.type === 'CharacterSet') {
      matchers.push((ch) => characterSetMatches(el.kind, el.negate, ch));
    } else if (el.type === 'CharacterClassRange') {
      if (
        !isSupportedCharacterRaw(el.min.raw) ||
        !isSupportedCharacterRaw(el.max.raw)
      ) {
        return null;
      }
      matchers.push(rangeMatcher(el.min.value, el.max.value));
    } else if (el.type === 'CharacterClass') {
      const nested = compileCharacterClass(el);
      if (!nested || nested.kind !== 'pred') return null;
      matchers.push(nested.test);
    } else {
      return null;
    }
  }
  const negated = node.negate;
  const ascii = new Uint8Array(128);
  for (let code = 0; code < 128; code++) {
    const ch = String.fromCharCode(code);
    const matched = matchers.some((fn) => fn(ch));
    ascii[code] = matched !== negated ? 1 : 0;
  }
  const test = (ch: string): boolean => {
    const code = ch.charCodeAt(0);
    if (code < 128) return ascii[code] === 1;
    const matched = matchers.some((fn) => fn(ch));
    return negated ? !matched : matched;
  };
  return {
    kind: 'pred',
    test,
    wildcard: characterClassWildcard(node),
  };
}

interface ConvertState {
  quantifiers: number;
}

function convertAlternatives(
  alternatives: readonly AST.Alternative[],
  insideRepeat: boolean,
  state: ConvertState,
): AstNode | null {
  const branches: AstNode[] = [];
  for (const alt of alternatives) {
    const items: AstNode[] = [];
    for (const element of alt.elements) {
      const converted = convertElement(element, insideRepeat, state);
      if (!converted) return null;
      items.push(converted);
    }
    branches.push(
      items.length === 0
        ? { kind: 'empty' }
        : items.length === 1
          ? items[0]!
          : { kind: 'seq', items },
    );
  }
  if (branches.length === 0) return { kind: 'empty' };
  return branches.length === 1 ? branches[0]! : { kind: 'alt', branches };
}

function isSupportedCharacterRaw(raw: string): boolean {
  if (!raw.startsWith('\\')) return true;
  return (
    /^\\(?:[nrtfv0\\]|\^|\$|\.|\*|\+|\?|\(|\)|\[|\]|\{|\}|\||\/|-)$/.test(
      raw,
    ) ||
    /^\\x[0-9a-fA-F]{2}$/.test(raw) ||
    /^\\u[0-9a-fA-F]{4}$/.test(raw)
  );
}

function convertElement(
  node: AST.Element,
  insideRepeat: boolean,
  state: ConvertState,
): AstNode | null {
  switch (node.type) {
    case 'Character': {
      if (!isSupportedCharacterRaw(node.raw)) return null;
      const literal = String.fromCharCode(node.value);
      const canon = ecmascriptCanonical(literal);
      return {
        kind: 'pred',
        test: (ch) => ecmascriptCanonical(ch) === canon,
        literal,
      };
    }
    case 'CharacterSet': {
      if (node.kind === 'any') {
        return {
          kind: 'pred',
          test: (ch) => !isLineTerminator(ch),
          wildcard: true,
        };
      }
      return {
        kind: 'pred',
        test: (ch) => characterSetMatches(node.kind, node.negate, ch),
        wildcard: node.negate,
      };
    }
    case 'CharacterClass': {
      const compiled = compileCharacterClass(node);
      if (!compiled) return null;
      return compiled;
    }
    case 'Quantifier': {
      if (insideRepeat) return null;
      if (++state.quantifiers > MAX_CUSTOM_QUANTIFIERS) return null;
      const max = node.max === Infinity || node.max === null ? null : node.max;
      if (
        node.min > MAX_CUSTOM_BRACE_BOUND ||
        (max !== null && (max > MAX_CUSTOM_BRACE_BOUND || max < node.min))
      ) {
        return null;
      }
      const body = convertElement(node.element, true, state);
      if (!body) return null;
      return { kind: 'repeat', body, min: node.min, max };
    }
    case 'Group':
    case 'CapturingGroup': {
      if ('modifiers' in node && node.modifiers) return null;
      interface HasAlternatives {
        alternatives: readonly AST.Alternative[];
      }
      const alternatives = (node as unknown as HasAlternatives).alternatives;
      return convertAlternatives(alternatives, insideRepeat, state);
    }
    case 'Assertion': {
      if (node.kind === 'lookahead') {
        const body = convertAlternatives(
          node.alternatives,
          insideRepeat,
          state,
        );
        if (!body) return null;
        return { kind: 'lookahead', body, negated: node.negate };
      }
      if (node.kind === 'lookbehind') return null;
      if (node.kind === 'start') return { kind: 'anchor', anchor: 'start' };
      if (node.kind === 'end') return { kind: 'anchor', anchor: 'end' };
      if (node.kind === 'word') {
        return {
          kind: 'anchor',
          anchor: node.negate ? 'nonword' : 'word',
        };
      }
      return null;
    }
    case 'Backreference':
      return null;
    default:
      return null;
  }
}

function isNullableNode(node: AstNode): boolean {
  switch (node.kind) {
    case 'empty':
      return true;
    case 'lookahead':
    case 'anchor':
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
    case 'lookahead':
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
    case 'lookahead':
      return { ...node, body: normalizeAst(node.body) };
    default:
      return node;
  }
}

function literalPrefix(node: AstNode): string {
  switch (node.kind) {
    case 'pred':
      return node.literal ?? '';
    case 'seq': {
      let prefix = '';
      for (const item of node.items) {
        if (item.kind !== 'pred' || item.literal === undefined) break;
        prefix += item.literal;
      }
      return prefix;
    }
    case 'repeat':
      return node.min > 0 ? literalPrefix(node.body) : '';
    default:
      return '';
  }
}

function canonicalPrefix(prefix: string): string {
  let out = '';
  for (let i = 0; i < prefix.length; i++) {
    out += ecmascriptCanonical(prefix[i]!);
  }
  return out;
}

function hasUnsafeAst(ast: AstNode): boolean {
  let wildcardRepeats = 0;
  const visit = (node: AstNode, insideRepeat: boolean): boolean => {
    switch (node.kind) {
      case 'seq':
        return node.items.some((item) => visit(item, insideRepeat));
      case 'lookahead':
        return visit(node.body, insideRepeat);
      case 'alt': {
        const prefixes = node.branches
          .map(literalPrefix)
          .filter((p) => p.length > 0)
          .map(canonicalPrefix);
        for (const branch of node.branches) {
          if (visit(branch, insideRepeat)) return true;
        }
        if (node.branches.length > 1) {
          if (node.branches.some(isNullableNode)) return true;
          for (let i = 0; i < prefixes.length; i++) {
            for (let j = i + 1; j < prefixes.length; j++) {
              if (
                prefixes[i]!.startsWith(prefixes[j]!) ||
                prefixes[j]!.startsWith(prefixes[i]!)
              ) {
                return true;
              }
            }
          }
        }
        return false;
      }
      case 'repeat': {
        if (containsWildcard(node.body) && ++wildcardRepeats > 1) return true;
        return visit(node.body, true);
      }
      default:
        return false;
    }
  };
  return visit(ast, false);
}

function buildNfa(root: AstNode): LinearNfa | null {
  const budget = { states: MAX_CUSTOM_NFA_STATES };
  const build = (node: AstNode): LinearNfa | null => {
    const states: NfaState[] = [];
    const addState = (state: NfaState): number => {
      if (budget.states <= 0) return -1;
      budget.states--;
      states.push(state);
      return states.length - 1;
    };
    const emit = (current: AstNode, next: number): number => {
      if (next < 0) return -1;
      switch (current.kind) {
        case 'empty':
          return next;
        case 'pred':
          return addState({
            kind: 'pred',
            test: current.test,
            out: next,
          });
        case 'anchor':
          return addState({
            kind: 'anchor',
            anchor: current.anchor,
            out: next,
          });
        case 'lookahead': {
          const sub = build(current.body);
          if (!sub) return -1;
          return addState({
            kind: 'lookahead',
            sub,
            negated: current.negated,
            out: next,
          });
        }
        case 'seq': {
          let target = next;
          for (let idx = current.items.length - 1; idx >= 0; idx--) {
            target = emit(current.items[idx]!, target);
            if (target < 0) return -1;
          }
          return target;
        }
        case 'alt': {
          let cur = emit(current.branches[current.branches.length - 1]!, next);
          for (let idx = current.branches.length - 2; idx >= 0; idx--) {
            const left = emit(current.branches[idx]!, next);
            if (left < 0 || cur < 0) return -1;
            cur = addState({ kind: 'split', out1: left, out2: cur });
          }
          return cur;
        }
        case 'repeat': {
          let tail = next;
          if (current.max === null) {
            const splitId = addState({
              kind: 'split',
              out1: -1,
              out2: next,
            });
            if (splitId < 0) return -1;
            const loopStart = emit(current.body, splitId);
            if (loopStart < 0) return -1;
            (
              states[splitId] as {
                kind: 'split';
                out1: number;
                out2: number;
              }
            ).out1 = loopStart;
            tail = splitId;
          } else {
            for (let k = current.max - current.min; k > 0; k--) {
              const opt = emit(current.body, tail);
              if (opt < 0) return -1;
              tail = addState({
                kind: 'split',
                out1: opt,
                out2: tail,
              });
              if (tail < 0) return -1;
            }
          }
          for (let k = current.min; k > 0; k--) {
            tail = emit(current.body, tail);
            if (tail < 0) return -1;
          }
          return tail;
        }
        default:
          return -1;
      }
    };
    const match = addState({ kind: 'match' });
    if (match < 0) return null;
    const start = emit(node, match);
    if (start < 0) return null;
    return { states, start, match };
  };
  return build(root);
}

const regexParser = new RegExpParser();

/**
 * Minimum number of literal characters consumed outside lookaheads on every
 * accepting path. Catch-all patterns must not hide their wildcard body behind
 * a lookahead that merely mentions literal probe strings.
 */
function requiredConsumedLiteralCount(node: AstNode): number {
  switch (node.kind) {
    case 'pred':
      return node.literal === undefined ? 0 : 1;
    case 'seq':
      return node.items.reduce(
        (sum, item) => sum + requiredConsumedLiteralCount(item),
        0,
      );
    case 'alt':
      return node.branches.length === 0
        ? 0
        : Math.min(...node.branches.map(requiredConsumedLiteralCount));
    case 'repeat':
      return node.min > 0
        ? node.min * requiredConsumedLiteralCount(node.body)
        : 0;
    default:
      return 0;
  }
}

function parseCustomPattern(pattern: string): AstNode | null {
  try {
    const parsed = regexParser.parsePattern(pattern, 0, pattern.length, {
      unicode: false,
    });
    const state: ConvertState = { quantifiers: 0 };
    return convertAlternatives(parsed.alternatives, false, state);
  } catch {
    return null;
  }
}

export function testLinearNfa(
  nfa: LinearNfa,
  text: string,
  visited = new Uint32Array(nfa.states.length),
  budget?: { remaining: number },
): boolean {
  const checkAnchor = (anchor: NfaAnchor, pos: number): boolean => {
    if (anchor === 'start') return pos === 0;
    if (anchor === 'end') return pos === text.length;
    const boundary = isWordChar(text[pos - 1]) !== isWordChar(text[pos]);
    return anchor === 'word' ? boundary : !boundary;
  };
  const testFrom = (
    currentNfa: LinearNfa,
    startPos: number,
    anchored: boolean,
    sharedBudget?: { remaining: number },
  ): boolean => {
    const scratch = new Uint32Array(currentNfa.states.length);
    const states = currentNfa.states;
    const matchState = currentNfa.match;
    let gen = 0;
    let current: number[] = [];
    let next: number[] = [];
    const stack: number[] = [];
    const addClosure = (list: number[], id: number, pos: number): boolean => {
      stack.length = 0;
      stack.push(id);
      while (stack.length > 0) {
        if (sharedBudget && --sharedBudget.remaining <= 0) return false;
        const cur = stack.pop()!;
        if (scratch[cur] === gen) continue;
        scratch[cur] = gen;
        if (cur === matchState) return true;
        const st = states[cur]!;
        if (st.kind === 'split') {
          stack.push(st.out2, st.out1);
        } else if (st.kind === 'anchor') {
          if (checkAnchor(st.anchor, pos)) stack.push(st.out);
        } else if (st.kind === 'lookahead') {
          const subMatched = testFrom(st.sub, pos, true, sharedBudget);
          if (subMatched !== st.negated) stack.push(st.out);
        } else {
          list.push(cur);
        }
      }
      return false;
    };
    gen++;
    if (addClosure(current, currentNfa.start, startPos)) return true;
    for (let pos = startPos; pos < text.length; pos++) {
      if (sharedBudget && sharedBudget.remaining <= 0) return false;
      const ch = text[pos]!;
      next.length = 0;
      gen++;
      for (let idx = 0; idx < current.length; idx++) {
        if (sharedBudget && --sharedBudget.remaining <= 0) return false;
        const st = states[current[idx]!]!;
        if (st.kind === 'pred' && st.test(ch)) {
          if (addClosure(next, st.out, pos + 1)) return true;
        }
      }
      if (!anchored) {
        if (addClosure(next, currentNfa.start, pos + 1)) return true;
      }
      const swap = current;
      current = next;
      next = swap;
    }
    return false;
  };
  return testFrom(nfa, 0, false, budget) || false;
}

export function compileValidatedCustomRegex(pattern: string): LinearNfa | null {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_PATTERN_LENGTH) return null;
  try {
    new RegExp(trimmed, 'i');
  } catch {
    return null;
  }
  const ast = parseCustomPattern(trimmed);
  if (!ast) return null;
  const normalizedAst = normalizeAst(ast);
  if (requiredConsumedLiteralCount(normalizedAst) === 0) return null;
  if (hasUnsafeAst(normalizedAst)) return null;
  const nfa = buildNfa(normalizedAst);
  if (!nfa) return null;
  // Reject vacuous/catch-all patterns (e.g. `.*`, `. {20}`, `[^\\n]{10,}`)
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
 * Validates untrusted user/workspace infrastructure patterns with the
 * authoritative ECMAScript parser and compiles a bounded linear/Thompson NFA
 * (zero backtracking / ReDoS) with bounded zero-width lookahead support.
 */
export function isSafeCustomRegex(pattern: string): boolean {
  return compileValidatedCustomRegex(pattern) !== null;
}
