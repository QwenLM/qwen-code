/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const JS_TEST_CALL_AT_POS_RE =
  /^(?:it|test|describe|suite)\s*(?:\??\.\s*(?:concurrent|sequential|describe))*\s*(?:(\??\.\s*(?:each|for)(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*(?:\(|`[^`]*`\s*(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*\(|`))|(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*\()/;

export const JS_SKIP_OPTION_RE =
  /(?:^|[,\s{])(?:\[\s*['"`]|['"`]?)(?:(?:skip|todo)['"`]?\s*\]?\s*:\s*(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|void\s+0\b|NaN\b|!\s*1|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^&|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S|(?:skipIf|runIf)['"`]?\s*\]?\s*:\s*\S)/;

export const JS_SKIP_OPTION_SHORTHAND_RE =
  /(?:^|,)\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf)['"`]?\s*\]?\s*(?=\s*(?:[,}]|$))/;

export const JS_SKIP_COMPUTED_OPTION_RE =
  /(?:^|[,\s{])\[\s*[^\]]+\s*\]\s*:\s*(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|void\s+0\b|NaN\b|!\s*1|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^&|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S/;

export interface OptionReference {
  name: string;
  added: boolean;
  index: number;
  path?: string;
}

export interface TestCallOptionTracker {
  parenDepth: number;
  braceDepth: number;
  argIndex: number;
  argHasFunction: boolean;
  atArgStart: boolean;
  inOptionsObject: boolean;
  isEachDataTable: boolean;
  seenCallback: boolean;
  optionText: string;
  optionAddedByChar: boolean[];
}

export function hasOpenTestCallArgumentPhase(
  stack: TestCallOptionTracker[],
): boolean {
  return stack.some((frame) => !frame.isEachDataTable && !frame.seenCallback);
}

export interface OptionValueTaint {
  spreadTainted: boolean;
  spreadAdded: boolean;
  truthy: boolean | null;
  truthyAdded: boolean;
}

export type OptionTaintResolver = (name: string) => OptionValueTaint | null;

export interface OptionValueTruthiness {
  known: boolean;
  truthy: boolean;
  added: boolean;
}

export function optionValueStaticTruthiness(
  raw: string,
  resolve?: OptionTaintResolver,
): OptionValueTruthiness {
  const value = raw.trim().replace(/;$/, '').trim();
  if (!value) return { known: false, truthy: false, added: false };
  if (!JS_SKIP_OPTION_RE.test(`skip: ${value}`)) {
    return { known: true, truthy: false, added: false };
  }
  if (/^(?:true|[1-9]\d*(?:\.\d+)?)(?:\s+as\s+const)?$/.test(value)) {
    return { known: true, truthy: true, added: false };
  }
  const ident = /^([A-Za-z_$][\w$]*)(?:\s+as\s+const)?$/.exec(value);
  if (ident && resolve) {
    const taint = resolve(ident[1]!);
    if (taint && taint.truthy !== null) {
      return { known: true, truthy: taint.truthy, added: taint.truthyAdded };
    }
  }
  return { known: false, truthy: false, added: false };
}

function splitOptionTopLevel(
  text: string,
): Array<{ start: number; end: number }> {
  const segments: Array<{ start: number; end: number }> = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      segments.push({ start, end: i });
      start = i + 1;
    }
  }
  segments.push({ start, end: text.length });
  return segments;
}

export function optionTextEffectiveSkip(
  text: string,
  addedByChar: readonly boolean[],
  resolve?: OptionTaintResolver,
): { skip: boolean; added: boolean } {
  let skip = false;
  let added = false;
  for (const seg of splitOptionTopLevel(text)) {
    const raw = text.slice(seg.start, seg.end);
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const segStart = seg.start + (raw.length - raw.trimStart().length);
    const segAdded = addedByChar
      .slice(segStart, segStart + trimmed.length)
      .some(Boolean);
    if (trimmed.startsWith('...')) {
      const spread =
        /^\.\.\.\s*([A-Za-z_$][\w$]*)(?:\s+(?:as|satisfies)\s+[\s\S]+)?$/.exec(
          trimmed,
        );
      if (spread?.[1] && resolve) {
        const taint = resolve(spread[1]);
        if (taint?.spreadTainted) {
          skip = true;
          added = segAdded || taint.spreadAdded;
        }
      } else if (
        !spread?.[1] &&
        /\b(?:skipIf|runIf|fixme|todo|skip)\b/.test(trimmed)
      ) {
        skip = true;
        added = segAdded;
      }
      continue;
    }
    const prop =
      /^(?:\[\s*['"`]?(skip|todo|skipIf|runIf|fixme)['"`]?\s*\]|['"`]?(skip|todo|skipIf|runIf|fixme)['"`]?)\s*:([\s\S]*)$/.exec(
        trimmed,
      );
    if (prop) {
      const key = (prop[1] ?? prop[2])!;
      const value = prop[3]!;
      let truthy: boolean;
      let valueAdded = segAdded;
      if (key === 'skipIf' || key === 'runIf') {
        truthy = /\S/.test(value);
      } else {
        const staticTruthy = optionValueStaticTruthiness(value, resolve);
        if (staticTruthy.known) {
          truthy = staticTruthy.truthy;
          valueAdded = segAdded || staticTruthy.added;
        } else {
          truthy = JS_SKIP_OPTION_RE.test(trimmed);
        }
      }
      skip = truthy;
      added = truthy ? valueAdded : false;
      continue;
    }
    if (
      /^(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?$/.test(
        trimmed,
      )
    ) {
      skip = true;
      added = segAdded;
      continue;
    }
    if (trimmed.startsWith('[') && JS_SKIP_COMPUTED_OPTION_RE.test(raw)) {
      skip = true;
      added = segAdded;
    }
  }
  return { skip, added };
}

export function optionTextHasAddedSkip(
  text: string,
  addedByChar: readonly boolean[],
  resolve?: OptionTaintResolver,
): boolean {
  const effective = optionTextEffectiveSkip(text, addedByChar, resolve);
  return effective.skip && effective.added;
}

export function truthyOptionMemberPaths(body: string): string[] {
  const paths: string[] = [];
  for (const seg of splitOptionTopLevel(body)) {
    const raw = body.slice(seg.start, seg.end).trim();
    if (!raw || raw.startsWith('...')) continue;
    const prop =
      /^(?:\[\s*['"`]?([A-Za-z_$][\w$]*)['"`]?\s*\]|['"`]?([A-Za-z_$][\w$]*)['"`]?)\s*:([\s\S]*)$/.exec(
        raw,
      );
    if (!prop) continue;
    const key = (prop[1] ?? prop[2])!;
    if (/^(?:skip|todo|skipIf|runIf|fixme)$/.test(key)) continue;
    const value = prop[3]!.trim();
    if (!value.startsWith('{')) continue;
    const close = findMatchingDelimiterIndex(value, 0, '{', '}');
    if (close < 0) continue;
    const inner = value.slice(1, close);
    const innerAdded = Array.from(inner, () => false);
    if (optionTextEffectiveSkip(inner, innerAdded).skip) paths.push(key);
    for (const nested of truthyOptionMemberPaths(inner)) {
      paths.push(`${key}.${nested}`);
    }
  }
  return paths;
}

type PendingAliasDeclaration = { sanitized: string; raw: string };

type TestRootAliasDeclarationState = {
  importDecl: PendingAliasDeclaration | null;
  requireDecl: PendingAliasDeclaration | null;
  lastDeclaredAliases: Set<string>;
};

const testRootAliasDeclarationStates = new WeakMap<
  Set<string>,
  TestRootAliasDeclarationState
>();

function testRootAliasDeclarationState(
  aliases: Set<string>,
): TestRootAliasDeclarationState {
  let state = testRootAliasDeclarationStates.get(aliases);
  if (!state) {
    state = {
      importDecl: null,
      requireDecl: null,
      lastDeclaredAliases: new Set(),
    };
    testRootAliasDeclarationStates.set(aliases, state);
  }
  return state;
}

const NODE_TEST_MODULE_RE = /(['"])node:test\1/;

function registerNamedImportAliases(
  clause: string,
  aliases: Set<string>,
  added: Set<string>,
): void {
  const brace = /\{([\s\S]*?)\}/.exec(clause);
  if (!brace) return;
  for (const spec of brace[1]!.split(',')) {
    const alias =
      /^\s*(?:it|test|describe|suite)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(spec);
    if (alias?.[1]) {
      aliases.add(alias[1]);
      added.add(alias[1]);
    }
  }
}

function parseCompleteImportDeclaration(
  sanitized: string,
  raw: string,
  aliases: Set<string>,
): Set<string> {
  const added = new Set<string>();
  if (/^\s*import\s+type\b/.test(sanitized)) return added;
  const clause = /^\s*import\s+([\s\S]*?)\s+from\b/.exec(sanitized);
  if (!clause) return added;
  registerNamedImportAliases(clause[1]!, aliases, added);
  if (!NODE_TEST_MODULE_RE.test(raw)) return added;
  // The default export of `node:test` is the test() function itself.
  const beforeBrace = clause[1]!.split('{')[0]!;
  const def = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(beforeBrace);
  if (def?.[1]) {
    aliases.add(def[1]);
    added.add(def[1]);
  }
  const defaultAs = /\bdefault\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause[1]!);
  if (defaultAs?.[1]) {
    aliases.add(defaultAs[1]);
    added.add(defaultAs[1]);
  }
  return added;
}

function importDeclarationComplete(sanitized: string): boolean {
  if (sanitized.includes('{')) {
    return /\}\s*from\s*['"][^'"]*['"]/.test(sanitized);
  }
  return /\bfrom\s*['"][^'"]*['"]/.test(sanitized);
}

function requireDestructureComplete(sanitized: string): boolean {
  return /\}\s*=\s*require\s*\(\s*['"][^'"]*['"]\s*\)/.test(sanitized);
}

function registerRequireDestructureAliases(
  sanitized: string,
  aliases: Set<string>,
): Set<string> {
  const added = new Set<string>();
  const brace = /\{([\s\S]*?)\}/.exec(sanitized);
  if (!brace) return added;
  for (const spec of brace[1]!.split(',')) {
    const alias =
      /^\s*(?:it|test|describe|suite)\s*:\s*([A-Za-z_$][\w$]*)\s*$/.exec(spec);
    if (alias?.[1]) {
      aliases.add(alias[1]);
      added.add(alias[1]);
    }
  }
  return added;
}

/**
 * Stack-based scanner for `it/test/describe(...)` argument lists across nested
 * `describe` blocks, same-line multiple calls, TS generic calls, and multiline
 * `test.each([...])(...)` tables. Captures option object literals at the start
 * of a top-level argument slot and inside wrappers such as `Object.freeze({...})`
 * in an options argument, while skipping callback bodies and `.each` data tables.
 */
export function registerTestRootAliases(
  line: string,
  aliases: Set<string>,
  rawLine: string = line,
): void {
  const state = testRootAliasDeclarationState(aliases);
  state.lastDeclaredAliases = new Set();
  if (state.importDecl) {
    const decl = state.importDecl;
    decl.sanitized += `\n${line}`;
    decl.raw += `\n${rawLine}`;
    if (importDeclarationComplete(decl.sanitized)) {
      state.importDecl = null;
      state.lastDeclaredAliases = parseCompleteImportDeclaration(
        decl.sanitized,
        decl.raw,
        aliases,
      );
    } else if (decl.sanitized.includes(';')) {
      state.importDecl = null;
    }
    return;
  }
  if (state.requireDecl) {
    const decl = state.requireDecl;
    decl.sanitized += `\n${line}`;
    decl.raw += `\n${rawLine}`;
    if (requireDestructureComplete(decl.sanitized)) {
      state.requireDecl = null;
      if (NODE_TEST_MODULE_RE.test(decl.raw)) {
        state.lastDeclaredAliases = registerRequireDestructureAliases(
          decl.sanitized,
          aliases,
        );
      }
    } else if (decl.sanitized.includes(';')) {
      state.requireDecl = null;
    }
    return;
  }
  if (/^\s*import\s+(?!['"(])(?!type\b)/.test(line)) {
    if (importDeclarationComplete(line)) {
      state.lastDeclaredAliases = parseCompleteImportDeclaration(
        line,
        rawLine,
        aliases,
      );
    } else {
      state.importDecl = { sanitized: line, raw: rawLine };
    }
    return;
  }
  if (/^\s*(?:export\s+)?(?:const|let|var)\s*\{/.test(line)) {
    if (requireDestructureComplete(line)) {
      if (NODE_TEST_MODULE_RE.test(rawLine)) {
        state.lastDeclaredAliases = registerRequireDestructureAliases(
          line,
          aliases,
        );
      }
    } else if (!line.includes(';')) {
      state.requireDecl = { sanitized: line, raw: rawLine };
    }
    return;
  }
  const direct =
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"][^'"]*['"]\s*\)/.exec(
      line,
    );
  if (direct?.[1] && NODE_TEST_MODULE_RE.test(rawLine)) {
    aliases.add(direct[1]);
    state.lastDeclaredAliases = new Set([direct[1]]);
  }
}

interface TestRootAliasShadowState {
  shadows: Array<{ names: string[]; depth: number }>;
  pendingArrow: { names: string[]; depth: number } | null;
  pendingDestructure: {
    open: '{' | '[';
    text: string;
    phase: 'pattern' | 'tail';
    names: string[];
    tail: string;
    depth: number;
  } | null;
  expressionShadows: string[];
  expressionOpen: boolean;
  hoistedVarShadows: Array<{
    names: string[];
    startLine: number;
    endLine: number;
  }>;
  lineNumber: number;
}

const testRootAliasShadowStates = new WeakMap<
  Set<string>,
  TestRootAliasShadowState
>();

function testRootAliasShadowState(
  aliases: Set<string>,
): TestRootAliasShadowState {
  let state = testRootAliasShadowStates.get(aliases);
  if (!state) {
    state = {
      shadows: [],
      pendingArrow: null,
      pendingDestructure: null,
      expressionShadows: [],
      expressionOpen: false,
      hoistedVarShadows: [],
      lineNumber: 0,
    };
    testRootAliasShadowStates.set(aliases, state);
  }
  return state;
}

function startsRegexAfterToken(token: string): boolean {
  if (!token) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(token)) {
    return /^(?:return|throw|case|delete|void|typeof|instanceof|in|of|new|yield|await|else|do|export|default)$/.test(
      token,
    );
  }
  if (token === '++' || token === '--') return false;
  // A `/` right before the opener means division by a regex literal; `//`
  // comments are dispatched before this check.
  return /^(?:=>|[([{:;,=!&|?+\-*%~^<>/])$/.test(token);
}

function buildLineCloserSuffix(source: string, base: number): Int32Array {
  // Regex literals cannot span lines; a `/` without a same-line closer is
  // division or a JSX closing tag, not a regex opener. One left-to-right walk
  // records, for every unescaped `/` on the line, the earliest candidate
  // offset it closes for (a `[` still open makes it close only for candidates
  // after that bracket), and suffix minima answer every later candidate in
  // O(1) instead of rescanning to end-of-line. `//` in code position ends the
  // search: a comment slash never closes a regex opener.
  let end = source.indexOf('\n', base);
  if (end < 0) end = source.length;
  const len = end - base;
  const inf = len + 1;
  const closers = new Int32Array(len + 1).fill(inf);
  let lastBracket = -1;
  let bracketOpen = false;
  for (let off = 0; off < len; off++) {
    const c = source[base + off]!;
    if (c === '\\') {
      off++;
      continue;
    }
    if (c === '[') {
      lastBracket = off;
      bracketOpen = true;
      continue;
    }
    if (c === ']') {
      lastBracket = off;
      bracketOpen = false;
      continue;
    }
    if (c === '/') {
      if (!bracketOpen && source[base + off + 1] === '/') break;
      closers[off] = bracketOpen ? lastBracket + 1 : 0;
    }
  }
  const suffix = new Int32Array(len + 2).fill(inf);
  for (let k = len - 1; k >= 0; k--) {
    suffix[k] = Math.min(suffix[k + 1]!, closers[k]!);
  }
  return suffix;
}

function maskForBraceScan(source: string): string {
  let out = '';
  let mode:
    | 'code'
    | 'line'
    | 'block'
    | 'single'
    | 'double'
    | 'template'
    | 'regex' = 'code';
  let lastToken = '';
  let regexClass = false;
  let lineStart = 0;
  let closerLine = -1;
  let closerBase = -1;
  let closerSuffix: Int32Array | null = null;
  let ltAfterValue = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '\n') {
      lineStart = i + 1;
      closerLine = -1;
      closerSuffix = null;
    }
    if (mode === 'regex') {
      if (ch === '\\') {
        out += next === '\n' ? ' \n' : '  ';
        if (next === '\n') {
          lineStart = i + 2;
          closerLine = -1;
          closerSuffix = null;
        }
        i++;
      } else if (ch === '\n') {
        out += '\n';
        mode = 'code';
        regexClass = false;
        lastToken = '/';
      } else if (ch === '[') {
        out += ' ';
        regexClass = true;
      } else if (ch === ']') {
        out += ' ';
        regexClass = false;
      } else if (ch === '/' && !regexClass) {
        out += ' ';
        mode = 'code';
        lastToken = 'value';
      } else {
        out += ' ';
      }
    } else if (mode === 'code') {
      if (ch === '/' && next === '/') {
        out += '  ';
        i++;
        mode = 'line';
      } else if (ch === '/' && next === '*') {
        out += '  ';
        i++;
        mode = 'block';
      } else if (
        ch === '/' &&
        !(lastToken === '<' && !ltAfterValue) &&
        startsRegexAfterToken(lastToken)
      ) {
        if (closerLine !== lineStart) {
          closerLine = lineStart;
          closerBase = i;
          closerSuffix = buildLineCloserSuffix(source, i);
        }
        const rel = i - closerBase;
        if (
          closerSuffix !== null &&
          rel >= 0 &&
          closerSuffix[rel + 1]! <= rel
        ) {
          out += ' ';
          mode = 'regex';
          regexClass = false;
        } else {
          out += ch;
          lastToken = ch;
        }
      } else if (ch === "'") {
        out += ' ';
        mode = 'single';
      } else if (ch === '"') {
        out += ' ';
        mode = 'double';
      } else if (ch === '`') {
        out += ' ';
        mode = 'template';
      } else if (/[A-Za-z_$0-9]/.test(ch)) {
        const match = /^[A-Za-z_$0-9]+/.exec(source.slice(i))!;
        out += match[0];
        let p = i - 1;
        while (p >= 0 && /\s/.test(source[p]!)) p--;
        const prev = source[p] ?? '';
        // A reserved word used as a property name is a value, not a keyword:
        // `obj.default / 2` and `this.#default / 2` are division, not a
        // regex opener.
        lastToken =
          prev === '.' ||
          prev === '#' ||
          (prev === '?' && source[p - 1] === '.')
            ? 'value'
            : match[0];
        i += match[0].length - 1;
      } else if ((ch === '+' || ch === '-') && next === ch) {
        out += '  ';
        i++;
        lastToken = ch + ch;
      } else {
        out += ch;
        if (!/\s/.test(ch)) {
          if (ch === '<') {
            let p = i - 1;
            while (p >= 0 && /\s/.test(source[p]!)) p--;
            ltAfterValue = /[\w$)'"`\]]/.test(source[p] ?? '');
          }
          lastToken = ch;
        }
      }
    } else if (mode === 'line') {
      if (ch === '\n') {
        out += '\n';
        mode = 'code';
      } else {
        out += ' ';
      }
    } else if (mode === 'block') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i++;
        mode = 'code';
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
    } else {
      const quote = mode === 'single' ? "'" : mode === 'double' ? '"' : '`';
      if (ch === '\\') {
        out += next === '\n' ? ' \n' : '  ';
        if (next === '\n') {
          lineStart = i + 2;
          closerLine = -1;
          closerSuffix = null;
        }
        i++;
      } else if (ch === quote) {
        out += ' ';
        mode = 'code';
        lastToken = 'value';
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
    }
  }
  return out;
}

function flattenTypeBraces(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(/\{[^{}]*\}/g, '()');
    if (next === out) break;
    out = next;
  }
  return out;
}

function typePartHasBodyBrace(typePart: string): boolean {
  // A return type may hold brace groups only where a type starts
  // (`: { a: 1 }`, `: Array<{ a: 1 }>`); a brace after a completed type
  // (`: void { ... }`) belongs to an earlier function body.
  let expectType = true;
  let i = 0;
  while (i < typePart.length) {
    const c = typePart[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '{') {
      if (!expectType) return true;
      let depth = 0;
      let j = i;
      for (; j < typePart.length; j++) {
        const d = typePart[j]!;
        if (d === '{') depth++;
        else if (d === '}') {
          depth--;
          if (depth === 0) break;
        }
      }
      if (j >= typePart.length) return true;
      i = j + 1;
      expectType = false;
      continue;
    }
    if (c === '(' || c === '[') {
      const close = c === '(' ? ')' : ']';
      let depth = 0;
      let j = i;
      for (; j < typePart.length; j++) {
        if (typePart[j] === c) depth++;
        else if (typePart[j] === close) {
          depth--;
          if (depth === 0) break;
        }
      }
      if (j >= typePart.length) return true;
      i = j + 1;
      expectType = false;
      continue;
    }
    if (c === '>' && typePart[i - 1] !== '=') {
      // Closing a generic argument list completes the type; a brace after it
      // starts a body, not another type.
      expectType = false;
      i++;
      continue;
    }
    if (/[|&<,>?:=]/.test(c)) {
      expectType = true;
      i++;
      continue;
    }
    const word = /^[\p{L}\p{N}_$.'"-]+/u.exec(typePart.slice(i));
    if (word) {
      const token = word[0];
      if (
        /^(?:keyof|readonly|typeof|infer|new|asserts|extends|is|unique)$/.test(
          token,
        )
      ) {
        expectType = true;
        i += token.length;
        continue;
      }
      if (token.startsWith('.')) {
        // Member continuation after a completed type (`import('x').Foo`,
        // `A . B`); a leading dot cannot start a type.
        if (expectType) return true;
        i += token.length;
        if (token === '.') {
          const next = /^\s*[\p{L}\p{N}_$]+/u.exec(typePart.slice(i));
          if (!next) return true;
          i += next[0].length;
        }
        continue;
      }
      if (!expectType) return true;
      i += token.length;
      expectType = false;
      continue;
    }
    i++;
  }
  return false;
}

function functionParamListOpen(before: string, from: number): number {
  // A generic parameter list can hold brace groups (`<T extends { a: 1 }>`);
  // only braces outside a balanced `<...>` list end the candidate head.
  let angle = 0;
  for (let i = from; i < before.length; i++) {
    const c = before[i]!;
    if (c === '<') angle++;
    else if (c === '>' && before[i - 1] !== '=') {
      if (angle > 0) angle--;
    } else if (angle === 0) {
      if (c === '(') return i;
      if (c === '{' || c === ';') return -1;
    }
  }
  return -1;
}

function stripTrailingGenericParams(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith('>')) return text;
  let angle = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const c = trimmed[i]!;
    if (c === '>' && trimmed[i - 1] !== '=') angle++;
    else if (c === '<') {
      angle--;
      if (angle === 0) return trimmed.slice(0, i);
      if (angle < 0) return text;
    }
  }
  return text;
}

function returnTypeTail(tail: string): string | null {
  if (!/^\s*:/.test(tail)) return tail;
  const typePart = tail.replace(/^\s*:/, '');
  if (typePartHasBodyBrace(typePart)) return null;
  return ':' + flattenTypeBraces(typePart);
}

function isFunctionHeadWithTypedParams(before: string): boolean {
  // A parameter or return type can carry brace groups (`a: { b: number }`)
  // that the plain `[^{};]*` function-head pattern cannot cross; match the
  // parameter list by paren depth instead.
  let from = 0;
  for (;;) {
    const fnIdx = before.indexOf('function', from);
    if (fnIdx < 0) return false;
    from = fnIdx + 8;
    if (fnIdx > 0 && /[\p{L}\p{N}_$.#]/u.test(before[fnIdx - 1]!)) continue;
    if (from < before.length && /[\p{L}\p{N}_$]/u.test(before[from]!)) {
      continue;
    }
    const open = functionParamListOpen(before, from);
    if (open < 0) continue;
    let depth = 0;
    let close = -1;
    for (let i = open; i < before.length; i++) {
      const c = before[i]!;
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) continue;
    const tail = returnTypeTail(before.slice(close + 1));
    if (tail === null) continue;
    if (/^\s*(?::[^{};]*)?\s*$/.test(tail)) return true;
  }
}

const METHOD_HEAD_PREFIX_SOURCE =
  '(?:^|[;{},\\n])\\s*(?:@[A-Za-z_$][\\w$]*(?:\\([^()]*\\))?\\s*)*(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set)\\s+)*(?:\\*\\s*)?(?!if\\b|for\\b|while\\b|switch\\b|catch\\b|with\\b|return\\b)(?:#[A-Za-z_$][\\w$]*|[A-Za-z_$][\\w$]*|\\[[^[\\]{}]+\\]|(?=\\())\\s*(?:<[^>{}]*>)?\\s*';
const NARROW_METHOD_HEAD_RE = new RegExp(
  `${METHOD_HEAD_PREFIX_SOURCE}\\([^()]*\\)\\s*(?::[^{};]*)?\\s*$`,
);
const METHOD_HEAD_ANCHOR_RE = new RegExp(`${METHOD_HEAD_PREFIX_SOURCE}$`);

function isMethodHeadWithParenParams(before: string): boolean {
  // A method parameter list can contain its own parentheses (`cb: () => void`,
  // `a = f(1)`); the narrow `\([^()]*\)` head pattern cannot match it. Match
  // the parameter list by paren depth with the same head grammar before it.
  for (
    let close = before.lastIndexOf(')');
    close >= 0;
    // lastIndexOf clamps a negative position to 0, so close === 0 would repeat.
    close = close === 0 ? -1 : before.lastIndexOf(')', close - 1)
  ) {
    const tail = returnTypeTail(before.slice(close + 1));
    if (tail === null || !/^\s*(?::[^{};]*)?\s*$/.test(tail)) continue;
    let depth = 0;
    let open = -1;
    for (let i = close; i >= 0; i--) {
      const c = before[i]!;
      if (c === ')') depth++;
      else if (c === '(') {
        depth--;
        if (depth === 0) {
          open = i;
          break;
        }
      }
    }
    if (open <= 0) continue;
    if (
      METHOD_HEAD_ANCHOR_RE.test(
        stripTrailingGenericParams(before.slice(0, open)),
      )
    )
      return true;
  }
  return false;
}

function looksLikeFunctionBrace(
  masked: string,
  braceIndex: number,
  parentKind: string,
  lastFunctionPos: number,
): boolean {
  const before = masked.slice(Math.max(0, braceIndex - 400), braceIndex);
  if (/=>\s*$/.test(before)) return true;
  // A long signature moves the `function` keyword out of the narrow window;
  // reuse the tracked keyword position instead of widening the slice.
  let fnBefore = before;
  if (
    !/\bfunction\b/.test(before) &&
    lastFunctionPos >= 0 &&
    braceIndex - lastFunctionPos <= 4096
  ) {
    fnBefore = masked.slice(lastFunctionPos, braceIndex);
  }
  if (
    /\bfunction\b/.test(fnBefore) &&
    isFunctionHeadWithTypedParams(fnBefore)
  ) {
    return true;
  }
  if (/\bstatic\s*$/.test(before)) return true;
  if (
    !NARROW_METHOD_HEAD_RE.test(before) &&
    !(
      (parentKind === 'class' || parentKind === 'object') &&
      isMethodHeadWithParenParams(before)
    )
  ) {
    return false;
  }
  // A bare name with a complete call and the brace on a later line is a call
  // statement plus a bare block at statement position; only class/object
  // bodies make that shape a (Allman-style) method head.
  if (
    parentKind !== 'class' &&
    parentKind !== 'object' &&
    /\)\s*(?::[^{};]*)?\s*\n\s*$/.test(before)
  ) {
    return false;
  }
  return true;
}

function frameKindBeforeBrace(
  masked: string,
  braceIndex: number,
  parentKind: string,
  lastClassPos: number,
): string {
  const before = masked.slice(Math.max(0, braceIndex - 400), braceIndex);
  // A class header longer than the narrow window still names the body; the
  // tracked keyword position avoids rescanning a fixed window per brace.
  let classBefore = before;
  if (
    !/\bclass\b/.test(classBefore) &&
    lastClassPos >= 0 &&
    braceIndex - lastClassPos <= 4096
  ) {
    classBefore = masked.slice(lastClassPos, braceIndex);
  }
  // Braces inside generic constraints or heritage call arguments must not
  // hide the class keyword from the body classification.
  let flat = classBefore.replace(/=>/g, '= ');
  for (let n = 0; n < 4; n++) {
    const next = flat
      .replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, '')
      .replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, '()');
    if (next === flat) break;
    flat = next;
  }
  if (/\bclass\b[^{};]*$/.test(flat)) return 'class';
  // Unquoted `case` labels open bare blocks, not object literals; `case` is
  // also a legal object property name, so object bodies are excluded.
  if (
    parentKind !== 'object' &&
    /(?:^|[;{}\n])\s*case\b[^{};]*:\s*$/.test(before)
  ) {
    return 'other';
  }
  // A statement label (`loop: {`, `default: {`, `if (x) loop: {`, including
  // same-line chains like `default: loop: {`) opens a bare block;
  // `default:` is only a label outside an object body, where it is a property.
  if (
    parentKind !== 'object' &&
    /(?:^|[;{}\n)])(?:\s*[A-Za-z_$][\w$]*\s*:)*\s*[A-Za-z_$][\w$]*\s*:\s*$/.test(
      before,
    )
  ) {
    return 'other';
  }
  if (
    /[=(:,[?&|]\s*$/.test(before) ||
    /\b(?:return|default|yield|throw|void|typeof|of|in|case)\s*$/.test(before)
  ) {
    return 'object';
  }
  return 'other';
}

export function prepareSourceLines(
  source: string,
  aliases: Set<string>,
): string[] {
  const lines = source.split('\n');
  const state = testRootAliasShadowState(aliases);
  const masked = maskForBraceScan(source);
  const moduleBlock = {
    startLine: 1,
    endLine: lines.length,
    isFunction: true,
    // Module-level var cannot legitimately shadow an import alias; leaving it
    // unclosed keeps desynced brace scans (e.g. /}/) fail-closed.
    closed: false,
    kind: 'other',
  };
  const stack = [moduleBlock];
  const varDeclarations: Array<{
    name: string;
    block: { startLine: number; endLine: number; closed: boolean };
  }> = [];
  let line = 1;
  let lastClassPos = -1;
  let lastFunctionPos = -1;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]!;
    if (
      ch === 'c' &&
      masked.startsWith('class', i) &&
      !/[\p{L}\p{N}_$]/u.test(masked[i - 1] ?? ' ') &&
      !/[\p{L}\p{N}_$]/u.test(masked[i + 5] ?? ' ')
    ) {
      let j = i + 5;
      while (j < masked.length && /\s/.test(masked[j]!)) j++;
      // A `class:` property name inside a type constraint is not a keyword.
      if (j < masked.length && /[\p{L}\p{N}_$<{]/u.test(masked[j]!)) {
        lastClassPos = i;
      }
    }
    if (
      ch === 'f' &&
      masked.startsWith('function', i) &&
      !/[\p{L}\p{N}_$.#]/u.test(masked[i - 1] ?? ' ') &&
      !/[\p{L}\p{N}_$]/u.test(masked[i + 8] ?? ' ')
    ) {
      let j = i + 8;
      while (j < masked.length && /\s/.test(masked[j]!)) j++;
      if (j < masked.length && /[\p{L}\p{N}_$(*]/u.test(masked[j]!)) {
        lastFunctionPos = i;
      }
    }
    if (ch === '\n') {
      line++;
      continue;
    }
    if (ch === '{') {
      stack.push({
        startLine: line,
        endLine: lines.length,
        isFunction: looksLikeFunctionBrace(
          masked,
          i,
          stack[stack.length - 1]!.kind,
          lastFunctionPos,
        ),
        kind: frameKindBeforeBrace(
          masked,
          i,
          stack[stack.length - 1]!.kind,
          lastClassPos,
        ),
        closed: false,
      });
      continue;
    }
    if (ch === '}') {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        closed.endLine = line;
        closed.closed = true;
      }
      continue;
    }
    if (
      masked.startsWith('var', i) &&
      !/[\w$]/.test(masked[i - 1] ?? '') &&
      /\s/.test(masked[i + 3] ?? '')
    ) {
      let j = i + 3;
      while (j < masked.length && /\s/.test(masked[j]!)) j++;
      const match = /^([A-Za-z_$][\w$]*)/.exec(masked.slice(j));
      if (match?.[1]) {
        let block = moduleBlock;
        for (let k = stack.length - 1; k > 0; k--) {
          if (stack[k]!.isFunction) {
            block = stack[k]!;
            break;
          }
        }
        varDeclarations.push({ name: match[1], block });
        i = j + match[1].length - 1;
      }
    }
  }
  for (const declaration of varDeclarations) {
    if (!declaration.block.closed) continue;
    state.hoistedVarShadows.push({
      names: [declaration.name],
      startLine: declaration.block.startLine,
      endLine: declaration.block.endLine,
    });
  }
  return lines;
}

function relativeBraceDeltaBefore(line: string, end: number): number {
  let delta = 0;
  for (let i = 0; i < end; i++) {
    if (line[i] === '{') delta++;
    else if (line[i] === '}') delta--;
  }
  return delta;
}

function endsWithExpressionContinuation(line: string): boolean {
  const trimmed = line.trimEnd();
  if (trimmed.endsWith('=>')) return true;
  if (/(?:^|\s)>$/.test(trimmed)) return true;
  return /[([{,?:+\-*/%&|=.^<]$/.test(trimmed);
}

function enclosingBraceRange(
  line: string,
  index: number,
): { start: number; end: number } | null {
  const opens: number[] = [];
  for (let i = 0; i < index; i++) {
    if (line[i] === '{') opens.push(i);
    else if (line[i] === '}') opens.pop();
  }
  if (opens.length === 0) return null;
  const start = opens[opens.length - 1]!;
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    if (line[i] === '{') depth++;
    else if (line[i] === '}') {
      depth--;
      if (depth === 0) return { start, end: i };
    }
  }
  return { start, end: line.length - 1 };
}

function findMatchingDelimiterIndex(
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

function splitTopLevelParts(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function collectBindingNames(pattern: string, names: string[]): void {
  let trimmed = pattern.trim();
  if (trimmed.startsWith('...')) trimmed = trimmed.slice(3).trim();
  if (!trimmed) return;
  const open = trimmed[0];
  if (open !== '{' && open !== '[') {
    const simple = /^([A-Za-z_$][\w$]*)/.exec(trimmed);
    if (simple?.[1]) names.push(simple[1]);
    return;
  }
  const close = open === '{' ? '}' : ']';
  const end = findMatchingDelimiterIndex(trimmed, 0, open, close);
  const inner = end >= 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  for (const part of splitTopLevelParts(inner)) {
    const item = part.trim();
    if (!item) continue;
    if (open === '[') {
      collectBindingNames(item, names);
      continue;
    }
    if (item.startsWith('...')) {
      collectBindingNames(item.slice(3), names);
      continue;
    }
    let depth = 0;
    let colon = -1;
    for (let i = 0; i < item.length; i++) {
      const ch = item[i]!;
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        depth = Math.max(0, depth - 1);
      } else if (ch === ':' && depth === 0) {
        colon = i;
        break;
      }
    }
    if (colon >= 0) {
      collectBindingNames(item.slice(colon + 1), names);
      continue;
    }
    const bound = /^([A-Za-z_$][\w$]*)/.exec(item);
    if (bound?.[1]) names.push(bound[1]);
  }
}

function collectDestructuredDeclarations(
  line: string,
): Array<{ names: string[]; index: number }> {
  const declarations: Array<{ names: string[]; index: number }> = [];
  for (const match of line.matchAll(/\b(?:const|let|var)\s*/g)) {
    const patternIndex = match.index + match[0].length;
    const open = line[patternIndex];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    const end = findMatchingDelimiterIndex(line, patternIndex, open, close);
    if (end < 0) continue;
    const tail = line.slice(end + 1);
    if (!/^\s*(?::[^=]+)?=/.test(tail)) continue;
    const names: string[] = [];
    collectBindingNames(line.slice(patternIndex, end + 1), names);
    if (names.length > 0) {
      declarations.push({ names, index: match.index });
    }
  }
  return declarations;
}

function isDeclarationShadowedAt(
  line: string,
  name: string,
  index: number,
  exempt?: ReadonlySet<string>,
): boolean {
  if (exempt?.has(name)) return false;
  const check = (declarationIndex: number, names: string[]) => {
    if (!names.includes(name)) return false;
    const block = enclosingBraceRange(line, declarationIndex);
    if (block) return index >= block.start && index <= block.end;
    return index >= declarationIndex;
  };
  for (const match of line.matchAll(
    /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    if (check(match.index!, [match[1]!])) return true;
  }
  for (const declaration of collectDestructuredDeclarations(line)) {
    if (check(declaration.index, declaration.names)) return true;
  }
  return false;
}

function prepareTestRootAliasShadows(
  line: string,
  aliases: ReadonlySet<string>,
  braceDepth: number,
): (name: string, index: number) => boolean {
  const state = testRootAliasShadowState(aliases as Set<string>);
  const exempt = testRootAliasDeclarationState(
    aliases as Set<string>,
  ).lastDeclaredAliases;
  const lineNumber = state.lineNumber + 1;
  state.lineNumber = lineNumber;
  let delta = 0;
  for (const ch of line) {
    if (ch === '{') delta++;
    else if (ch === '}') delta--;
  }
  const endDepth = Math.max(0, braceDepth + delta);
  const opensAllmanBlock = /^\s*\{\s*$/.test(line);
  const pendingScoped: Array<{ names: string[]; depth: number }> = [];
  if (state.pendingDestructure) {
    const pending = state.pendingDestructure;
    const close = pending.open === '{' ? '}' : ']';
    if (pending.phase === 'pattern') {
      pending.text += ` ${line}`;
      const end = findMatchingDelimiterIndex(
        pending.text,
        0,
        pending.open,
        close,
      );
      if (end >= 0) {
        collectBindingNames(pending.text.slice(0, end + 1), pending.names);
        pending.phase = 'tail';
        pending.tail = pending.text.slice(end + 1);
      }
    } else {
      pending.tail += ` ${line}`;
    }
    if (pending.phase === 'tail' && /=(?![=>])/.test(pending.tail)) {
      const names = /=\s*require\s*\(\s*['"]['"]\s*\)/.test(pending.tail)
        ? pending.names.filter((name) => !exempt.has(name))
        : pending.names;
      if (names.length > 0) {
        const shadow = { names, depth: pending.depth };
        state.shadows.push(shadow);
        pendingScoped.push(shadow);
      }
      state.pendingDestructure = null;
    } else if (pending.phase === 'tail' && /;/.test(pending.tail)) {
      state.pendingDestructure = null;
    }
  }
  state.shadows = state.shadows.filter(
    (shadow) =>
      shadow.depth <= braceDepth ||
      (opensAllmanBlock && endDepth >= shadow.depth),
  );
  const activeScoped = [...state.shadows, ...pendingScoped];
  if (
    state.expressionShadows.length > 0 &&
    !state.expressionOpen &&
    line.trim().length > 0 &&
    !/^[.?:,[\]()+\-*/%&|^<>]/.test(line.trimStart())
  ) {
    state.expressionShadows = [];
  }
  const activeExpression = new Set(state.expressionShadows);
  if (state.pendingArrow) {
    const pending = state.pendingArrow;
    state.pendingArrow = null;
    if (/^\s*\{/.test(line)) {
      const depth = endDepth > pending.depth ? endDepth : pending.depth + 1;
      const shadow = { names: pending.names, depth };
      state.shadows.push(shadow);
      activeScoped.push(shadow);
    } else {
      for (const name of pending.names) {
        activeExpression.add(name);
        state.expressionShadows.push(name);
      }
    }
  }
  const addShadow = (names: string[], depth?: number) => {
    const matched = names.filter(
      (name) => aliases.has(name) && !exempt.has(name),
    );
    if (depth !== undefined && matched.length > 0) {
      state.shadows.push({ names: matched, depth });
    }
  };
  for (const match of line.matchAll(
    /\bfunction\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/g,
  )) {
    const rest = line.slice(match.index + match[0].length);
    const opensBlock = /^\s*\{/.test(rest);
    const continuesHeader = /^\s*(?::[^;{}]*)?$/.test(rest);
    const depth = opensBlock
      ? endDepth > braceDepth
        ? endDepth
        : undefined
      : continuesHeader
        ? braceDepth + 1
        : undefined;
    addShadow(match[1]!.match(/[A-Za-z_$][\w$]*/g) ?? [], depth);
  }
  for (const match of line.matchAll(
    /(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>/g,
  )) {
    const names =
      match[1] !== undefined
        ? (match[1].match(/[A-Za-z_$][\w$]*/g) ?? [])
        : [match[2]!];
    const rest = line.slice(match.index + match[0].length);
    const opensBlock = /^\s*\{/.test(rest);
    const depth = opensBlock && endDepth > braceDepth ? endDepth : undefined;
    addShadow(names, depth);
    if (!opensBlock && /^\s*$/.test(rest)) {
      const matched = names.filter((name) => aliases.has(name));
      if (matched.length > 0) {
        state.pendingArrow = { names: matched, depth: braceDepth };
      }
    }
  }
  for (const match of line.matchAll(/\bcatch\s*\(([^)]*)\)/g)) {
    const names = match[1]!.match(/[A-Za-z_$][\w$]*/g) ?? [];
    const afterParam = match.index + match[0].length;
    const rest = line.slice(afterParam);
    const braceOffset = rest.indexOf('{');
    const opensBlock = /^\s*\{/.test(rest);
    const depth = opensBlock
      ? braceDepth +
        relativeBraceDeltaBefore(line, afterParam + braceOffset) +
        1
      : /^\s*$/.test(rest)
        ? braceDepth + 1
        : undefined;
    addShadow(names, depth);
  }
  for (const match of line.matchAll(
    /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    const depth = Math.max(
      0,
      braceDepth + relativeBraceDeltaBefore(line, match.index!),
    );
    addShadow([match[1]!], depth <= endDepth ? depth : undefined);
  }
  for (const declaration of collectDestructuredDeclarations(line)) {
    const depth = Math.max(
      0,
      braceDepth + relativeBraceDeltaBefore(line, declaration.index),
    );
    addShadow(declaration.names, depth <= endDepth ? depth : undefined);
  }
  if (!state.pendingDestructure) {
    for (const match of line.matchAll(/\b(?:const|let|var)\s*([{[])/g)) {
      const openIndex = match.index + match[0].length - 1;
      const open = match[1] as '{' | '[';
      const close = open === '{' ? '}' : ']';
      if (findMatchingDelimiterIndex(line, openIndex, open, close) >= 0) {
        continue;
      }
      state.pendingDestructure = {
        open,
        text: line.slice(openIndex),
        phase: 'pattern',
        names: [],
        tail: '',
        depth: Math.max(
          0,
          braceDepth + relativeBraceDeltaBefore(line, match.index),
        ),
      };
      break;
    }
  }
  const expressionEnd = line.indexOf(';');
  const expressionLimit = expressionEnd >= 0 ? expressionEnd : line.length;
  if (expressionEnd >= 0) {
    state.expressionShadows.length = 0;
    state.expressionOpen = false;
  } else if (state.expressionShadows.length > 0) {
    state.expressionOpen = endsWithExpressionContinuation(line);
  }
  return (name, index) => {
    if (
      state.hoistedVarShadows.some(
        (shadow) =>
          lineNumber >= shadow.startLine &&
          lineNumber <= shadow.endLine &&
          shadow.names.includes(name),
      )
    ) {
      return true;
    }
    if (activeExpression.has(name) && index < expressionLimit) return true;
    const depth = Math.max(
      0,
      braceDepth + relativeBraceDeltaBefore(line, index),
    );
    if (
      activeScoped.some(
        (shadow) => shadow.depth <= depth && shadow.names.includes(name),
      )
    ) {
      return true;
    }
    return (
      isAliasNameShadowedAt(line, name, index) ||
      isDeclarationShadowedAt(line, name, index, exempt)
    );
  };
}

const testRootAliasPatternCache = new WeakMap<
  Set<string>,
  Map<string, RegExp[]>
>();

function testRootAliasPatterns(aliases: Set<string>, alias: string): RegExp[] {
  let cache = testRootAliasPatternCache.get(aliases);
  if (!cache) {
    cache = new Map();
    testRootAliasPatternCache.set(aliases, cache);
  }
  let patterns = cache.get(alias);
  if (!patterns) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const skipBracket = `(?:\\?\\.)?\\s*\\[\\s*['"\`](?:skip|todo|skipIf|runIf|fixme)['"\`]\\s*\\]`;
    patterns = [
      new RegExp(
        `([=(])\\s*${escaped}\\b(?=\\s*(?:\\.|\\?\\.|;|,|\\)|$|${skipBracket}))`,
        'g',
      ),
      new RegExp(
        `(^|[;\\s{(=!:,&?>)[\\]}])\\s*${escaped}\\b(?=\\s*(?:\\?\\.|\\.|<|\\(|${skipBracket}|$))`,
        'g',
      ),
    ];
    cache.set(alias, patterns);
  }
  return patterns;
}

export function applyTestRootAliases(
  line: string,
  aliases: Set<string>,
  braceDepth = 0,
): string {
  if (aliases.size === 0) {
    testRootAliasShadowState(aliases).lineNumber++;
    return line;
  }
  const isShadowed = prepareTestRootAliasShadows(line, aliases, braceDepth);
  let masked = line;
  for (const alias of aliases) {
    if (!masked.includes(alias)) continue;
    for (const regex of testRootAliasPatterns(aliases, alias)) {
      masked = masked.replace(
        regex,
        (match: string, _prefix: string, offset: number) => {
          const aliasIndex = match.lastIndexOf(alias);
          if (aliasIndex < 0 || isShadowed(alias, offset + aliasIndex)) {
            return match;
          }
          return (
            match.slice(0, aliasIndex) +
            '\uE000'.repeat(alias.length) +
            match.slice(aliasIndex + alias.length)
          );
        },
      );
    }
  }
  return masked.replace(/\uE000+/g, 'test');
}

export const CAST_ALIAS_ROOT_START_RE =
  /^\s*\(*\s*(?:<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>\s*)?(?:it|test|describe|suite|t|ctx|context|this)\b/;
export const CAST_ALIAS_POST_CAST_MEMBER_RE =
  /\)\s*!*\s*(?:[.[(]|(?!(?:as|satisfies)\b)[A-Za-z_$])/;

export function isCastAliasRhs(rhs: string): boolean {
  const root = CAST_ALIAS_ROOT_START_RE.exec(rhs);
  if (!root) return false;
  const rest = rhs.slice(root[0].length);
  if (/;\s*$/.test(rest)) return false;
  if (testExtendRhsStatus(rhs) === 'balanced') return true;
  const castKeyword = /\b(?:as|satisfies)\b/.exec(rest);
  const preCast = castKeyword ? rest.slice(0, castKeyword.index) : rest;
  if (/[.[(,{}=]/.test(preCast)) return false;
  if (!castKeyword && /[;{}]|=>/.test(rest)) return false;
  return !CAST_ALIAS_POST_CAST_MEMBER_RE.test(rest);
}

export function castAliasTargetVar(beforeEq: string): string | null {
  const rest =
    /(?:^|[;{}])\s*(?:export\s+)?(?:const|let|var)\s*\{\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*\}\s*$/.exec(
      beforeEq,
    );
  if (rest) return rest[1]!;
  const m =
    /(?:^|[;{}])\s*(?:export\s+)?(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?$/.exec(
      beforeEq,
    );
  return m?.[1] ?? null;
}

function isDestructuredCallbackParam(line: string, openIdx: number): boolean {
  let depth = 0;
  let close = -1;
  for (let i = openIdx; i < line.length; i++) {
    if (line[i] === '{') depth++;
    else if (line[i] === '}') {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return false;
  return /^\s*(?::[^()]*)?(?:,[^()]*)?\)\s*(?::[^=;{}]*)?=>/.test(
    line.slice(close + 1),
  );
}

export function extractCallbackHeaderParams(line: string): string[] | null {
  const fallback = extractCallbackHeaderParamFallback(line);
  if (fallback !== null) return fallback;
  const paren =
    /(?:async\s+)?\(\s*([A-Za-z_$][\w$]*)?\s*(?::[^)]*)?(?:=[^)]*)?\)\s*(?::[^=;{}]*)?=>/.exec(
      line,
    );
  if (paren) return paren[1] ? [paren[1]] : [];
  const single = /(?:async\s+)?\b([A-Za-z_$][\w$]*)\s*=>/.exec(line);
  if (single) return [single[1]!];
  const fn =
    /(?:async\s+)?function\s*(?:[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)?\s*(?::[^)]*)?(?:=[^)]*)?\)/.exec(
      line,
    );
  if (fn) return fn[1] ? [fn[1]] : [];
  return null;
}

export function hasUnclosedParen(line: string): boolean {
  let depth = 0;
  for (const ch of line) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
  }
  return depth > 0;
}

const SPLIT_TEST_ROOT_LINE_RE =
  /^\s*(?:it|test|describe|suite)(?:\s*\??\.\s*(?:concurrent|sequential|describe))*\s*$/;

export function scanJsTestCallsOnLine(
  state: {
    callStack: TestCallOptionTracker[];
    awaitingEachCall: boolean;
    awaitingEachTemplateClose: boolean;
    optionRefs: OptionReference[];
    pendingRootCall?: boolean;
  },
  sanitized: string,
  lineIsAdded: boolean,
  resolve?: OptionTaintResolver,
): boolean {
  let foundSkip = false;
  let i = 0;
  const pushCall = (isEachDataTable: boolean) => {
    state.callStack.push({
      parenDepth: 1,
      braceDepth: 0,
      argIndex: 0,
      argHasFunction: false,
      atArgStart: true,
      inOptionsObject: false,
      isEachDataTable,
      seenCallback: false,
      optionText: '',
      optionAddedByChar: [],
    });
  };
  while (i < sanitized.length && /\s/.test(sanitized[i]!)) i++;
  if (state.pendingRootCall) {
    state.pendingRootCall = false;
    if (sanitized[i] === '(') {
      pushCall(false);
      i++;
    }
  }
  while (i < sanitized.length) {
    const ch = sanitized[i]!;
    if (state.awaitingEachTemplateClose) {
      if (ch === '`') {
        state.awaitingEachTemplateClose = false;
        state.awaitingEachCall = true;
      }
      i++;
      continue;
    }
    if (state.awaitingEachCall) {
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === '?' && sanitized[i + 1] === '.') {
        i += 2;
        continue;
      }
      if (ch === '<') {
        const gm = /^<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>/.exec(
          sanitized.slice(i),
        );
        if (gm) {
          i += gm[0].length;
          continue;
        }
      }
      state.awaitingEachCall = false;
      if (ch === '(') {
        pushCall(false);
        i++;
        continue;
      }
    }
    const atBoundary = i === 0 || /[;\s{(=!:,&?>)[\]}]/.test(sanitized[i - 1]!);
    const topBefore = state.callStack[state.callStack.length - 1];
    const allowNestedCall = !topBefore || !topBefore.isEachDataTable;
    if (atBoundary && allowNestedCall) {
      const m = JS_TEST_CALL_AT_POS_RE.exec(sanitized.slice(i));
      if (m) {
        const eachClause = m[1];
        if (eachClause && eachClause.endsWith('`')) {
          state.awaitingEachTemplateClose = true;
          i += m[0].length;
          continue;
        }
        const isEachDataTable = Boolean(
          eachClause && !eachClause.includes('`'),
        );
        pushCall(isEachDataTable);
        i += m[0].length;
        continue;
      }
    }
    const top = state.callStack[state.callStack.length - 1];
    if (!top) {
      i++;
      continue;
    }
    if (top.isEachDataTable) {
      if (ch === '(') top.parenDepth++;
      else if (ch === ')') {
        top.parenDepth--;
        if (top.parenDepth <= 0) {
          state.callStack.pop();
          state.awaitingEachCall = true;
        }
      }
      i++;
      continue;
    }
    if (
      top.inOptionsObject &&
      top.braceDepth === 1 &&
      ch === '.' &&
      sanitized.slice(i, i + 3) === '...'
    ) {
      let j = i + 3;
      while (j < sanitized.length && /\s/.test(sanitized[j]!)) j++;
      if (sanitized[j] === '{') {
        let depth = 0;
        let close = -1;
        for (let k = j; k < sanitized.length; k++) {
          if (sanitized[k] === '{') depth++;
          else if (sanitized[k] === '}') {
            depth--;
            if (depth === 0) {
              close = k;
              break;
            }
          }
        }
        if (close > j) {
          let flat = '';
          let nested = 0;
          for (const c of sanitized.slice(j + 1, close)) {
            if (c === '{') {
              nested++;
              flat += ' ';
            } else if (c === '}') {
              nested = Math.max(0, nested - 1);
              flat += ' ';
            } else {
              flat += nested === 0 ? c : ' ';
            }
          }
          const inner = `,${flat},`;
          top.optionText += inner;
          for (let k = 0; k < inner.length; k++) {
            top.optionAddedByChar.push(lineIsAdded);
          }
          i = close + 1;
          continue;
        }
      }
    }
    if (
      top.parenDepth === 1 &&
      top.braceDepth === 0 &&
      top.atArgStart &&
      top.argIndex >= 1
    ) {
      if (/[A-Za-z_$]/.test(ch)) {
        const ref =
          /^([A-Za-z_$][\w$]*)((?:\s*\.\s*[A-Za-z_$][\w$]*)*)(?=\s*(?:[,)]|$|\b(?:as|satisfies)\b))/.exec(
            sanitized.slice(i),
          );
        if (ref) {
          state.optionRefs.push({
            name: ref[1]!,
            added: lineIsAdded,
            index: i,
            path: ref[2]?.replace(/\s+/g, '').slice(1) || undefined,
          });
        }
      } else if (ch === '(') {
        const ref =
          /^\(\s*([A-Za-z_$][\w$]*)\s*\)(?=\s*(?:[,)]|$|\b(?:as|satisfies)\b))/.exec(
            sanitized.slice(i),
          );
        if (ref) {
          state.optionRefs.push({
            name: ref[1]!,
            added: lineIsAdded,
            index: i + sanitized.slice(i).indexOf(ref[1]!),
          });
        }
      }
    }
    if (
      ch === 'f' &&
      atBoundary &&
      top.argIndex >= 1 &&
      top.braceDepth === 0 &&
      /^function\b/.test(sanitized.slice(i))
    ) {
      top.argHasFunction = true;
    }
    if (ch === '>' && sanitized[i - 1] === '=' && top.braceDepth === 0) {
      if (top.argIndex >= 1) top.argHasFunction = true;
      if (top.parenDepth === 1) top.seenCallback = true;
    }
    if (top.parenDepth === 1 && top.braceDepth === 0) {
      if (ch === ',') {
        top.argIndex++;
        top.argHasFunction = false;
        top.atArgStart = true;
        i++;
        continue;
      }
      if (ch === '{') {
        const destructuredParam = isDestructuredCallbackParam(sanitized, i);
        top.braceDepth = 1;
        top.inOptionsObject = top.atArgStart && !destructuredParam;
        if (!top.atArgStart || destructuredParam) top.seenCallback = true;
        top.atArgStart = false;
        if (top.inOptionsObject) {
          top.optionText = '';
          top.optionAddedByChar.length = 0;
        }
        i++;
        continue;
      }
      if (ch === '(') {
        top.atArgStart = false;
        top.parenDepth++;
        i++;
        continue;
      }
      if (ch === ')') {
        top.parenDepth--;
        if (top.parenDepth <= 0) state.callStack.pop();
        i++;
        continue;
      }
      if (!/\s/.test(ch)) {
        top.atArgStart = false;
      }
      i++;
      continue;
    }
    if (ch === '(') {
      if (top.inOptionsObject && top.braceDepth === 1) {
        top.optionText += ch;
        top.optionAddedByChar.push(lineIsAdded);
      }
      top.parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (top.inOptionsObject && top.braceDepth === 1) {
        top.optionText += ch;
        top.optionAddedByChar.push(lineIsAdded);
      }
      top.parenDepth--;
      if (top.parenDepth <= 0) {
        state.callStack.pop();
      }
      i++;
      continue;
    }
    if (ch === '{') {
      if (
        top.braceDepth === 0 &&
        !top.inOptionsObject &&
        top.argIndex >= 1 &&
        !top.seenCallback &&
        !top.argHasFunction &&
        !isDestructuredCallbackParam(sanitized, i)
      ) {
        top.braceDepth = 1;
        top.inOptionsObject = true;
        top.optionText = '';
        top.optionAddedByChar.length = 0;
      } else {
        top.braceDepth++;
      }
      i++;
      continue;
    }
    if (ch === '}') {
      if (top.braceDepth === 1 && top.inOptionsObject) {
        // Evaluate the completed option object once so incremental prefixes
        // like `skip: f` (of `skip: false`) are never mistaken for a skip.
        if (
          optionTextHasAddedSkip(top.optionText, top.optionAddedByChar, resolve)
        ) {
          foundSkip = true;
        }
        top.inOptionsObject = false;
        top.optionText = '';
        top.optionAddedByChar.length = 0;
      }
      if (top.braceDepth > 0) top.braceDepth--;
      i++;
      continue;
    }
    if (top.braceDepth === 1 && top.inOptionsObject) {
      top.optionText += ch;
      top.optionAddedByChar.push(lineIsAdded);
    }
    i++;
  }
  state.pendingRootCall = SPLIT_TEST_ROOT_LINE_RE.test(sanitized);
  return foundSkip;
}

export interface CallableSkipAliasState {
  aliases: Map<string, { added: boolean; depth: number }>;
  restores: Array<{
    name: string;
    prev: { added: boolean; depth: number };
    depth: number;
  }>;
  pendingDestructure: {
    names: string[];
    depth: number;
    added: boolean;
    phase: 'pattern' | 'tail' | 'root';
    tail: string;
  } | null;
  pendingAlias: {
    name: string;
    depth: number;
    added: boolean;
  } | null;
}

export function createCallableSkipAliasState(): CallableSkipAliasState {
  return {
    aliases: new Map(),
    restores: [],
    pendingDestructure: null,
    pendingAlias: null,
  };
}

export function clearCallableSkipAliasState(
  state: CallableSkipAliasState,
): void {
  state.aliases.clear();
  state.restores.length = 0;
  state.pendingDestructure = null;
  state.pendingAlias = null;
}

const escapeAliasName = (name: string): string => name.replace(/\$/g, '\\$');
const SKIP_ALIAS_KEY_RE =
  /(?:^|[{,\s])(?:\[\s*)?['"`]?(skipIf|runIf|fixme|todo|skip)\b['"`]?\s*\]?\s*(?::\s*([A-Za-z_$][\w$]*))?/g;
const DESTRUCTURE_ALIAS_RE =
  /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*\(*\s*(?:it|test|describe|suite|t|ctx|context|this)\b/g;
const DIRECT_ALIAS_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*\(*\s*(?:<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>\s*)?(?:it|test|describe|suite|t|ctx|context|this)(?:\s+(?:as|satisfies)\s+(?:\([^()\n]*\)|[^;()\n])+)?\s*\)*\s*!*\s*(?:\??\.\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])(?!\s*\()/g;
const DIRECT_ALIAS_RHS_RE =
  /^\s*\(*\s*(?:<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>\s*)?(?:it|test|describe|suite|t|ctx|context|this)(?:\s+(?:as|satisfies)\s+(?:\([^()\n]*\)|[^;()\n])+)?\s*\)*\s*!*\s*(?:\??\.\s*(?:skip|todo|skipIf|runIf|fixme)\b|(?:\?\.)?\s*\[\s*['"`](?:skip|todo|skipIf|runIf|fixme)['"`]\s*\])(?!\s*\()/;
const CALLABLE_ROOT_START_RE =
  /^\s*\(*\s*(?:it|test|describe|suite|t|ctx|context|this)\b/;

function addDestructureAliasNames(names: string[], text: string): void {
  for (const key of text.matchAll(SKIP_ALIAS_KEY_RE)) {
    const local = key[2] ?? key[1]!;
    if (!names.includes(local)) names.push(local);
  }
}

function hideCallableAlias(
  state: CallableSkipAliasState,
  name: string,
  depth: number,
): void {
  const prev = state.aliases.get(name);
  if (!prev) return;
  if (prev.depth < depth) state.restores.push({ name, prev, depth });
  state.aliases.delete(name);
}

function setCallableAlias(
  state: CallableSkipAliasState,
  name: string,
  added: boolean,
  depth: number,
): void {
  const prev = state.aliases.get(name);
  if (prev && prev.depth < depth) state.restores.push({ name, prev, depth });
  state.aliases.set(name, { added, depth });
}

function extractLineParamNames(line: string): string[] {
  const names: string[] = [];
  for (const match of line.matchAll(
    /\bfunction\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/g,
  )) {
    names.push(...(match[1]!.match(/[A-Za-z_$][\w$]*/g) ?? []));
  }
  for (const match of line.matchAll(
    /(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>/g,
  )) {
    if (match[1] !== undefined) {
      names.push(...(match[1].match(/[A-Za-z_$][\w$]*/g) ?? []));
    } else if (match[2]) names.push(match[2]);
  }
  return names;
}

export function testExtendRhsStatus(
  rhs: string,
): 'none' | 'balanced' | 'unclosed' {
  const head =
    /^\s*\(*\s*(?:<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>\s*)?(?:it|test|describe|suite)(?:\s+(?:as|satisfies)\s+(?:\([^()\n]*\)|[^;()\n])+)?\s*\)*\s*!*\s*(?:\?\.|\.)\s*extend\b/.exec(
      rhs,
    );
  if (!head) return 'none';
  let idx = head[0].length;
  while (idx < rhs.length && /\s/.test(rhs[idx]!)) idx++;
  if (rhs[idx] === '<') {
    let angle = 0;
    for (let i = idx; i < rhs.length; i++) {
      const ch = rhs[i]!;
      if (ch === '<') angle++;
      else if (ch === '>' && rhs[i - 1] !== '=') {
        angle--;
        if (angle === 0) {
          idx = i + 1;
          break;
        }
      }
    }
    if (angle !== 0) return 'unclosed';
    while (idx < rhs.length && /\s/.test(rhs[idx]!)) idx++;
  }
  if (rhs[idx] !== '(') return 'none';
  let depth = 0;
  for (let i = idx; i < rhs.length; i++) {
    const ch = rhs[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return 'balanced';
    }
  }
  return 'unclosed';
}

export function parseTestExtendHead(rhs: string): {
  phase: 'none' | 'angle' | 'paren';
  depth: number;
} {
  const extendAt = /\.\s*extend\b/.exec(rhs);
  const start = extendAt ? extendAt.index + extendAt[0].length : 0;
  let phase: 'none' | 'angle' | 'paren' = 'none';
  let depth = 0;
  for (let i = start; i < rhs.length; i++) {
    const ch = rhs[i]!;
    if (phase === 'none') {
      if (/\s/.test(ch)) continue;
      if (ch === '<') {
        phase = 'angle';
        depth = 1;
      } else if (ch === '(') {
        phase = 'paren';
        depth = 1;
      } else break;
    } else if (phase === 'angle') {
      if (ch === '<') depth++;
      else if (ch === '>' && rhs[i - 1] !== '=') {
        depth--;
        if (depth <= 0) {
          phase = 'paren';
          depth = 0;
        }
      }
    } else if (ch === '(') depth++;
    else if (ch === ')') depth--;
  }
  return { phase, depth };
}

export function advanceTestExtendHead(
  initialPhase: 'none' | 'angle' | 'paren',
  initialDepth: number,
  line: string,
): { phase: 'none' | 'angle' | 'paren'; depth: number; closed: boolean } {
  let phase = initialPhase;
  let depth = initialDepth;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (phase === 'angle') {
      if (ch === '<') depth++;
      else if (ch === '>' && line[i - 1] !== '=') {
        depth--;
        if (depth <= 0) {
          phase = 'paren';
          depth = 0;
        }
      }
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth <= 0) return { phase, depth: 0, closed: true };
    }
  }
  return { phase, depth, closed: false };
}

export function extractCallbackHeaderParamFallback(
  line: string,
): string[] | null {
  let bestOpen = -1;
  let bestClose = -1;
  for (
    let open = line.indexOf('(');
    open >= 0;
    open = line.indexOf('(', open + 1)
  ) {
    let prevIdx = open - 1;
    while (prevIdx >= 0 && /\s/.test(line[prevIdx]!)) prevIdx--;
    if (prevIdx >= 0) {
      const prev = line[prevIdx]!;
      if (prev === ':' || prev === '=' || prev === ')' || prev === ']') {
        continue;
      }
      if (/[\w$]/.test(prev) && !/\basync$/.test(line.slice(0, prevIdx + 1))) {
        continue;
      }
    }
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
    if (close < 0) continue;
    if (!/=>/.test(line.slice(close + 1))) continue;
    bestOpen = open;
    bestClose = close;
  }
  if (bestOpen < 0) return null;
  const paramText = line.slice(bestOpen + 1, bestClose);
  const params: string[] = [];
  let depth = 0;
  let angle = 0;
  let start = 0;
  for (let i = 0; i < paramText.length; i++) {
    const ch = paramText[i]!;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '<') angle++;
    else if (ch === '>' && paramText[i - 1] !== '=') {
      angle = Math.max(0, angle - 1);
    } else if (ch === ',' && depth === 0 && angle === 0) {
      params.push(paramText.slice(start, i).trim());
      start = i + 1;
    }
  }
  params.push(paramText.slice(start).trim());
  const isForCall = /\b(?:test|it)\.for\b/.test(line.slice(0, bestOpen));
  const secondParam = (params[1] ?? '').trim();
  const secondName =
    /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(secondParam)?.[1] ?? '';
  const secondIsContext =
    isForCall ||
    (params.length >= 2 &&
      /^(?:t|ctx|context|testContext)$|context/i.test(secondName));
  const raw = (secondIsContext ? secondParam : (params[0] ?? '')).trim();
  const param = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(raw);
  return param?.[1] ? [param[1]] : [];
}

function isAliasNameShadowedAt(
  line: string,
  name: string,
  index: number,
): boolean {
  const paramsIncludeName = (params: string) => {
    const tokens: string[] = params.match(/[A-Za-z_$][\w$]*/g) ?? [];
    return tokens.includes(name);
  };
  for (const match of line.matchAll(
    /\bfunction\b(?:\s*\*?\s*[A-Za-z_$][\w$]*)?\s*\(/g,
  )) {
    const openParen = match.index + match[0].length - 1;
    let parenDepth = 0;
    let closeParen = -1;
    for (let i = openParen; i < line.length; i++) {
      if (line[i] === '(') parenDepth++;
      else if (line[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          closeParen = i;
          break;
        }
      }
    }
    if (closeParen < 0) continue;
    if (!paramsIncludeName(line.slice(openParen + 1, closeParen))) continue;
    let bodyStart = -1;
    let bodyEnd = line.length;
    for (let i = closeParen + 1; i < line.length; i++) {
      if (line[i] !== '{') continue;
      let depth = 0;
      let close = -1;
      for (let j = i; j < line.length; j++) {
        if (line[j] === '{') depth++;
        else if (line[j] === '}') {
          depth--;
          if (depth === 0) {
            close = j;
            break;
          }
        }
      }
      if (close < 0) {
        bodyStart = i;
        break;
      }
      let next = close + 1;
      while (next < line.length && /\s/.test(line[next]!)) next++;
      const nextCh = line[next];
      if (
        nextCh === '{' ||
        nextCh === '>' ||
        nextCh === '|' ||
        nextCh === '&'
      ) {
        i = close;
        continue;
      }
      bodyStart = i;
      bodyEnd = close + 1;
      break;
    }
    if (bodyStart >= 0 && index >= bodyStart && index < bodyEnd) return true;
  }
  for (const match of line.matchAll(
    /(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>/g,
  )) {
    const params = match[1] ?? match[2] ?? '';
    if (!paramsIncludeName(params)) continue;
    let idx = match.index + match[0].length;
    while (idx < line.length && /\s/.test(line[idx]!)) idx++;
    let end = line.length;
    if (line[idx] === '{') {
      let depth = 0;
      for (let i = idx; i < line.length; i++) {
        if (line[i] === '{') depth++;
        else if (line[i] === '}') {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
    } else {
      let paren = 0;
      let brace = 0;
      let bracket = 0;
      for (let i = idx; i < line.length; i++) {
        const ch = line[i]!;
        if (
          (ch === ';' || ch === ',' || ch === ')') &&
          paren === 0 &&
          brace === 0 &&
          bracket === 0
        ) {
          end = i;
          break;
        }
        if (ch === ')' && paren === 0 && brace === 0 && bracket === 0) {
          end = i;
          break;
        }
        if (ch === '}' && brace === 0 && paren === 0 && bracket === 0) {
          end = i;
          break;
        }
        if (ch === ']' && bracket === 0 && paren === 0 && brace === 0) {
          end = i;
          break;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
      }
    }
    if (index >= match.index && index < end) return true;
  }
  for (const match of line.matchAll(/\bcatch\s*\(([^)]*)\)/g)) {
    if (!paramsIncludeName(match[1]!)) continue;
    let bodyStart = match.index + match[0].length;
    while (bodyStart < line.length && /\s/.test(line[bodyStart]!)) {
      bodyStart++;
    }
    if (line[bodyStart] !== '{') continue;
    let depth = 0;
    let bodyEnd = line.length;
    for (let i = bodyStart; i < line.length; i++) {
      if (line[i] === '{') depth++;
      else if (line[i] === '}') {
        depth--;
        if (depth === 0) {
          bodyEnd = i + 1;
          break;
        }
      }
    }
    if (index >= bodyStart && index < bodyEnd) return true;
  }
  return false;
}

export function trackCallableSkipAliases(
  state: CallableSkipAliasState,
  sanitized: string,
  isAdded: boolean,
  lineStartDepth: number,
  braceDepth: number,
): boolean {
  for (let i = state.restores.length - 1; i >= 0; i--) {
    const restore = state.restores[i]!;
    if (restore.depth <= braceDepth) continue;
    state.restores.splice(i, 1);
    const current = state.aliases.get(restore.name);
    if (!current || current.depth >= restore.depth) {
      state.aliases.set(restore.name, restore.prev);
    }
  }
  for (const [name, alias] of [...state.aliases]) {
    if (alias.depth > braceDepth) state.aliases.delete(name);
  }
  if (state.pendingDestructure) {
    const pending = state.pendingDestructure;
    if (pending.phase === 'pattern') {
      const closeIdx = sanitized.indexOf('}');
      const segment = closeIdx >= 0 ? sanitized.slice(0, closeIdx) : sanitized;
      addDestructureAliasNames(pending.names, segment);
      if (closeIdx < 0) return false;
      pending.phase = 'tail';
      pending.tail = sanitized.slice(closeIdx + 1);
    } else if (pending.phase === 'tail') {
      pending.tail += ` ${sanitized}`;
    } else {
      if (/^\s*$/.test(sanitized)) return false;
      if (CALLABLE_ROOT_START_RE.test(sanitized)) {
        for (const name of pending.names) {
          setCallableAlias(state, name, pending.added, pending.depth);
        }
      }
      state.pendingDestructure = null;
      return false;
    }
    if (pending.phase === 'tail') {
      const eq = /=(?![=>])/.exec(pending.tail);
      if (eq) {
        const after = pending.tail.slice(eq.index + 1);
        if (CALLABLE_ROOT_START_RE.test(after)) {
          for (const name of pending.names) {
            setCallableAlias(state, name, pending.added, pending.depth);
          }
          state.pendingDestructure = null;
        } else if (/^\s*\(*\s*$/.test(after)) {
          pending.phase = 'root';
          pending.tail = '';
        } else {
          state.pendingDestructure = null;
        }
      } else if (/[;{}]/.test(pending.tail)) {
        state.pendingDestructure = null;
      }
      return false;
    }
  }
  if (state.pendingAlias) {
    const pending = state.pendingAlias;
    if (/^\s*$/.test(sanitized)) return false;
    if (DIRECT_ALIAS_RHS_RE.test(sanitized)) {
      setCallableAlias(state, pending.name, pending.added, pending.depth);
    }
    state.pendingAlias = null;
    return false;
  }
  const openAlias =
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*$/.exec(
      sanitized,
    );
  if (openAlias) {
    hideCallableAlias(state, openAlias[1]!, lineStartDepth);
    state.pendingAlias = {
      name: openAlias[1]!,
      depth: lineStartDepth,
      added: isAdded,
    };
    return false;
  }
  const destructureOpen = /\b(?:const|let|var)\s*\{/.exec(sanitized);
  if (
    destructureOpen &&
    !sanitized.slice(destructureOpen.index).includes('}')
  ) {
    const names: string[] = [];
    addDestructureAliasNames(
      names,
      sanitized.slice(destructureOpen.index + destructureOpen[0].length),
    );
    state.pendingDestructure = {
      names,
      depth: lineStartDepth,
      added: isAdded,
      phase: 'pattern',
      tail: '',
    };
    return false;
  }
  for (const name of extractLineParamNames(sanitized)) {
    if (state.aliases.has(name) && braceDepth > lineStartDepth) {
      hideCallableAlias(state, name, braceDepth);
    }
  }
  for (const match of sanitized.matchAll(
    /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    hideCallableAlias(state, match[1]!, lineStartDepth);
  }
  for (const match of sanitized.matchAll(
    /\b(?:const|let|var)\s*\{([^{}]*)\}\s*(?::[^=]+)?=/g,
  )) {
    for (const name of match[1]!.match(/[A-Za-z_$][\w$]*/g) ?? []) {
      hideCallableAlias(state, name, lineStartDepth);
    }
  }
  for (const match of sanitized.matchAll(DESTRUCTURE_ALIAS_RE)) {
    const names: string[] = [];
    addDestructureAliasNames(names, match[1]!);
    for (const name of names) {
      setCallableAlias(state, name, isAdded, lineStartDepth);
    }
  }
  for (const match of sanitized.matchAll(DIRECT_ALIAS_RE)) {
    setCallableAlias(state, match[1]!, isAdded, lineStartDepth);
  }
  if (!isAdded || state.aliases.size === 0) return false;
  for (const name of state.aliases.keys()) {
    const re = new RegExp(
      `(?:^|[;\\s{(=!:,&?>)\\[\\]}])\\s*${escapeAliasName(name)}\\s*(?:\\?\\.)?\\s*\\(`,
      'g',
    );
    for (const match of sanitized.matchAll(re)) {
      const index = match.index + match[0].lastIndexOf(name);
      if (!isAliasNameShadowedAt(sanitized, name, index)) return true;
    }
  }
  return false;
}
