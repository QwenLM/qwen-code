/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const JS_TEST_CALL_AT_POS_RE =
  /^(?:it|test|describe)\s*(?:\??\.\s*(?:concurrent|sequential))*\s*(?:(\??\.\s*(?:each|for)(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*(?:\(|`[^`]*`\s*(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*\(|`))|(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?\s*(?:\?\.)?\s*\()/;

export const JS_SKIP_OPTION_RE =
  /(?:^|[,\s{])(?:\[\s*['"`]|['"`]?)(?:(?:skip|todo)['"`]?\s*\]?\s*:\s*(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S|(?:skipIf|runIf)['"`]?\s*\]?\s*:\s*\S)/;

export const JS_SKIP_OPTION_SHORTHAND_RE =
  /(?:^|,)\s*(?:\[\s*)?['"`]?(?:skip|todo|skipIf|runIf)['"`]?\s*\]?\s*(?=\s*(?:[,}]|$))/;

export const JS_SKIP_COMPUTED_OPTION_RE =
  /(?:^|[,\s{])\[\s*[^\]]+\s*\]\s*:\s*(?!(?:(?:\(\s*)*(?:(?:false|null|undefined)\b|[+-]?(?:0(?:[xX]0[0_]*|[bB]0[0_]*|[oO]0[0_]*|[0_]*[0_])?(?:\.0[0_]*)?(?:[eE][+-]?0[0_]*)?n?(?![.\w]))))(?:\s*!|\s*\)+|\s+(?:as|satisfies)\s+(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?)(?:\s*[|&]\s*(?:(?:readonly|keyof|typeof)\s+)*(?:\([^()\n]*\)(?:\s*\[\])?|[A-Za-z_$][\w$]*(?:\s*\[\])?(?:\s*<[^<>\n]*(?:<[^<>\n]*>[^<>\n]*)*>)?))*|\s*&&\s*(?:[^|,;()}\]]+|\((?:[^;{}()]|\((?:[^;{}()]|\([^;{}()]*\))*\))*\))+)*\s*(?:[,;}\])]|$))\S/;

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
export function scanJsTestCallsOnLine(
  state: {
    callStack: TestCallOptionTracker[];
    awaitingEachCall: boolean;
    awaitingEachTemplateClose: boolean;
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
    const atBoundary = i === 0 || /[;\s{(=!:,]/.test(sanitized[i - 1]!);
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
        top.braceDepth = 1;
        top.inOptionsObject = top.atArgStart;
        if (!top.atArgStart) top.seenCallback = true;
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
        !top.argHasFunction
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
