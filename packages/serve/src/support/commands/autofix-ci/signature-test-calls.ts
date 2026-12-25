/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const JS_TEST_CALL_AT_POS_RE =
  /^(?:it|test|describe|suite)\s*(?:\??\.\s*(?:concurrent|sequential|describe))*\s*(?:(\??\.\s*(?:each|for)(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*(?:\(|`[^`]*`\s*(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*\(|`))|(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*\()/;

export const JS_SKIP_OPTION_RE =
  /(?:^|[,\s{])(?:\[\s*['"`]|['"`]?)(?:(?:skip|todo)['"`]?\s*\]?\s*:\s*(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|void\s+0\b|NaN\b|!\s*1|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S|(?:skipIf|runIf)['"`]?\s*\]?\s*:\s*\S)/;

export const JS_SKIP_OPTION_SHORTHAND_RE =
  /(?:^|,)\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf)['"`]?\s*\]?\s*(?=\s*(?:[,}]|$))/;

export const JS_SKIP_COMPUTED_OPTION_RE =
  /(?:^|[,\s{])\[\s*[^\]]+\s*\]\s*:\s*(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|void\s+0\b|NaN\b|!\s*1|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S/;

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

export function optionTextHasAddedSkip(
  text: string,
  addedByChar: readonly boolean[],
): boolean {
  for (const re of [
    JS_SKIP_OPTION_RE,
    JS_SKIP_OPTION_SHORTHAND_RE,
    JS_SKIP_COMPUTED_OPTION_RE,
  ]) {
    const match = re.exec(text);
    if (!match) continue;
    const end = match.index + match[0].length;
    let start = match.index;
    while (start < end && /[,\s]/.test(text[start]!)) {
      start++;
    }
    if (addedByChar.slice(start, end).some(Boolean)) {
      return true;
    }
  }
  return false;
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
): void {
  const match = /\bimport\s*\{([^}]*)\}\s*from\s*['"][^'"]*['"]/.exec(line);
  if (!match) return;
  for (const spec of match[1]!.split(',')) {
    const alias =
      /^\s*(?:it|test|describe|suite)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(spec);
    if (alias) aliases.add(alias[1]!);
  }
}

export function applyTestRootAliases(
  line: string,
  aliases: Set<string>,
): string {
  if (aliases.size === 0) return line;
  for (const name of extractLineParamNames(line)) aliases.delete(name);
  for (const match of line.matchAll(
    /\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    aliases.delete(match[1]!);
  }
  if (aliases.size === 0) return line;
  let out = line;
  for (const alias of aliases) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(
      new RegExp(
        `([=(])\\s*${escaped}\\b(?=\\s*(?:\\.|\\?\\.|;|,|\\)|$))`,
        'g',
      ),
      '$1 test',
    );
    out = out.replace(
      new RegExp(
        `(^|[;\\s{(=!:,&?>)[\\]}])\\s*${escaped}\\b(?=\\s*(?:\\?\\.|\\.|<|\\())`,
        'g',
      ),
      '$1 test',
    );
  }
  return out;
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

export function scanJsTestCallsOnLine(
  state: {
    callStack: TestCallOptionTracker[];
    awaitingEachCall: boolean;
    awaitingEachTemplateClose: boolean;
    optionRefs: Array<{ name: string; added: boolean; index: number }>;
  },
  sanitized: string,
  lineIsAdded: boolean,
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
          /^([A-Za-z_$][\w$]*)(?=\s*(?:[,)]|$|\b(?:as|satisfies)\b))/.exec(
            sanitized.slice(i),
          );
        if (ref) {
          state.optionRefs.push({
            name: ref[1]!,
            added: lineIsAdded,
            index: i,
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
        if (optionTextHasAddedSkip(top.optionText, top.optionAddedByChar)) {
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
  /(?:^|[{,\s])(?:\[\s*)?['"`]?(skip|todo|skipIf|runIf|fixme)['"`]?\s*\]?\s*(?::\s*([A-Za-z_$][\w$]*))?/g;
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
