/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CI_META_READ_MARKDOWN,
  SATELLITE_ONLY_ROOTS,
  TEST_READ_MARKDOWN,
  isInertMarkdownFile,
} from './classify-profile.mjs';

export const ALLOWED_CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

export const JS_JSDOC_TYPE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

export const JSX_EXTENSIONS = new Set(['.jsx', '.tsx']);

export const DEFAULT_MAX_FILES = 20;
export const DEFAULT_MAX_BYTES = 512 * 1024;
export const MAX_COMPARE_FILES = 300;

const VALID_CHANGE_STATUSES = new Set([
  'added',
  'modified',
  'removed',
  'renamed',
]);

// Mirrored from `.github/scripts/ci/pr-test-scope.mjs` so this standalone
// module fails closed on any product path read directly by CI/workflow meta
// tests without editing `pr-test-scope.mjs`.
export const CI_META_READ_PREFIXES = [
  'packages/core/src/skills/bundled/autofix-pr/',
  'packages/core/src/skills/bundled/review/',
  'packages/serve/src/support/commands/autofix-pr/',
  'packages/browser-use/scripts/',
  'packages/chrome-extension/config/',
  'packages/chrome-extension/scripts/',
  'integrations/generated-ui/scripts/',
  'integrations/test-failure-explorer/scripts/',
  'packages/managed-agent-server/',
  'packages/sdk-java/',
  'integration-tests/',
  'packages/web-shell/client/e2e/visuals/',
  ...SATELLITE_ONLY_ROOTS,
];

export const CI_META_READ_EXACT = new Set([
  'packages/web-shell/client/styles/globals.css',
  'packages/web-shell/client/pwa-registration.ts',
  'packages/web-shell/client/sw.js',
  'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
  'packages/web-shell/playwright.config.ts',
  'packages/web-shell/playwright.visuals.config.ts',
  'packages/cli/src/commands/review/lib/prebuild.ts',
  'packages/cli/src/commands/review/lib/sandbox-trust.ts',
  'packages/cli/src/commands/review/lib/sandboxed-exec.ts',
  'packages/cli/src/commands/review/run.ts',
  'packages/cli/src/ui/utils/textUtils.ts',
  'packages/core/src/utils/errorParsing.ts',
  'packages/audio-capture/install.js',
  'packages/browser-use/build.mjs',
]);

const EXCLUDED_CODE_PATH_PATTERNS = [
  /(?:^|\/)(?:[^/]*\.)?config\.[cm]?[jt]sx?$/i,
  /(?:^|\/)(?:__fixtures__|fixtures|__snapshots__)\//i,
  /(?:^|\/)scripts\//i,
];

// Directive / semantic comments that MUST NEVER be stripped because compilers,
// linters, test runners, bundlers, formatters, or license scanners read them.
const UNIVERSAL_DIRECTIVE_PATTERNS = [
  /@ts-(?:expect-error|ignore|nocheck|check)\b/,
  /@internal\b/,
  /@(?:vitest|jest)-environment\b/,
  /@jsx(?:Frag|ImportSource|Runtime)?\b/,
  /\beslint\b/i,
  /^\s*\/\*\s*(?:globals?|exported)\b/,
  /\boxlint\b/i,
  /\bbiome-ignore\b/i,
  /\bprettier-ignore\b/i,
  /\bistanbul\b/i,
  /\b(?:c8|v8)\s+ignore\b/i,
  /^\s*(?:\/\/|\/\*+)\s*(?:c8|v8)\b/i,
  /\bnode:coverage\b/i,
  /\bwebpack/i,
  /@?vite-ignore\b/i,
  /[@#]__PURE__\b/,
  /[@#]__NO_SIDE_EFFECTS__\b/,
  /\bsourceMappingURL\b/,
  /\bsourceURL\b/,
  /@license\b/i,
  /@preserve\b/i,
  /\bSPDX-License-Identifier\b/i,
  /\bCopyright\s/i,
];

// JSDoc type annotations recognized by TypeScript `checkJs` / JS tooling.
// Preserved ONLY in plain `.js`/`.jsx`/`.mjs`/`.cjs` files.
const JS_JSDOC_TYPE_RE =
  /@(?:type|param|returns?|typedef|template|satisfies|import|augments|extends|implements|enum|callback|overload|this|readonly|override|public|private|protected|class|constructor)\b/;

// Keywords that unconditionally precede an expression or statement in all JS
// modes (never valid as bare variable names outside property access).
const REGEX_AFTER_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'default',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'else',
  'do',
  'break',
  'continue',
  'debugger',
]);

// Contextual keywords that can appear before either a regex or division
// depending on strict/async/generator/loop context — fail closed on `/`.
const AMBIGUOUS_SLASH_KEYWORDS = new Set(['yield', 'await', 'of']);

// Keywords whose parenthesized header `kw (...)` is followed by a statement
// (so a `/` immediately after `)` starts a regex literal, not division).
const STATEMENT_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const REGEX_AFTER_PUNCTUATORS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '<<=',
  '>>=',
  '>>>=',
  '&=',
  '^=',
  '|=',
  '&&=',
  '||=',
  '??=',
  '=>',
  '&&',
  '||',
  '??',
  '|',
  '^',
  '&',
  '==',
  '!=',
  '===',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '<<',
  '>>',
  '>>>',
  '+',
  '-',
  '*',
  '%',
  '**',
  '!',
  '~',
  '...',
]);

const MULTI_CHAR_PUNCTUATORS = [
  '>>>=',
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '...',
  '==',
  '!=',
  '<=',
  '>=',
  '=>',
  '++',
  '--',
  '<<',
  '>>',
  '&&',
  '||',
  '??',
  '**',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
];

const SINGLE_CHAR_PUNCTUATORS = new Set([
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '.',
  ',',
  ';',
  ':',
  '?',
  '+',
  '-',
  '*',
  '%',
  '&',
  '|',
  '^',
  '!',
  '~',
  '<',
  '>',
  '=',
  '@',
]);

const ID_START_RE = /^[$_\p{ID_Start}]/u;
const ID_CONTINUE_RE = /^[$_\u200C\u200D\p{ID_Continue}]/u;
const LINE_BREAK_GLOBAL_RE = /\r\n|[\n\r\u2028\u2029]/g;

function countLineBreaks(text) {
  const matches = text.match(LINE_BREAK_GLOBAL_RE);
  return matches ? matches.length : 0;
}

function isLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isHorizontalWhitespace(ch) {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\v' ||
    ch === '\f' ||
    ch === '\u00A0' ||
    ch === '\uFEFF' ||
    (!isLineTerminator(ch) && /\s/.test(ch))
  );
}

function isAsciiDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isHexDigit(ch) {
  return (
    (ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F')
  );
}

function isIdStartAt(source, index) {
  const ch = source[index];
  if (!ch) return false;
  if (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  ) {
    return true;
  }
  if (ch === '\\' && source[index + 1] === 'u') return true;
  if (ch.charCodeAt(0) < 128) return false;
  const cp = source.codePointAt(index);
  return ID_START_RE.test(String.fromCodePoint(cp));
}

function idCharLengthAt(source, index, isStart) {
  const ch = source[index];
  if (!ch) return 0;
  if (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$' ||
    (!isStart && ch >= '0' && ch <= '9')
  ) {
    return 1;
  }
  if (ch === '\\' && source[index + 1] === 'u') {
    if (source[index + 2] === '{') {
      const end = source.indexOf('}', index + 3);
      return end === -1 ? -1 : end - index + 1;
    }
    if (index + 6 <= source.length) return 6;
    return -1;
  }
  if (ch.charCodeAt(0) < 128) return 0;
  const cp = source.codePointAt(index);
  const str = String.fromCodePoint(cp);
  const matched = isStart ? ID_START_RE.test(str) : ID_CONTINUE_RE.test(str);
  return matched ? str.length : 0;
}

/**
 * Returns true if `rawComment` (including its `//` or `/* ... *\/` delimiters)
 * carries semantic meaning for TS, test runners, linters, formatters,
 * coverage, bundlers, source maps, or license headers, and therefore must NOT
 * be stripped.
 */
export function isDirectiveComment(rawComment, options = {}) {
  if (typeof rawComment !== 'string' || !rawComment) return true;
  if (rawComment.startsWith('///')) return true;
  if (rawComment.startsWith('/*!')) return true;
  if (UNIVERSAL_DIRECTIVE_PATTERNS.some((re) => re.test(rawComment))) {
    return true;
  }
  if (options.checkJsDocTypes && JS_JSDOC_TYPE_RE.test(rawComment)) {
    return true;
  }
  return false;
}

/**
 * Classifies what a `/` token means given the previous significant (non-comment)
 * token and paren-header tracking. Returns `'regex'`, `'division'`, or
 * `'ambiguous'` (caller must fail closed on `'ambiguous'`).
 */
function classifySlash(prevToken, prevWasMemberName, lastClosedParenKind) {
  if (!prevToken) return 'regex';

  if (prevToken.type === 'punct') {
    const v = prevToken.value;
    if (v === ')') {
      return lastClosedParenKind === 'statement-header' ? 'regex' : 'division';
    }
    if (v === ']') return 'division';
    if (v === '}' || v === '++' || v === '--') return 'ambiguous';
    if (REGEX_AFTER_PUNCTUATORS.has(v)) return 'regex';
    return 'ambiguous';
  }

  if (prevToken.type === 'id') {
    if (prevWasMemberName) return 'division';
    if (REGEX_AFTER_KEYWORDS.has(prevToken.value)) return 'regex';
    if (AMBIGUOUS_SLASH_KEYWORDS.has(prevToken.value)) return 'ambiguous';
    return 'division';
  }

  if (
    prevToken.type === 'number' ||
    prevToken.type === 'string' ||
    prevToken.type === 'template' ||
    prevToken.type === 'template_tail' ||
    prevToken.type === 'regex' ||
    prevToken.type === 'private_id' ||
    prevToken.type === 'postfix_bang' ||
    prevToken.type === 'jsx_close'
  ) {
    return 'division';
  }

  if (prevToken.type === 'hashbang') return 'regex';
  return 'ambiguous';
}

/**
 * Lexes a full JS/TS/JSX/TSX source file into a canonical sequence of
 * non-comment tokens (plus preserved directive comments and hashbangs),
 * preserving `hasLineBreakBefore` on every token for ASI soundness.
 *
 * Returns `{ ok: true, tokens }` or `{ ok: false, reason }` (strictly
 * fail-closed on malformed literals, unclosed structures, or ambiguous `/` /
 * JSX syntax).
 */
export function stripNonDirectiveComments(source, options = {}) {
  if (typeof source !== 'string') {
    return { ok: false, reason: 'invalid-source' };
  }
  if (source.includes('\0')) {
    return { ok: false, reason: 'binary-content' };
  }

  const ext = options.filename ? extname(options.filename).toLowerCase() : '';
  const checkJsDocTypes =
    options.checkJsDocTypes ?? JS_JSDOC_TYPE_EXTENSIONS.has(ext);
  const jsxEnabled = options.jsx ?? JSX_EXTENSIONS.has(ext);

  const tokens = [];
  const len = source.length;
  let i = 0;
  let sawLineBreak = false;
  let lineBreakCount = 0;
  let hadStrippedComment = false;

  // Grammar state for regex-vs-division and JSX opening-tag disambiguation.
  // Comments (both stripped and preserved directives) never mutate these.
  let prevToken = null;
  let prevWasMemberName = false;
  let prevWasFor = false;
  let lastClosedParenKind = 'expr';

  // Context stack frames:
  // - { kind: 'paren', headerKind: 'statement-header' | 'expr' }
  // - { kind: 'brace' }
  // - { kind: 'template-expr' }
  // - { kind: 'jsx-tag', tagName: string }
  // - { kind: 'jsx-tag-expr' }
  // - { kind: 'jsx-children', tagName: string }
  // - { kind: 'jsx-child-expr' }
  const stack = [];

  function topKind() {
    return stack.length ? stack[stack.length - 1].kind : 'js';
  }

  function markJsxExprContent(isComment) {
    const top = stack[stack.length - 1];
    if (!top) return;
    if (top.kind === 'jsx-child-expr') {
      top.hasContent = true;
    } else if (top.kind === 'jsx-tag-expr' && !isComment) {
      top.hasContent = true;
    }
  }

  function emit(type, value, affectsGrammar = true) {
    const afterDirective =
      tokens.length > 0 &&
      tokens[tokens.length - 1].type === 'directive_comment';
    const token = {
      type,
      value,
      hasLineBreakBefore: tokens.length > 0 && sawLineBreak,
      directiveGapLines: afterDirective ? lineBreakCount : 0,
      directiveGapHadComment: afterDirective ? hadStrippedComment : false,
    };
    markJsxExprContent(type === 'directive_comment');
    tokens.push(token);
    sawLineBreak = false;
    lineBreakCount = 0;
    hadStrippedComment = false;

    if (affectsGrammar) {
      const wasDot =
        prevToken?.type === 'punct' &&
        (prevToken.value === '.' || prevToken.value === '?.');
      prevWasFor =
        !prevWasMemberName &&
        prevToken?.type === 'id' &&
        prevToken.value === 'for';
      prevWasMemberName = type === 'id' && wasDot;
      prevToken = token;
      if (type !== 'punct' || value !== ')') {
        lastClosedParenKind = 'expr';
      }
    }
    return token;
  }

  function scanString(quote) {
    const start = i;
    i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 >= len) return null;
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          i += 3;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === quote) {
        i += 1;
        return source.slice(start, i);
      }
      if (ch === '\n' || ch === '\r') return null;
      i += 1;
    }
    return null;
  }

  function scanTemplateChunk(isStart) {
    const start = i;
    // Start is either `` ` `` (isStart) or `}` (continuation after `${...}`).
    i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 >= len) return null;
        if (source[i + 1] === '\r' && source[i + 2] === '\n') {
          i += 3;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === '`') {
        i += 1;
        return {
          type: isStart ? 'template' : 'template_tail',
          value: source.slice(start, i),
          continues: false,
        };
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        return {
          type: isStart ? 'template_head' : 'template_middle',
          value: source.slice(start, i),
          continues: true,
        };
      }
      i += 1;
    }
    return null;
  }

  function scanRegex() {
    const start = i;
    i += 1;
    let inCharClass = false;
    while (i < len) {
      const ch = source[i];
      if (isLineTerminator(ch)) return null;
      if (ch === '\\') {
        if (i + 1 >= len || isLineTerminator(source[i + 1])) return null;
        i += 2;
        continue;
      }
      if (inCharClass) {
        if (ch === ']') inCharClass = false;
        i += 1;
        continue;
      }
      if (ch === '[') {
        inCharClass = true;
        i += 1;
        continue;
      }
      if (ch === '/') {
        i += 1;
        while (i < len && /[A-Za-z]/.test(source[i])) {
          i += 1;
        }
        return source.slice(start, i);
      }
      i += 1;
    }
    return null;
  }

  function scanNumber() {
    const start = i;
    if (source[i] === '0' && i + 1 < len) {
      const next = source[i + 1];
      if (next === 'x' || next === 'X') {
        i += 2;
        while (i < len && (isHexDigit(source[i]) || source[i] === '_')) i += 1;
        if (source[i] === 'n') i += 1;
        return source.slice(start, i);
      }
      if (next === 'b' || next === 'B') {
        i += 2;
        while (
          i < len &&
          (source[i] === '0' || source[i] === '1' || source[i] === '_')
        ) {
          i += 1;
        }
        if (source[i] === 'n') i += 1;
        return source.slice(start, i);
      }
      if (next === 'o' || next === 'O') {
        i += 2;
        while (
          i < len &&
          ((source[i] >= '0' && source[i] <= '7') || source[i] === '_')
        ) {
          i += 1;
        }
        if (source[i] === 'n') i += 1;
        return source.slice(start, i);
      }
    }

    let sawDot = false;
    if (source[i] === '.') {
      sawDot = true;
      i += 1;
    }
    while (i < len && (isAsciiDigit(source[i]) || source[i] === '_')) i += 1;
    if (!sawDot && source[i] === '.') {
      sawDot = true;
      i += 1;
      while (i < len && (isAsciiDigit(source[i]) || source[i] === '_')) i += 1;
    }
    if (source[i] === 'e' || source[i] === 'E') {
      i += 1;
      if (source[i] === '+' || source[i] === '-') i += 1;
      while (i < len && (isAsciiDigit(source[i]) || source[i] === '_')) i += 1;
    } else if (!sawDot && source[i] === 'n') {
      i += 1;
    }
    return source.slice(start, i);
  }

  function scanIdentifier() {
    const start = i;
    const firstLen = idCharLengthAt(source, i, true);
    if (firstLen <= 0) return null;
    i += firstLen;
    while (i < len) {
      const charLen = idCharLengthAt(source, i, false);
      if (charLen < 0) return null;
      if (charLen === 0) break;
      i += charLen;
    }
    return source.slice(start, i);
  }

  function scanJsxTagName() {
    const start = i;
    if (!isIdStartAt(source, i)) return null;
    if (!scanIdentifier()) return null;
    while (
      i < len &&
      (source[i] === '.' || source[i] === ':' || source[i] === '-')
    ) {
      const sep = source[i];
      i += 1;
      if (sep === '-' && isAsciiDigit(source[i])) {
        while (
          i < len &&
          (isAsciiDigit(source[i]) || idCharLengthAt(source, i, false) > 0)
        ) {
          const step = idCharLengthAt(source, i, false);
          i += step > 0 ? step : 1;
        }
        continue;
      }
      if (!isIdStartAt(source, i)) return null;
      if (!scanIdentifier()) return null;
    }
    return source.slice(start, i);
  }

  function scanJsxAttrString(quote) {
    const start = i;
    i += 1;
    const end = source.indexOf(quote, i);
    if (end === -1) return null;
    i = end + 1;
    return source.slice(start, i);
  }

  function scanComment() {
    const start = i;
    if (source[i + 1] === '/') {
      i += 2;
      while (i < len && !isLineTerminator(source[i])) i += 1;
      const raw = source.slice(start, i);
      if (isDirectiveComment(raw, { checkJsDocTypes })) {
        emit('directive_comment', raw, false);
      } else {
        hadStrippedComment = true;
        markJsxExprContent(true);
      }
      return { ok: true };
    }
    if (source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) {
        return { ok: false, reason: 'unterminated-block-comment' };
      }
      const raw = source.slice(start, end + 2);
      i = end + 2;
      const breaks = countLineBreaks(raw);
      if (isDirectiveComment(raw, { checkJsDocTypes })) {
        emit('directive_comment', raw, false);
        // Preserve ASI LineTerminator effect of a multi-line directive block
        // comment without inflating post-directive gap line counts.
        if (breaks > 0) sawLineBreak = true;
      } else {
        hadStrippedComment = true;
        markJsxExprContent(true);
        if (breaks > 0) {
          sawLineBreak = true;
          lineBreakCount += breaks;
        }
      }
      return { ok: true };
    }
    return null;
  }

  function enterJsxOpenTag() {
    // `source[i]` is `<`.
    if (source[i + 1] === '>') {
      emit('jsx_open', '<>', false);
      i += 2;
      stack.push({ kind: 'jsx-children', tagName: '' });
      return { ok: true };
    }
    const start = i;
    i += 1;
    const tagName = scanJsxTagName();
    if (!tagName) {
      i = start;
      return { ok: false, reason: 'ambiguous-jsx' };
    }
    emit('jsx_open', `<${tagName}`, false);
    stack.push({ kind: 'jsx-tag', tagName });
    return { ok: true };
  }

  // Preserve hashbang at byte 0.
  if (source.startsWith('#!')) {
    let end = 2;
    while (end < len && !isLineTerminator(source[end])) end += 1;
    emit('hashbang', source.slice(0, end), true);
    i = end;
  }

  while (i < len) {
    const mode = topKind();

    // --- JSX children text mode ---
    if (mode === 'jsx-children') {
      const ch = source[i];
      if (ch === '{') {
        emit('punct', '{', true);
        i += 1;
        stack.push({ kind: 'jsx-child-expr', hasContent: false });
        continue;
      }
      if (ch === '}') {
        return { ok: false, reason: 'invalid-jsx' };
      }
      if (ch === '<') {
        if (source[i + 1] === '/') {
          i += 2;
          while (
            i < len &&
            (isHorizontalWhitespace(source[i]) || isLineTerminator(source[i]))
          ) {
            i += 1;
          }
          let closeName = '';
          if (source[i] !== '>') {
            const parsed = scanJsxTagName();
            if (!parsed) return { ok: false, reason: 'invalid-jsx' };
            closeName = parsed;
            while (
              i < len &&
              (isHorizontalWhitespace(source[i]) || isLineTerminator(source[i]))
            ) {
              i += 1;
            }
          }
          if (source[i] !== '>') return { ok: false, reason: 'invalid-jsx' };
          i += 1;
          const frame = stack.pop();
          if (frame.tagName !== closeName) {
            return { ok: false, reason: 'mismatched-jsx-tag' };
          }
          emit('jsx_close', `</${closeName}>`, true);
          continue;
        }
        const entered = enterJsxOpenTag();
        if (!entered.ok) return entered;
        continue;
      }

      // Verbatim JSX text up to next `<`, `{`, or `}` — NEVER strip comments!
      const textStart = i;
      while (
        i < len &&
        source[i] !== '<' &&
        source[i] !== '{' &&
        source[i] !== '}'
      ) {
        i += 1;
      }
      emit('jsx_text', source.slice(textStart, i), false);
      continue;
    }

    // --- JSX opening tag attributes mode ---
    if (mode === 'jsx-tag') {
      const ch = source[i];
      if (isLineTerminator(ch)) {
        sawLineBreak = true;
        lineBreakCount += 1;
        i += ch === '\r' && source[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (isHorizontalWhitespace(ch)) {
        i += 1;
        continue;
      }
      if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
        const res = scanComment();
        if (!res.ok) return res;
        continue;
      }
      if (ch === '/' && source[i + 1] === '>') {
        i += 2;
        stack.pop();
        emit('jsx_close', '/>', true);
        continue;
      }
      if (ch === '>') {
        i += 1;
        const frame = stack.pop();
        emit('jsx_tag_end', '>', false);
        stack.push({ kind: 'jsx-children', tagName: frame.tagName });
        continue;
      }
      if (ch === '{') {
        emit('punct', '{', true);
        i += 1;
        stack.push({ kind: 'jsx-tag-expr', hasContent: false });
        continue;
      }
      if (ch === '"' || ch === "'") {
        const str = scanJsxAttrString(ch);
        if (str === null) return { ok: false, reason: 'unterminated-string' };
        emit('jsx_attr_string', str, false);
        continue;
      }
      if (ch === '=') {
        emit('punct', '=', false);
        i += 1;
        continue;
      }
      if (isIdStartAt(source, i)) {
        const name = scanJsxTagName();
        if (!name) return { ok: false, reason: 'ambiguous-jsx' };
        emit('jsx_attr_name', name, false);
        continue;
      }
      // Generic JSX tags (`<Foo<T> />`) or TS generic arrow `<T,>(...)` fail
      // closed safely.
      return { ok: false, reason: 'ambiguous-jsx' };
    }

    // --- Standard JS / TS code mode ---
    const ch = source[i];

    if (isLineTerminator(ch)) {
      sawLineBreak = true;
      lineBreakCount += 1;
      i += ch === '\r' && source[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (isHorizontalWhitespace(ch)) {
      i += 1;
      continue;
    }

    // Comments vs regex vs division
    if (ch === '/') {
      if (source[i + 1] === '/' || source[i + 1] === '*') {
        const res = scanComment();
        if (!res.ok) return res;
        continue;
      }
      const slashKind = classifySlash(
        prevToken,
        prevWasMemberName,
        lastClosedParenKind,
      );
      if (slashKind === 'ambiguous') {
        return { ok: false, reason: 'ambiguous-slash' };
      }
      if (slashKind === 'regex') {
        const regex = scanRegex();
        if (regex === null) return { ok: false, reason: 'unterminated-regex' };
        emit('regex', regex, true);
        continue;
      }
      if (source[i + 1] === '=') {
        emit('punct', '/=', true);
        i += 2;
      } else {
        emit('punct', '/', true);
        i += 1;
      }
      continue;
    }

    // JSX opening tag / fragment in `.jsx`/`.tsx` expression or ambiguous
    // statement-boundary position (fail closed on ambiguous boundaries such as
    // `if (a) { b(); } <div>// text</div>` or `yield <div>...</div>`).
    if (jsxEnabled && ch === '<') {
      const slashKind = classifySlash(
        prevToken,
        prevWasMemberName,
        lastClosedParenKind,
      );
      if (slashKind === 'regex') {
        if (source[i + 1] === '/') {
          return { ok: false, reason: 'ambiguous-jsx' };
        }
        if (source[i + 1] === '>' || isIdStartAt(source, i + 1)) {
          const entered = enterJsxOpenTag();
          if (!entered.ok) return entered;
          continue;
        }
      } else if (
        slashKind === 'ambiguous' &&
        (source[i + 1] === '>' ||
          source[i + 1] === '/' ||
          isIdStartAt(source, i + 1))
      ) {
        return { ok: false, reason: 'ambiguous-jsx' };
      }
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const str = scanString(ch);
      if (str === null) return { ok: false, reason: 'unterminated-string' };
      emit('string', str, true);
      continue;
    }

    // Template literals
    if (ch === '`') {
      const chunk = scanTemplateChunk(true);
      if (!chunk) return { ok: false, reason: 'unterminated-template' };
      emit(chunk.type, chunk.value, true);
      if (chunk.continues) {
        stack.push({ kind: 'template-expr' });
      }
      continue;
    }

    // Braces & template / JSX expression boundaries
    if (ch === '{') {
      emit('punct', '{', true);
      stack.push({ kind: 'brace' });
      i += 1;
      continue;
    }
    if (ch === '}') {
      const top = stack[stack.length - 1];
      if (top?.kind === 'template-expr') {
        stack.pop();
        const chunk = scanTemplateChunk(false);
        if (!chunk) return { ok: false, reason: 'unterminated-template' };
        emit(chunk.type, chunk.value, true);
        if (chunk.continues) {
          stack.push({ kind: 'template-expr' });
        }
        continue;
      }
      if (top?.kind === 'jsx-tag-expr' || top?.kind === 'jsx-child-expr') {
        if (!top.hasContent) {
          return { ok: false, reason: 'invalid-jsx' };
        }
        stack.pop();
        emit('punct', '}', true);
        i += 1;
        continue;
      }
      if (top?.kind === 'brace') {
        stack.pop();
      }
      emit('punct', '}', true);
      i += 1;
      continue;
    }

    // Parentheses (track `if/while/for/with (...)` for `/` after `)`)
    if (ch === '(') {
      const isStmtHeader =
        prevToken?.type === 'id' &&
        !prevWasMemberName &&
        (STATEMENT_HEADER_KEYWORDS.has(prevToken.value) ||
          (prevToken.value === 'await' && prevWasFor));
      stack.push({
        kind: 'paren',
        headerKind: isStmtHeader ? 'statement-header' : 'expr',
      });
      emit('punct', '(', true);
      i += 1;
      continue;
    }
    if (ch === ')') {
      let closedKind = 'expr';
      if (stack[stack.length - 1]?.kind === 'paren') {
        closedKind = stack.pop().headerKind;
      }
      emit('punct', ')', true);
      lastClosedParenKind = closedKind;
      i += 1;
      continue;
    }

    // Numeric literals (including leading-dot decimals like `.5`)
    if (isAsciiDigit(ch) || (ch === '.' && isAsciiDigit(source[i + 1]))) {
      const num = scanNumber();
      emit('number', num, true);
      continue;
    }

    // Private identifiers (`#field`)
    if (ch === '#' && isIdStartAt(source, i + 1)) {
      i += 1;
      const id = scanIdentifier();
      if (!id) return { ok: false, reason: 'invalid-identifier' };
      emit('private_id', `#${id}`, true);
      continue;
    }

    // Identifiers and keywords
    if (isIdStartAt(source, i)) {
      const id = scanIdentifier();
      if (!id) return { ok: false, reason: 'invalid-identifier' };
      emit('id', id, true);
      continue;
    }

    // Optional chaining `?.` (only when NOT followed by a decimal digit)
    if (ch === '?' && source[i + 1] === '.' && !isAsciiDigit(source[i + 2])) {
      emit('punct', '?.', true);
      i += 2;
      continue;
    }

    // Multi-char punctuators
    let matchedPunct = '';
    for (const op of MULTI_CHAR_PUNCTUATORS) {
      if (source.startsWith(op, i)) {
        matchedPunct = op;
        break;
      }
    }
    if (matchedPunct) {
      emit('punct', matchedPunct, true);
      i += matchedPunct.length;
      continue;
    }

    // Single-char punctuators (distinguish TS postfix non-null `!` from prefix
    // logical NOT `!` so `a! / 2` lexes as division while `!/re/` lexes as regex)
    if (SINGLE_CHAR_PUNCTUATORS.has(ch)) {
      if (ch === '!') {
        const slashKind = classifySlash(
          prevToken,
          prevWasMemberName,
          lastClosedParenKind,
        );
        emit(slashKind === 'division' ? 'postfix_bang' : 'punct', '!', true);
      } else {
        emit('punct', ch, true);
      }
      i += 1;
      continue;
    }

    // Any unexpected character fails closed rather than silently skipping.
    return { ok: false, reason: 'unexpected-character' };
  }

  for (const frame of stack) {
    if (frame.kind === 'template-expr') {
      return { ok: false, reason: 'unterminated-template' };
    }
    if (
      frame.kind === 'jsx-tag' ||
      frame.kind === 'jsx-tag-expr' ||
      frame.kind === 'jsx-children' ||
      frame.kind === 'jsx-child-expr'
    ) {
      return { ok: false, reason: 'unterminated-jsx' };
    }
  }

  return { ok: true, tokens };
}

function normalizePath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return '';
  return filePath.replace(/\\/g, '/');
}

function isValidEntry(entry) {
  const { status, filename, previous_filename: previous } = entry ?? {};
  if (
    !VALID_CHANGE_STATUSES.has(status) ||
    typeof filename !== 'string' ||
    !filename
  ) {
    return false;
  }
  if (status === 'renamed' && (typeof previous !== 'string' || !previous)) {
    return false;
  }
  return true;
}

function entryPaths(entry) {
  return entry.status === 'renamed'
    ? [normalizePath(entry.filename), normalizePath(entry.previous_filename)]
    : [normalizePath(entry.filename)];
}

/**
 * Checks whether a single file path is eligible for comment-only analysis.
 * Strictly fails closed for non-JS/TS files, non-product paths (`.github/`,
 * `scripts/`, root configs, `integration-tests/`), config/fixture/snapshot
 * files, and any file read directly by CI/product meta-tests.
 */
export function isEligibleCodePath(filePath) {
  const normalized = normalizePath(filePath);
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.split('/').includes('..')
  ) {
    return { eligible: false, reason: 'invalid-path' };
  }

  if (
    TEST_READ_MARKDOWN.has(normalized) ||
    CI_META_READ_MARKDOWN.has(normalized)
  ) {
    return { eligible: false, reason: 'excluded-test-read-file' };
  }

  if (
    !normalized.startsWith('packages/') &&
    !normalized.startsWith('integrations/')
  ) {
    return { eligible: false, reason: 'outside-product-trees' };
  }

  if (
    CI_META_READ_EXACT.has(normalized) ||
    CI_META_READ_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return { eligible: false, reason: 'excluded-ci-meta-read-path' };
  }

  if (EXCLUDED_CODE_PATH_PATTERNS.some((re) => re.test(normalized))) {
    return { eligible: false, reason: 'excluded-config-or-fixture-path' };
  }

  const ext = extname(normalized).toLowerCase();
  if (!ALLOWED_CODE_EXTENSIONS.has(ext)) {
    return { eligible: false, reason: 'unsupported-extension' };
  }

  return { eligible: true, reason: 'eligible' };
}

/**
 * Compares full `before` and `after` source text of a single JS/TS file and
 * returns `{ commentOnly: true, reason: 'comment-only' }` ONLY when both files
 * lex cleanly and produce identical token sequences (including line-break
 * boundaries and preserved directive comments).
 */
export function isCommentOnlySourceDiff(before, after, options = {}) {
  if (typeof before !== 'string' || typeof after !== 'string') {
    return { commentOnly: false, reason: 'missing-blob' };
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (
    Buffer.byteLength(before, 'utf8') > maxBytes ||
    Buffer.byteLength(after, 'utf8') > maxBytes
  ) {
    return { commentOnly: false, reason: 'file-too-large' };
  }

  const beforeLex = stripNonDirectiveComments(before, options);
  if (!beforeLex.ok) {
    return { commentOnly: false, reason: `before:${beforeLex.reason}` };
  }

  const afterLex = stripNonDirectiveComments(after, options);
  if (!afterLex.ok) {
    return { commentOnly: false, reason: `after:${afterLex.reason}` };
  }

  const a = beforeLex.tokens;
  const b = afterLex.tokens;
  if (a.length !== b.length) {
    return { commentOnly: false, reason: 'non-comment-diff' };
  }

  for (let idx = 0; idx < a.length; idx += 1) {
    if (
      a[idx].type !== b[idx].type ||
      a[idx].value !== b[idx].value ||
      a[idx].hasLineBreakBefore !== b[idx].hasLineBreakBefore ||
      a[idx].directiveGapLines !== b[idx].directiveGapLines ||
      a[idx].directiveGapHadComment !== b[idx].directiveGapHadComment
    ) {
      return { commentOnly: false, reason: 'non-comment-diff' };
    }
  }

  return { commentOnly: true, reason: 'comment-only' };
}

/**
 * Evaluates a PR's changed-file entries (`{ status, filename, previous_filename? }`)
 * together with a `readPair(entry) => { before, after }` loader.
 *
 * Strictly fail-closed: returns `{ commentOnly: true, ... }` ONLY when there
 * is at least one modified eligible JS/TS file, every non-code file is an
 * inert Markdown doc, and every modified JS/TS file's full `before` and `after`
 * sources have identical non-directive-comment token streams.
 */
export async function isCommentOnlyChange(entries, readPair, options = {}) {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  if (!Array.isArray(entries) || entries.length === 0) {
    return { commentOnly: false, reason: 'empty-file-list' };
  }
  if (entries.length >= MAX_COMPARE_FILES) {
    return { commentOnly: false, reason: 'file-list-truncated' };
  }
  if (entries.length > maxFiles) {
    return { commentOnly: false, reason: 'too-many-files' };
  }
  if (typeof readPair !== 'function') {
    return { commentOnly: false, reason: 'missing-reader' };
  }

  const codeEntries = [];
  const inertDocFiles = [];

  for (const entry of entries) {
    if (!isValidEntry(entry)) {
      return { commentOnly: false, reason: 'invalid-entry' };
    }
    const paths = entryPaths(entry);
    if (paths.every(isInertMarkdownFile)) {
      inertDocFiles.push(normalizePath(entry.filename));
      continue;
    }

    const normalizedFilename = normalizePath(entry.filename);
    if (entry.status !== 'modified') {
      return {
        commentOnly: false,
        reason: 'non-modified-code-file',
        file: normalizedFilename,
      };
    }

    const eligibility = isEligibleCodePath(normalizedFilename);
    if (!eligibility.eligible) {
      return {
        commentOnly: false,
        reason: eligibility.reason,
        file: normalizedFilename,
      };
    }

    codeEntries.push({ ...entry, filename: normalizedFilename });
  }

  if (codeEntries.length === 0) {
    return { commentOnly: false, reason: 'no-code-files' };
  }

  const checkedFiles = [];
  for (const entry of codeEntries) {
    let pair;
    try {
      pair = await readPair(entry);
    } catch (err) {
      return {
        commentOnly: false,
        reason: 'read-error',
        file: entry.filename,
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    if (
      !pair ||
      typeof pair.before !== 'string' ||
      typeof pair.after !== 'string'
    ) {
      return {
        commentOnly: false,
        reason: 'missing-blob',
        file: entry.filename,
      };
    }

    const diffResult = isCommentOnlySourceDiff(pair.before, pair.after, {
      filename: entry.filename,
      maxBytes,
    });
    if (!diffResult.commentOnly) {
      return {
        commentOnly: false,
        reason: diffResult.reason,
        file: entry.filename,
      };
    }

    checkedFiles.push(entry.filename);
  }

  return {
    commentOnly: true,
    reason: 'comment-only',
    checkedFiles,
    inertDocFiles,
  };
}

function parseGitNameStatusZ(raw) {
  const parts = raw.split('\0');
  const entries = [];
  let idx = 0;
  while (idx < parts.length) {
    const code = parts[idx];
    if (!code) {
      idx += 1;
      continue;
    }
    const kind = code[0];
    if (kind === 'R' || kind === 'C') {
      const previous = parts[idx + 1];
      const current = parts[idx + 2];
      if (!previous || !current) return null;
      entries.push({
        status: kind === 'R' ? 'renamed' : 'added',
        filename: current,
        previous_filename: previous,
      });
      idx += 3;
      continue;
    }
    const filename = parts[idx + 1];
    if (!filename) return null;
    const statusMap = {
      A: 'added',
      M: 'modified',
      D: 'removed',
    };
    entries.push({
      status: statusMap[kind] ?? 'unknown',
      filename,
    });
    idx += 2;
  }
  return entries;
}

async function runCli(argv) {
  let base = '';
  let head = '';
  let cwd = process.cwd();
  for (let idx = 0; idx < argv.length; idx += 1) {
    if (argv[idx] === '--base') {
      base = argv[idx + 1] ?? '';
      idx += 1;
    } else if (argv[idx] === '--head') {
      head = argv[idx + 1] ?? '';
      idx += 1;
    } else if (argv[idx] === '--cwd') {
      cwd = argv[idx + 1] ?? cwd;
      idx += 1;
    }
  }

  if (!base || !head || base.startsWith('-') || head.startsWith('-')) {
    process.stderr.write(
      'Usage: node comment-only-diff.mjs --base <ref> --head <ref> [--cwd <dir>]\n',
    );
    process.exitCode = 2;
    return;
  }

  const rawStatus = execFileSync(
    'git',
    ['diff', '--name-status', '-z', base, head, '--'],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const entries = parseGitNameStatusZ(rawStatus);
  if (!entries) {
    process.stdout.write(
      `${JSON.stringify({ commentOnly: false, reason: 'git-diff-parse-error' })}\n`,
    );
    return;
  }

  const readPair = (entry) => ({
    before: execFileSync('git', ['show', `${base}:${entry.filename}`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
    after: execFileSync('git', ['show', `${head}:${entry.filename}`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  });

  const result = await isCommentOnlyChange(entries, readPair);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
