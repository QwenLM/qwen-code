#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

export const DEFAULT_SCOPED_WORKSPACES = [
  'packages/core',
  'packages/cli',
  'packages/serve',
  'packages/web-shell',
  'packages/acp-bridge',
  'packages/acp-protocol',
  'packages/sdk-typescript',
  'packages/sdk-protocol',
  'packages/settings',
  'packages/qwen-live',
];

export const DEFAULT_MAX_RATIO = 0.65;
export const DEFAULT_MAX_CHANGED_FILES = 300;
export const DEFAULT_CORE_SCC_MIN_SIZE = 20;

// Contract tests that walk production sources through the filesystem instead of
// importing them, so no reverse edge in the import graph can ever select them.
// Each entry lists the workspaces whose production edits trigger it, or null
// when the scanner walks every workspace.
const SOURCE_SCAN_CONTRACT_TESTS = [
  {
    test: 'packages/core/src/managed-runtime/managed-event-envelope.test.ts',
    workspaces: null,
  },
  {
    test: 'packages/serve/src/daemon-housekeeping.degradation.test.ts',
    workspaces: [
      'packages/cli',
      'packages/core',
      'packages/serve',
      'packages/acp-bridge',
    ],
  },
  {
    test: 'packages/serve/src/process-env-guard.test.ts',
    workspaces: ['packages/serve', 'packages/acp-bridge'],
  },
];

const CODE_EXT_RE = /\.[cm]?[jt]sx?$/;
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-managed-host',
  'coverage',
  '.git',
  'cypress',
  '.next',
  '.turbo',
]);

const VALID_CHANGE_STATUSES = new Set([
  'added',
  'modified',
  'removed',
  'renamed',
  'copied',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do',
  'export',
  'default',
]);

const REGEX_PREV_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '!',
  '=',
  '=>',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '>',
]);

const MOCK_METHODS = new Set([
  'mock',
  'doMock',
  'unmock',
  'doUnmock',
  'importActual',
  'importMock',
  'requireActual',
  'requireMock',
]);

const GLOBAL_FAIL_CLOSED_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.npmrc',
  'scripts/ci/linux-unit-weights.json',
]);

const GLOBAL_FAIL_CLOSED_PATTERNS = [
  /^tsconfig(\.[^/]+)?\.json$/,
  /^vitest(\.[^/]+)?\.config\.[cm]?[jt]s$/,
  /^vite(\.[^/]+)?\.config\.[cm]?[jt]s$/,
  /^scripts\/vitest-/,
  /^scripts\/ci\/linux-unit-sequencer\.[cm]?[jt]s$/,
  /^__mocks__\//,
];

const KNOWN_NON_TS_UNIT_PREFIXES = [
  'docs/',
  'docs-site/',
  'deploy/',
  '.github/',
  'scripts/',
  'integration-tests/',
  'packages/sdk-java/',
  'packages/sdk-python/',
  'packages/desktop/',
  'packages/mobile-shell/',
  'packages/live-host/',
  'packages/cua-driver/python/',
];

const INERT_WORKSPACE_ROOT_DOCS = new Set([
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'LICENSE.md',
  'NOTICES.txt',
  'AGENTS.md',
]);

// Generic or directory-enumerated asset basenames where a substring match
// cannot reliably prove complete test coverage (e.g., readdirSync loaders).
const GENERIC_ASSET_BASENAMES = new Set([
  'skill.md',
  'qwen.md',
  'claude.md',
  'gemini.md',
  'index.json',
  'schema.json',
  'config.json',
  'settings.json',
  'manifest.json',
  'package.json',
  'tsconfig.json',
  'vitest.config.ts',
  'vitest.config.js',
  'vitest.config.mts',
  'vitest.config.mjs',
  'en.json',
  'zh.json',
  'zh-cn.json',
  'readme.md',
  'agents.md',
  'index.html',
  'styles.css',
  'globals.css',
]);

const DIR_ENUM_SKIP_PARENTS = new Set(['.', 'src', 'client', 'test', 'tests']);

const RUNTIME_ASSET_SCAN_CALL_RE =
  /\b(?:readFileSync|readFile|createReadStream|existsSync|statSync|accessSync|openSync|loadFile)\b|\bnew\s+URL\s*\(/;

const DIR_ENUM_CALL_RE = /\b(?:readdirSync|readdir|opendir|globSync|glob)\b/;

function toPosix(filePath) {
  return filePath.replaceAll('\\', '/');
}

function normalizeRelPath(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = toPosix(raw.trim());
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0')) {
    return null;
  }
  const normalized = posix.normalize(cleaned);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return null;
  }
  return normalized;
}

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * Lightweight JS/TS/JSX/TSX lexer that skips comments, handles template
 * literal `${...}` nesting, and guards against JSX prose apostrophes and
 * closing tags (`</div>`) so commented or stringified imports never pollute
 * the dependency graph.
 */
function tokenizeModule(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let braceDepth = 0;
  const templateBraceStack = [];

  const canStartRegex = () => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === 'PUNCT') {
      if (prev.value === '<') return false;
      return REGEX_PREV_PUNCT.has(prev.value);
    }
    if (prev.type === 'IDENT') return REGEX_PREV_KEYWORDS.has(prev.value);
    return false;
  };

  const scanTemplateChunk = (startIdx, isInitial) => {
    let j = startIdx;
    let raw = null;
    let chunkStart = startIdx;
    while (j < len) {
      const ch = source.charCodeAt(j);
      if (ch === 92 /* \ */) {
        if (isInitial) {
          if (raw === null) raw = source.slice(chunkStart, j);
          else raw += source.slice(chunkStart, j);
          if (j + 1 < len) {
            raw += source[j + 1];
            j += 2;
            chunkStart = j;
            continue;
          }
          j += 1;
          chunkStart = j;
          break;
        }
        j += j + 1 < len ? 2 : 1;
        continue;
      }
      if (ch === 96 /* ` */) {
        if (isInitial) {
          const val =
            raw === null
              ? source.slice(chunkStart, j)
              : raw + source.slice(chunkStart, j);
          tokens.push({ type: 'STRING', value: val });
        } else {
          tokens.push({ type: 'TEMPLATE_END', value: '' });
        }
        return j + 1;
      }
      if (
        ch === 36 /* $ */ &&
        j + 1 < len &&
        source.charCodeAt(j + 1) === 123
      ) {
        tokens.push({ type: 'TEMPLATE_EXPR', value: '' });
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        return j + 2;
      }
      j += 1;
    }
    return j;
  };

  while (i < len) {
    const ch = source.charCodeAt(i);

    // Whitespace
    if (
      ch === 32 ||
      ch === 9 ||
      ch === 10 ||
      ch === 13 ||
      ch === 12 ||
      ch === 11 ||
      ch === 0xfeff
    ) {
      i += 1;
      continue;
    }

    // Shebang at start of file
    if (i === 0 && ch === 35 /* # */ && source.charCodeAt(1) === 33 /* ! */) {
      i = source.indexOf('\n', 2);
      if (i === -1) break;
      continue;
    }

    // Comments or regex or `/`
    if (ch === 47 /* / */) {
      const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;
      if (next === 47 /* // */) {
        const nl = source.indexOf('\n', i + 2);
        i = nl === -1 ? len : nl + 1;
        continue;
      }
      if (next === 42 /* /* */) {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }
      if (canStartRegex()) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const rc = source.charCodeAt(j);
          if (rc === 10 || rc === 13) break;
          if (rc === 92 /* \ */) {
            j += 2;
            continue;
          }
          if (rc === 91 /* [ */) {
            inClass = true;
          } else if (rc === 93 /* ] */) {
            inClass = false;
          } else if (rc === 47 /* / */ && !inClass) {
            j += 1;
            while (j < len && isIdentStart(source.charCodeAt(j))) j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          tokens.push({ type: 'REGEX', value: '' });
          i = j;
          continue;
        }
      }
      tokens.push({ type: 'PUNCT', value: '/' });
      i += 1;
      continue;
    }

    // Single or double quoted string (cannot span unescaped newline; safe for JSX)
    if (ch === 39 /* ' */ || ch === 34 /* " */) {
      let j = i + 1;
      let val = null;
      let segStart = i + 1;
      let closed = false;
      while (j < len) {
        const sc = source.charCodeAt(j);
        if (sc === 10 || sc === 13) break;
        if (sc === 92 /* \ */) {
          if (j + 1 < len) {
            const esc = source.charCodeAt(j + 1);
            if (val === null) val = source.slice(segStart, j);
            else val += source.slice(segStart, j);
            if (esc === 13 && source.charCodeAt(j + 2) === 10) {
              j += 3;
              segStart = j;
              continue;
            }
            if (esc === 10 || esc === 13) {
              j += 2;
              segStart = j;
              continue;
            }
            val += source[j + 1];
            j += 2;
            segStart = j;
            continue;
          }
          break;
        }
        if (sc === ch) {
          closed = true;
          const finalVal =
            val === null
              ? source.slice(segStart, j)
              : val + source.slice(segStart, j);
          tokens.push({ type: 'STRING', value: finalVal });
          j += 1;
          break;
        }
        j += 1;
      }
      i = closed ? j : i + 1;
      continue;
    }

    // Template literal
    if (ch === 96 /* ` */) {
      i = scanTemplateChunk(i + 1, true);
      continue;
    }

    // Braces (with template `${...}` tracking)
    if (ch === 123 /* { */) {
      braceDepth += 1;
      tokens.push({ type: 'PUNCT', value: '{' });
      i += 1;
      continue;
    }
    if (ch === 125 /* } */) {
      if (
        templateBraceStack.length > 0 &&
        braceDepth - 1 === templateBraceStack[templateBraceStack.length - 1]
      ) {
        templateBraceStack.pop();
        braceDepth -= 1;
        i = scanTemplateChunk(i + 1, false);
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      tokens.push({ type: 'PUNCT', value: '}' });
      i += 1;
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentPart(source.charCodeAt(j))) j += 1;
      tokens.push({ type: 'IDENT', value: source.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers (consume so `.` in `1.5` isn't treated as member access)
    if (ch >= 48 && ch <= 57) {
      let j = i + 1;
      while (
        j < len &&
        (isIdentPart(source.charCodeAt(j)) || source.charCodeAt(j) === 46)
      ) {
        j += 1;
      }
      tokens.push({ type: 'NUM', value: '' });
      i = j;
      continue;
    }

    // Arrow `=>`
    if (ch === 61 /* = */ && source.charCodeAt(i + 1) === 62 /* > */) {
      tokens.push({ type: 'PUNCT', value: '=>' });
      i += 2;
      continue;
    }

    tokens.push({ type: 'PUNCT', value: source[i] });
    i += 1;
  }

  return tokens;
}

function isNamedBraceAllTypeOnly(tokens, openBraceIdx, closeBraceIdx) {
  let specifierCount = 0;
  let current = [];

  const isTypeOnlySpecifier = (parts) => {
    if (parts.length < 2 || parts[0] !== 'type') return false;
    // `type as alias` imports/exports a VALUE named `type` aliased as `alias`.
    if (parts.length === 3 && parts[1] === 'as') return false;
    return true;
  };

  for (let k = openBraceIdx + 1; k <= closeBraceIdx; k += 1) {
    const tok = tokens[k];
    const isEnd =
      k === closeBraceIdx || (tok.type === 'PUNCT' && tok.value === ',');
    if (isEnd) {
      if (current.length > 0) {
        specifierCount += 1;
        if (!isTypeOnlySpecifier(current)) return false;
        current = [];
      }
    } else if (tok.type === 'IDENT' || tok.type === 'STRING') {
      current.push(tok.value);
    }
  }

  // `import {} from './x'` and `export {} from './x'` still load `./x`.
  return specifierCount > 0;
}

function findMatchingToken(tokens, startIdx, openVal, closeVal) {
  let depth = 0;
  for (let k = startIdx; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.type === 'PUNCT' && tok.value === openVal) {
      depth += 1;
    } else if (tok.type === 'PUNCT' && tok.value === closeVal) {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function skipOptionalTypeArgs(tokens, idx) {
  if (idx >= tokens.length) return idx;
  if (tokens[idx].type !== 'PUNCT' || tokens[idx].value !== '<') return idx;
  let angleDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let k = idx; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.type !== 'PUNCT') continue;
    const v = tok.value;
    if (v === '{') {
      braceDepth += 1;
    } else if (v === '}') {
      if (braceDepth === 0) return idx;
      braceDepth -= 1;
    } else if (v === '(') {
      parenDepth += 1;
    } else if (v === ')') {
      if (parenDepth === 0) return idx;
      parenDepth -= 1;
    } else if (v === '[') {
      bracketDepth += 1;
    } else if (v === ']') {
      if (bracketDepth === 0) return idx;
      bracketDepth -= 1;
    } else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (v === '<') {
        angleDepth += 1;
      } else if (v === '>') {
        angleDepth -= 1;
        if (angleDepth === 0) return k + 1;
      } else if (v === ';') {
        return idx;
      }
    }
  }
  return idx;
}

/**
 * Parses a JS/TS/JSX/TSX module and returns value-only static/dynamic import,
 * re-export, Vitest mock, require, and `new URL(..., import.meta.url)` targets.
 * Pure type-only imports/exports are stripped because `tsc` validates types.
 */
export function parseValueImports(source) {
  const tokens = tokenizeModule(source);
  const specifiers = new Set();
  const mocks = new Set();
  const dynamicImports = new Set();
  const assetUrls = new Set();

  const len = tokens.length;
  for (let i = 0; i < len; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'IDENT') continue;

    const prev = i > 0 ? tokens[i - 1] : null;
    const isPropertyAccess = prev?.type === 'PUNCT' && prev.value === '.';

    // 1. `import` statements and dynamic `import('...')`
    if (tok.value === 'import' && !isPropertyAccess) {
      const t1 = tokens[i + 1];
      if (!t1) continue;

      // Dynamic `import('...')`
      if (t1.type === 'PUNCT' && t1.value === '(') {
        const arg = tokens[i + 2];
        if (arg?.type === 'STRING' && arg.value) {
          specifiers.add(arg.value);
          dynamicImports.add(arg.value);
        }
        continue;
      }

      // `import.meta`
      if (t1.type === 'PUNCT' && t1.value === '.') continue;

      // Side-effect `import './mod'`
      if (t1.type === 'STRING') {
        if (t1.value) specifiers.add(t1.value);
        i += 1;
        continue;
      }

      let cursor = i + 1;
      let isPureTypeImport = false;

      // Check `import type ...` (distinguish default identifier named `type`)
      if (t1.type === 'IDENT' && t1.value === 'type') {
        const t2 = tokens[cursor + 1];
        const isDefaultNamedType =
          (t2?.type === 'IDENT' && t2.value === 'from') ||
          (t2?.type === 'PUNCT' && (t2.value === ',' || t2.value === '='));
        if (!isDefaultNamedType) {
          isPureTypeImport = true;
          cursor += 1;
        }
      }

      // TypeScript `import x = require('./mod')`
      if (
        tokens[cursor]?.type === 'IDENT' &&
        tokens[cursor + 1]?.type === 'PUNCT' &&
        tokens[cursor + 1]?.value === '=' &&
        tokens[cursor + 2]?.type === 'IDENT' &&
        tokens[cursor + 2]?.value === 'require' &&
        tokens[cursor + 3]?.type === 'PUNCT' &&
        tokens[cursor + 3]?.value === '(' &&
        tokens[cursor + 4]?.type === 'STRING'
      ) {
        if (!isPureTypeImport && tokens[cursor + 4].value) {
          specifiers.add(tokens[cursor + 4].value);
        }
        i = cursor + 4;
        continue;
      }

      // Parse import clause: [default] [,] [* as ns | { ... }] from 'spec'
      let hasValueBinding = false;
      let validClause = false;

      if (tokens[cursor]?.type === 'IDENT') {
        hasValueBinding = true;
        cursor += 1;
        if (tokens[cursor]?.type === 'PUNCT' && tokens[cursor]?.value === ',') {
          cursor += 1;
        } else {
          validClause = true;
        }
      }

      if (!validClause && tokens[cursor]?.type === 'PUNCT') {
        if (tokens[cursor].value === '*') {
          if (
            tokens[cursor + 1]?.type === 'IDENT' &&
            tokens[cursor + 1]?.value === 'as' &&
            tokens[cursor + 2]?.type === 'IDENT'
          ) {
            hasValueBinding = true;
            cursor += 3;
            validClause = true;
          }
        } else if (tokens[cursor].value === '{') {
          const closeIdx = findMatchingToken(tokens, cursor, '{', '}');
          if (closeIdx !== -1) {
            if (!isNamedBraceAllTypeOnly(tokens, cursor, closeIdx)) {
              hasValueBinding = true;
            }
            cursor = closeIdx + 1;
            validClause = true;
          }
        }
      }

      if (
        validClause &&
        tokens[cursor]?.type === 'IDENT' &&
        tokens[cursor]?.value === 'from' &&
        tokens[cursor + 1]?.type === 'STRING'
      ) {
        if (!isPureTypeImport && hasValueBinding && tokens[cursor + 1].value) {
          specifiers.add(tokens[cursor + 1].value);
        }
        i = cursor + 1;
      }
      continue;
    }

    // 2. `export ... from '...'` value re-exports (strip pure type re-exports)
    if (tok.value === 'export' && !isPropertyAccess) {
      let cursor = i + 1;
      let isPureTypeExport = false;

      if (
        tokens[cursor]?.type === 'IDENT' &&
        tokens[cursor]?.value === 'type'
      ) {
        const afterType = tokens[cursor + 1];
        if (
          afterType?.type === 'PUNCT' &&
          (afterType.value === '*' || afterType.value === '{')
        ) {
          isPureTypeExport = true;
          cursor += 1;
        } else {
          continue;
        }
      }

      let hasValueReExport = false;
      let matchedClause = false;

      if (tokens[cursor]?.type === 'PUNCT' && tokens[cursor]?.value === '*') {
        hasValueReExport = true;
        cursor += 1;
        if (
          tokens[cursor]?.type === 'IDENT' &&
          tokens[cursor]?.value === 'as' &&
          (tokens[cursor + 1]?.type === 'IDENT' ||
            tokens[cursor + 1]?.type === 'STRING')
        ) {
          cursor += 2;
        }
        matchedClause = true;
      } else if (
        tokens[cursor]?.type === 'PUNCT' &&
        tokens[cursor]?.value === '{'
      ) {
        const closeIdx = findMatchingToken(tokens, cursor, '{', '}');
        if (closeIdx !== -1) {
          if (!isNamedBraceAllTypeOnly(tokens, cursor, closeIdx)) {
            hasValueReExport = true;
          }
          cursor = closeIdx + 1;
          matchedClause = true;
        }
      }

      if (
        matchedClause &&
        tokens[cursor]?.type === 'IDENT' &&
        tokens[cursor]?.value === 'from' &&
        tokens[cursor + 1]?.type === 'STRING'
      ) {
        if (!isPureTypeExport && hasValueReExport && tokens[cursor + 1].value) {
          specifiers.add(tokens[cursor + 1].value);
        }
        i = cursor + 1;
      }
      continue;
    }

    // 3. Vitest / Jest mock & runtime module helpers:
    //    vi.mock('...'), vi.doMock('...'), vi.importActual<T>('...'), etc.
    if (
      (tok.value === 'vi' || tok.value === 'jest') &&
      !isPropertyAccess &&
      tokens[i + 1]?.type === 'PUNCT' &&
      tokens[i + 1]?.value === '.' &&
      tokens[i + 2]?.type === 'IDENT' &&
      MOCK_METHODS.has(tokens[i + 2].value)
    ) {
      const parenIdx = skipOptionalTypeArgs(tokens, i + 3);
      if (
        tokens[parenIdx]?.type === 'PUNCT' &&
        tokens[parenIdx]?.value === '(' &&
        tokens[parenIdx + 1]?.type === 'STRING' &&
        tokens[parenIdx + 1]?.value
      ) {
        const target = tokens[parenIdx + 1].value;
        specifiers.add(target);
        mocks.add(target);
        i = parenIdx + 1;
      }
      continue;
    }

    // 4. CommonJS `require('...')` and `require.resolve('...')`
    if (tok.value === 'require' && !isPropertyAccess) {
      if (
        tokens[i + 1]?.type === 'PUNCT' &&
        tokens[i + 1]?.value === '(' &&
        tokens[i + 2]?.type === 'STRING' &&
        tokens[i + 2]?.value
      ) {
        specifiers.add(tokens[i + 2].value);
        i += 2;
        continue;
      }
      if (
        tokens[i + 1]?.type === 'PUNCT' &&
        tokens[i + 1]?.value === '.' &&
        tokens[i + 2]?.type === 'IDENT' &&
        tokens[i + 2]?.value === 'resolve' &&
        tokens[i + 3]?.type === 'PUNCT' &&
        tokens[i + 3]?.value === '(' &&
        tokens[i + 4]?.type === 'STRING' &&
        tokens[i + 4]?.value
      ) {
        specifiers.add(tokens[i + 4].value);
        i += 4;
        continue;
      }
    }

    // 5. ESM asset reads: `new URL('./asset.css', import.meta.url)`
    if (
      tok.value === 'new' &&
      !isPropertyAccess &&
      tokens[i + 1]?.type === 'IDENT' &&
      tokens[i + 1]?.value === 'URL' &&
      tokens[i + 2]?.type === 'PUNCT' &&
      tokens[i + 2]?.value === '(' &&
      tokens[i + 3]?.type === 'STRING' &&
      tokens[i + 4]?.type === 'PUNCT' &&
      tokens[i + 4]?.value === ',' &&
      tokens[i + 5]?.type === 'IDENT' &&
      tokens[i + 5]?.value === 'import' &&
      tokens[i + 6]?.type === 'PUNCT' &&
      tokens[i + 6]?.value === '.' &&
      tokens[i + 7]?.type === 'IDENT' &&
      tokens[i + 7]?.value === 'meta' &&
      tokens[i + 8]?.type === 'PUNCT' &&
      tokens[i + 8]?.value === '.' &&
      tokens[i + 9]?.type === 'IDENT' &&
      tokens[i + 9]?.value === 'url'
    ) {
      const target = tokens[i + 3].value;
      if (target) {
        specifiers.add(target);
        assetUrls.add(target);
      }
      i += 9;
    }
  }

  return {
    specifiers: [...specifiers],
    mocks: [...mocks],
    dynamicImports: [...dynamicImports],
    assetUrls: [...assetUrls],
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function stripJsonc(text) {
  let out = '';
  let inString = false;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readTsconfigPaths(wsAbsDir) {
  const tsconfigPath = join(wsAbsDir, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) return [];
  try {
    const parsed = JSON.parse(stripJsonc(readFileSync(tsconfigPath, 'utf8')));
    const paths = parsed?.compilerOptions?.paths;
    if (!paths || typeof paths !== 'object') return [];
    const baseUrl = parsed?.compilerOptions?.baseUrl || '.';
    const entries = [];
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      entries.push({ pattern, targets, baseUrl });
    }
    // Exact patterns first, then longest wildcard prefix.
    entries.sort((a, b) => {
      const aWild = a.pattern.includes('*');
      const bWild = b.pattern.includes('*');
      if (aWild !== bWild) return aWild ? 1 : -1;
      return b.pattern.length - a.pattern.length;
    });
    return entries;
  } catch {
    return [];
  }
}

function expandWorkspacePatterns(root, patterns) {
  const dirs = new Set();
  if (!Array.isArray(patterns)) return dirs;

  const expandOne = (pattern) => {
    const segments = toPosix(pattern).split('/').filter(Boolean);
    let current = [''];
    for (const seg of segments) {
      const next = [];
      for (const base of current) {
        const absBase = base ? join(root, base) : root;
        if (!existsSync(absBase)) continue;
        if (seg === '*') {
          let entries;
          try {
            entries = readdirSync(absBase, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const ent of entries) {
            if (!ent.isDirectory() || SKIP_DIRS.has(ent.name)) continue;
            next.push(base ? `${base}/${ent.name}` : ent.name);
          }
        } else {
          const candidate = base ? `${base}/${seg}` : seg;
          const absCand = join(root, candidate);
          try {
            if (existsSync(absCand) && statSync(absCand).isDirectory()) {
              next.push(candidate);
            }
          } catch {
            // ignore inaccessible dir
          }
        }
      }
      current = next;
    }
    return current;
  };

  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') continue;
    const isExcluded = rawPattern.startsWith('!');
    const pattern = isExcluded ? rawPattern.slice(1) : rawPattern;
    for (const dir of expandOne(pattern)) {
      if (!existsSync(join(root, dir, 'package.json'))) continue;
      if (isExcluded) dirs.delete(dir);
      else dirs.add(dir);
    }
  }
  return dirs;
}

function walkWorkspaceFiles(root, wsDir) {
  const absRoot = join(root, wsDir);
  if (!existsSync(absRoot)) return [];
  const files = [];
  const stack = [wsDir];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const entries = readdirSync(join(root, relDir), { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        stack.push(`${relDir}/${ent.name}`);
      } else if (ent.isFile()) {
        files.push(`${relDir}/${ent.name}`);
      }
    }
  }
  return files;
}

function isUnitTestFile(relPath, wsDir) {
  if (!TEST_FILE_RE.test(relPath)) return false;
  if (wsDir === 'packages/web-shell') {
    if (!relPath.startsWith('packages/web-shell/client/')) return false;
    if (relPath.startsWith('packages/web-shell/client/e2e/')) return false;
    return true;
  }
  if (relPath.includes('/e2e/')) return false;
  return true;
}

function isWorkspaceSetupFile(relPath, wsDir) {
  if (TEST_FILE_RE.test(relPath)) return false;
  const sub = relPath.slice(wsDir.length + 1);
  if (/(^|\/)e2e\//.test(sub)) return false;
  if (/(^|\/)__mocks__\//.test(sub)) return true;
  const base = basename(sub);
  if (/^(test-setup|global-?setup|setup-?tests?)\.[cm]?[jt]sx?$/i.test(base)) {
    return true;
  }
  if (/^(?:client\/)?test\/setup\.[cm]?[jt]sx?$/i.test(sub)) {
    return true;
  }
  return false;
}

function extractExportTarget(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return entry;
  if (typeof entry === 'object') {
    for (const key of ['import', 'default', 'require', 'types']) {
      const found = extractExportTarget(entry[key]);
      if (found) return found;
    }
  }
  return null;
}

function createResolver(
  root,
  workspaceInfos,
  packageByName,
  allFilesSet,
  indexedWorkspaceDirs,
) {
  const existsCache = new Map();

  const isInsideIndexedWorkspace = (relPath) => {
    for (const dir of indexedWorkspaceDirs) {
      if (relPath.startsWith(`${dir}/`)) return true;
    }
    return false;
  };

  const fileExists = (relPath) => {
    if (allFilesSet.has(relPath)) return true;
    // All files inside indexed workspaces are already in `allFilesSet`.
    if (isInsideIndexedWorkspace(relPath)) return false;
    let cached = existsCache.get(relPath);
    if (cached !== undefined) return cached;
    try {
      cached = statSync(join(root, relPath)).isFile();
    } catch {
      cached = false;
    }
    existsCache.set(relPath, cached);
    return cached;
  };

  const resolveCandidate = (rawPath) => {
    const base = normalizeRelPath(rawPath);
    if (!base) return null;

    if (fileExists(base)) return base;

    // TypeScript ESM imports write `.js`/`.jsx`/`.mjs`/`.cjs` for `.ts`/`.tsx`
    const ext = extname(base);
    if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
      const stem = base.slice(0, -ext.length);
      const tryExts =
        ext === '.mjs'
          ? ['.mts', '.ts', '.mjs', '.js']
          : ext === '.cjs'
            ? ['.cts', '.ts', '.cjs', '.js']
            : ext === '.jsx'
              ? ['.tsx', '.ts', '.jsx', '.js']
              : ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx'];
      for (const candidateExt of tryExts) {
        const candidate = `${stem}${candidateExt}`;
        if (fileExists(candidate)) return candidate;
      }
      for (const idx of [
        '/index.ts',
        '/index.tsx',
        '/index.mts',
        '/index.js',
        '/index.jsx',
      ]) {
        const candidate = `${stem}${idx}`;
        if (fileExists(candidate)) return candidate;
      }
      return null;
    }

    if (base.endsWith('.d.ts')) {
      const stem = base.slice(0, -5);
      for (const candidateExt of ['.ts', '.tsx', '.mts', '.js', '.jsx']) {
        const candidate = `${stem}${candidateExt}`;
        if (fileExists(candidate)) return candidate;
      }
      return null;
    }

    for (const candidateExt of [
      '.ts',
      '.tsx',
      '.mts',
      '.cts',
      '.js',
      '.jsx',
      '.mjs',
      '.cjs',
      '.json',
    ]) {
      const candidate = `${base}${candidateExt}`;
      if (fileExists(candidate)) return candidate;
    }
    for (const idx of [
      '/index.ts',
      '/index.tsx',
      '/index.mts',
      '/index.js',
      '/index.jsx',
      '/index.mjs',
    ]) {
      const candidate = `${base}${idx}`;
      if (fileExists(candidate)) return candidate;
    }
    return null;
  };

  const resolveDistToSource = (wsDir, targetPath) => {
    const cleaned = toPosix(targetPath).replace(/^\.\//, '');
    const candidates = [`${wsDir}/${cleaned}`];
    const wsBase = basename(wsDir);

    if (cleaned.startsWith('dist/src/')) {
      candidates.push(`${wsDir}/${cleaned.slice('dist/'.length)}`);
    } else if (cleaned.startsWith(`dist/${wsBase}/src/`)) {
      candidates.push(`${wsDir}/${cleaned.slice(`dist/${wsBase}/`.length)}`);
    } else if (cleaned.startsWith('dist/types/')) {
      const tail = cleaned.slice('dist/types/'.length);
      candidates.push(
        `${wsDir}/client/${tail}`,
        `${wsDir}/src/${tail}`,
        `${wsDir}/${tail}`,
      );
    } else if (cleaned.startsWith('dist/')) {
      const tail = cleaned.slice('dist/'.length);
      candidates.push(
        `${wsDir}/src/${tail}`,
        `${wsDir}/client/${tail}`,
        `${wsDir}/${tail}`,
      );
    }

    for (const cand of candidates) {
      const resolved = resolveCandidate(cand);
      if (resolved) return resolved;
    }
    return null;
  };

  const resolvePackageExport = (wsInfo, subpath) => {
    const exportsField = wsInfo.pkg?.exports;
    if (exportsField && typeof exportsField === 'object') {
      if (Object.hasOwn(exportsField, subpath)) {
        const target = extractExportTarget(exportsField[subpath]);
        if (target) {
          const resolved = resolveDistToSource(wsInfo.dir, target);
          if (resolved) return resolved;
        }
      }
      // Wildcard export matching (longest static prefix wins)
      const wildcards = Object.keys(exportsField)
        .filter((k) => k.includes('*'))
        .sort((a, b) => b.indexOf('*') - a.indexOf('*'));
      for (const pattern of wildcards) {
        const starIdx = pattern.indexOf('*');
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (
          subpath.startsWith(prefix) &&
          subpath.endsWith(suffix) &&
          subpath.length >= prefix.length + suffix.length
        ) {
          const matched = subpath.slice(
            prefix.length,
            subpath.length - suffix.length,
          );
          const target = extractExportTarget(exportsField[pattern]);
          if (target) {
            const expanded = target.replaceAll('*', matched);
            const resolved = resolveDistToSource(wsInfo.dir, expanded);
            if (resolved) return resolved;
          }
        }
      }
    }

    if (subpath === '.') {
      if (typeof wsInfo.pkg?.main === 'string') {
        const fromMain = resolveDistToSource(wsInfo.dir, wsInfo.pkg.main);
        if (fromMain) return fromMain;
      }
      for (const fallback of [
        `${wsInfo.dir}/index`,
        `${wsInfo.dir}/src/index`,
        `${wsInfo.dir}/client/index`,
      ]) {
        const resolved = resolveCandidate(fallback);
        if (resolved) return resolved;
      }
      return null;
    }

    const tail = subpath.replace(/^\.\//, '');
    for (const fallback of [
      `${wsInfo.dir}/src/${tail}`,
      `${wsInfo.dir}/client/${tail}`,
      `${wsInfo.dir}/${tail}`,
    ]) {
      const resolved = resolveCandidate(fallback);
      if (resolved) return resolved;
    }
    return null;
  };

  const resolveTsconfigPath = (ownerInfo, spec) => {
    if (!ownerInfo?.tsconfigPaths?.length) return null;
    for (const { pattern, targets, baseUrl } of ownerInfo.tsconfigPaths) {
      const starIdx = pattern.indexOf('*');
      if (starIdx === -1) {
        if (pattern !== spec) continue;
        for (const t of targets) {
          const joined = posix.normalize(`${ownerInfo.dir}/${baseUrl}/${t}`);
          const resolved = resolveCandidate(joined);
          if (resolved) return resolved;
        }
      } else {
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (
          spec.startsWith(prefix) &&
          spec.endsWith(suffix) &&
          spec.length >= prefix.length + suffix.length
        ) {
          const matched = spec.slice(
            prefix.length,
            spec.length - suffix.length,
          );
          for (const t of targets) {
            const expanded = t.replaceAll('*', matched);
            const joined = posix.normalize(
              `${ownerInfo.dir}/${baseUrl}/${expanded}`,
            );
            const resolved = resolveCandidate(joined);
            if (resolved) return resolved;
          }
        }
      }
    }
    return null;
  };

  const sortedPackageNames = [...packageByName.keys()].sort(
    (a, b) => b.length - a.length,
  );

  return function resolveSpecifier(fromFile, ownerDir, rawSpec) {
    if (!rawSpec || rawSpec.startsWith('node:')) return null;
    const spec = rawSpec.split(/[?#]/, 1)[0];
    if (!spec) return null;

    // 1. Relative imports
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.') {
      const joined = posix.normalize(posix.join(posix.dirname(fromFile), spec));
      return resolveCandidate(joined);
    }

    // 2. Owner workspace tsconfig paths (handles `@/*`, named core subpaths, etc.)
    const ownerInfo = ownerDir ? workspaceInfos.get(ownerDir) : null;
    const fromTsconfig = resolveTsconfigPath(ownerInfo, spec);
    if (fromTsconfig) return fromTsconfig;

    // 3. Vitest `@/` alias convention (e.g., packages/sdk-typescript/vitest.config.ts)
    if (spec.startsWith('@/') && ownerDir) {
      const tail = spec.slice(2);
      for (const cand of [
        `${ownerDir}/src/${tail}`,
        `${ownerDir}/client/${tail}`,
      ]) {
        const resolved = resolveCandidate(cand);
        if (resolved) return resolved;
      }
    }

    // 4. Workspace package imports (exact name or `<pkgName>/<subpath>`)
    for (const pkgName of sortedPackageNames) {
      if (spec === pkgName) {
        return resolvePackageExport(packageByName.get(pkgName), '.');
      }
      if (spec.startsWith(`${pkgName}/`)) {
        const subpath = `./${spec.slice(pkgName.length + 1)}`;
        return resolvePackageExport(packageByName.get(pkgName), subpath);
      }
    }

    return null;
  };
}

/**
 * Iterative Tarjan's Strongly Connected Components algorithm over a directed
 * graph. Returns all components with size >= minSize.
 */
export function computeLargeSccs(nodes, forwardEdges, minSize) {
  let nextIndex = 0;
  const index = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  const largeComponents = [];

  for (const startNode of nodes) {
    if (index.has(startNode)) continue;

    // Explicit call-stack frames: [node, neighborsArray, neighborCursor]
    const callStack = [];
    const pushNode = (v) => {
      index.set(v, nextIndex);
      lowlink.set(v, nextIndex);
      nextIndex += 1;
      tarjanStack.push(v);
      onStack.add(v);
      const rawNeighbors = forwardEdges.get(v);
      const neighbors = rawNeighbors
        ? [...rawNeighbors].filter((w) => nodes.has(w))
        : [];
      callStack.push([v, neighbors, 0]);
    };

    pushNode(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const v = frame[0];
      const neighbors = frame[1];
      const cursor = frame[2];

      if (cursor < neighbors.length) {
        frame[2] = cursor + 1;
        const w = neighbors[cursor];
        if (!index.has(w)) {
          pushNode(w);
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), index.get(w)));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1][0];
          lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
        }
        if (lowlink.get(v) === index.get(v)) {
          const component = [];
          while (true) {
            const w = tarjanStack.pop();
            onStack.delete(w);
            component.push(w);
            if (w === v) break;
          }
          if (component.length >= minSize) {
            largeComponents.push(component);
          }
        }
      }
    }
  }

  return largeComponents;
}

/**
 * Builds the repo-level value-only reverse-import graph for the scoped
 * workspaces, `packages/core`, and their transitive workspace dependencies.
 */
export function buildImportGraph(root = process.cwd(), options = {}) {
  const absRoot = resolve(root);
  const coreSccMinSize = options.coreSccMinSize ?? DEFAULT_CORE_SCC_MIN_SIZE;

  const requestedScoped = options.workspaces
    ? options.workspaces.map((d) => normalizeRelPath(d)).filter(Boolean)
    : DEFAULT_SCOPED_WORKSPACES.filter((d) => existsSync(join(absRoot, d)));

  const rootPkg = readJsonSafe(join(absRoot, 'package.json'));
  const discoveredDirs = expandWorkspacePatterns(absRoot, rootPkg?.workspaces);
  for (const dir of requestedScoped) {
    if (existsSync(join(absRoot, dir))) discoveredDirs.add(dir);
  }
  if (existsSync(join(absRoot, 'packages/core'))) {
    discoveredDirs.add('packages/core');
  }

  // Load metadata for all discovered workspaces so package-name lookup works.
  const workspaceInfos = new Map();
  const packageByName = new Map();
  for (const dir of discoveredDirs) {
    const pkg = readJsonSafe(join(absRoot, dir, 'package.json')) ?? {};
    const tsconfigPaths = readTsconfigPaths(join(absRoot, dir));
    const info = { dir, name: pkg.name ?? null, pkg, tsconfigPaths };
    workspaceInfos.set(dir, info);
    if (info.name) packageByName.set(info.name, info);
  }

  // Compute transitive workspace dependencies starting from scoped + core.
  const indexedWorkspaces = new Set(requestedScoped);
  if (workspaceInfos.has('packages/core')) {
    indexedWorkspaces.add('packages/core');
  }
  const depQueue = [...indexedWorkspaces];
  const workspaceReverseDeps = new Map(); // depDir -> Set<consumerDir>
  for (const dir of workspaceInfos.keys()) {
    workspaceReverseDeps.set(dir, new Set());
  }

  while (depQueue.length > 0) {
    const dir = depQueue.shift();
    const info = workspaceInfos.get(dir);
    if (!info) continue;
    const depFields = [
      info.pkg.dependencies,
      info.pkg.devDependencies,
      info.pkg.peerDependencies,
      info.pkg.optionalDependencies,
    ];
    for (const deps of depFields) {
      if (!deps || typeof deps !== 'object') continue;
      for (const depName of Object.keys(deps)) {
        const target = packageByName.get(depName);
        if (!target) continue;
        workspaceReverseDeps.get(target.dir).add(dir);
        if (!indexedWorkspaces.has(target.dir)) {
          indexedWorkspaces.add(target.dir);
          depQueue.push(target.dir);
        }
      }
    }
  }

  // Walk files across all indexed workspaces.
  const allFiles = new Set();
  const codeFiles = [];
  const fileOwner = new Map();
  const testsByWorkspace = new Map();
  const testFileSet = new Set();
  const setupFilesByWorkspace = new Map();
  const setupFileOwner = new Map();

  for (const wsDir of requestedScoped) {
    testsByWorkspace.set(wsDir, []);
    setupFilesByWorkspace.set(wsDir, new Set());
  }

  // Sort indexed workspace dirs longest-first for unambiguous prefix ownership.
  const sortedIndexedDirs = [...indexedWorkspaces].sort(
    (a, b) => b.length - a.length,
  );

  for (const wsDir of sortedIndexedDirs) {
    const walked = walkWorkspaceFiles(absRoot, wsDir);
    if (!setupFilesByWorkspace.has(wsDir)) {
      setupFilesByWorkspace.set(wsDir, new Set());
    }
    const isScopedWs = testsByWorkspace.has(wsDir);
    for (const relPath of walked) {
      if (fileOwner.has(relPath)) continue;
      allFiles.add(relPath);
      fileOwner.set(relPath, wsDir);
      const isTest = TEST_FILE_RE.test(relPath);
      const isExcludedE2e =
        wsDir === 'packages/web-shell' &&
        relPath.startsWith('packages/web-shell/client/e2e/');
      if (
        CODE_EXT_RE.test(relPath) &&
        !isExcludedE2e &&
        (isScopedWs || !isTest)
      ) {
        codeFiles.push(relPath);
      }
      if (isScopedWs && isUnitTestFile(relPath, wsDir)) {
        testsByWorkspace.get(wsDir).push(relPath);
        testFileSet.add(relPath);
      }
      if (isWorkspaceSetupFile(relPath, wsDir)) {
        setupFilesByWorkspace.get(wsDir).add(relPath);
        setupFileOwner.set(relPath, wsDir);
      }
    }
  }

  for (const tests of testsByWorkspace.values()) {
    tests.sort();
  }

  const resolveSpecifier = createResolver(
    absRoot,
    workspaceInfos,
    packageByName,
    allFiles,
    sortedIndexedDirs,
  );

  const forwardEdges = new Map();
  const reverseEdges = new Map();

  const addReverseEdge = (from, to) => {
    let consumers = reverseEdges.get(to);
    if (!consumers) {
      consumers = new Set();
      reverseEdges.set(to, consumers);
    }
    consumers.add(from);
  };

  const addEdge = (from, to) => {
    if (from === to) return;
    let fwd = forwardEdges.get(from);
    if (!fwd) {
      fwd = new Set();
      forwardEdges.set(from, fwd);
    }
    fwd.add(to);
    addReverseEdge(from, to);

    // Also record cross-workspace dependency observed directly from imports
    // (catches Vitest alias edges even when omitted from package.json),
    // excluding web-shell E2E specs which do not run in unit suites.
    if (from.startsWith('packages/web-shell/client/e2e/')) return;
    const fromWs = fileOwner.get(from);
    const toWs = fileOwner.get(to);
    if (fromWs && toWs && fromWs !== toWs) {
      let revWs = workspaceReverseDeps.get(toWs);
      if (!revWs) {
        revWs = new Set();
        workspaceReverseDeps.set(toWs, revWs);
      }
      revWs.add(fromWs);
    }
  };

  for (const filePath of codeFiles) {
    // A partial graph can omit a consumer. CI runs full suites on selector errors.
    const source = readFileSync(join(absRoot, filePath), 'utf8');
    const ownerDir = fileOwner.get(filePath);
    const parsed = parseValueImports(source);
    for (const spec of parsed.specifiers) {
      const target = resolveSpecifier(filePath, ownerDir, spec);
      if (target) {
        addEdge(filePath, target);
      }
    }
  }

  // These entry points are launched by path. Follow their consumers during
  // selection without turning process boundaries into module import cycles.
  for (const [launcher, entry] of [
    ['utils/filesearch/fzfWorkerHandle.ts', 'fzfWorker.ts'],
    ['code-mode/host-client.ts', 'host.ts'],
    ['sandbox/bwrap-execution.ts', 'bwrap-relay.ts'],
    ['sandbox/private-root-bwrap.ts', 'bwrap-relay.ts'],
    ['sandbox/landlock-execution.ts', 'landlock-relay.ts'],
    ['sandbox/file-worker-client.ts', 'file-worker.ts'],
    ['sandbox/bwrap-relay.test.ts', 'bwrap-relay.ts'],
    ['sandbox/bwrap-relay.test.ts', 'landlock-relay.ts'],
  ]) {
    const from = `packages/core/src/${launcher}`;
    const to = posix.join(posix.dirname(from), entry);
    if (allFiles.has(from) && allFiles.has(to)) addReverseEdge(from, to);
  }

  // The integration test spawns both built servers, so neither entry point
  // appears in its imports.
  const mcpTest = 'integrations/generated-ui/src/mcp.integration.test.ts';
  if (testFileSet.has(mcpTest)) {
    addEdge(mcpTest, 'integrations/generated-ui/src/main.ts');
    addEdge(mcpTest, 'integrations/generated-ui/src/bundled-main.ts');
  }

  // Compute runtime SCC inside packages/core (non-test files only).
  const coreProdNodes = new Set();
  for (const f of codeFiles) {
    if (
      (f.startsWith('packages/core/src/') || f === 'packages/core/index.ts') &&
      !TEST_FILE_RE.test(f)
    ) {
      coreProdNodes.add(f);
    }
  }
  const coreLargeSccs = computeLargeSccs(
    coreProdNodes,
    forwardEdges,
    coreSccMinSize,
  );
  const coreRuntimeSccNodes = new Set();
  for (const comp of coreLargeSccs) {
    for (const node of comp) coreRuntimeSccNodes.add(node);
  }

  return {
    root: absRoot,
    scopedWorkspaces: requestedScoped,
    indexedWorkspaces: sortedIndexedDirs,
    workspaceInfos,
    workspaceReverseDeps,
    allFiles,
    codeFiles,
    fileOwner,
    testsByWorkspace,
    testFileSet,
    setupFilesByWorkspace,
    setupFileOwner,
    forwardEdges,
    reverseEdges,
    coreRuntimeSccNodes,
    coreLargeSccs,
  };
}

function getTransitiveDependentScopedWorkspaces(graph, wsDir) {
  const result = new Set();
  const scopedSet = new Set(graph.scopedWorkspaces);
  const visited = new Set([wsDir]);
  const queue = [wsDir];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (scopedSet.has(cur)) result.add(cur);
    const consumers = graph.workspaceReverseDeps.get(cur);
    if (!consumers) continue;
    for (const next of consumers) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return result;
}

function findOwningWorkspace(filePath, graph) {
  const known = graph.fileOwner.get(filePath);
  if (known) return known;
  for (const dir of graph.indexedWorkspaces) {
    if (filePath === dir || filePath.startsWith(`${dir}/`)) return dir;
  }
  return null;
}

function isGlobalFailClosedFile(filePath) {
  if (GLOBAL_FAIL_CLOSED_FILES.has(filePath)) return true;
  return GLOBAL_FAIL_CLOSED_PATTERNS.some((re) => re.test(filePath));
}

function isWorkspaceSharedConfigPath(filePath, wsDir) {
  const sub = filePath.slice(wsDir.length + 1);
  if (!sub) return true;
  if (sub === 'package.json' || sub.endsWith('/package.json')) return true;
  if (/(^|\/)tsconfig(\.[^/]+)?\.json$/.test(sub)) return true;
  if (/(^|\/)vite(\.[^/]+)?\.config\.[cm]?[jt]s$/.test(sub)) return true;
  if (wsDir === 'packages/web-shell') {
    if (
      /^(pierre-build|theme-build|exceljs-build|static-compression-build)\.[cm]?[jt]s$/.test(
        sub,
      ) ||
      sub === 'components.json'
    ) {
      return true;
    }
  }
  return false;
}

function isWorkspaceTestRunnerConfigPath(filePath, wsDir, graph) {
  if (graph.setupFileOwner.get(filePath) === wsDir) return true;
  if (isWorkspaceSetupFile(filePath, wsDir)) return true;
  const sub = filePath.slice(wsDir.length + 1);
  if (/(^|\/)vitest(\.[^/]+)?\.config\.[cm]?[jt]s$/.test(sub)) return true;
  if (/(^|\/)playwright(\.[^/]+)?\.config\.[cm]?[jt]s$/.test(sub)) return true;
  return false;
}

function isKnownNonTsUnitExternal(filePath) {
  if (
    filePath.startsWith('packages/managed-agent-server/') &&
    !filePath.startsWith('packages/managed-agent-server/contracts/')
  ) {
    return true;
  }
  if (!filePath.includes('/') && filePath.endsWith('.md')) return true;
  return KNOWN_NON_TS_UNIT_PREFIXES.some((prefix) =>
    filePath.startsWith(prefix),
  );
}

/**
 * Scans indexed workspace files for explicit literal content references to a
 * non-TS asset (e.g., `readFileSync(join(__dirname, 'fixture.json'))`).
 * Returns `{ mappedFiles, dirEnumerated }` — if any file in the owning
 * workspace enumerates the asset's parent directory via `readdir`/`glob`,
 * callers fail closed because literal path scans cannot prove completeness.
 */
function scanAssetContentReferences(assetPath, ownerWs, graph) {
  const base = basename(assetPath);
  const lowerBase = base.toLowerCase();
  if (GENERIC_ASSET_BASENAMES.has(lowerBase)) {
    return { mappedFiles: [], generic: true, dirEnumerated: false };
  }

  const assetDir = posix.dirname(assetPath);
  const parentDirName = basename(assetDir);
  const wsRel =
    ownerWs && assetPath.startsWith(`${ownerWs}/`)
      ? assetPath.slice(ownerWs.length + 1)
      : assetPath;
  const wsNamedRel = ownerWs ? `${basename(ownerWs)}/${wsRel}` : assetPath;
  const hasSpecificParentDir =
    Boolean(parentDirName) &&
    !DIR_ENUM_SKIP_PARENTS.has(parentDirName.toLowerCase());
  const parentAndBase = hasSpecificParentDir
    ? `${parentDirName}/${base}`
    : null;

  const mappedFiles = [];
  let dirEnumerated = false;

  const toLiteralRegex = (cand) =>
    new RegExp(
      `['"\`](?:[^'"\`\\n]*\\/)?${cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[?#][^'"\`\\n]*)?['"\`]`,
    );

  // Within the owning workspace: require parentDir/base, wsRel, or assetPath
  // (bare `base` is only accepted from files in the exact same directory).
  const sameWsQualified = [assetPath, wsNamedRel, wsRel];
  if (parentAndBase) sameWsQualified.push(parentAndBase);
  const sameWsRegexes = [...new Set(sameWsQualified)].map(toLiteralRegex);
  const sameDirBaseRegex = toLiteralRegex(base);

  // Across workspaces: require workspace-qualified path (`packages/<ws>/...`
  // or `<ws>/...`) so an unrelated same-named file in another workspace cannot
  // suppress fail-closed for `ownerWs`. For external paths (`ownerWs === null`),
  // also allow the tail under `contracts/` or `parentDir/base`.
  const crossWsQualified = [assetPath, wsNamedRel];
  if (!ownerWs) {
    const contractsIdx = assetPath.indexOf('contracts/');
    if (contractsIdx !== -1) {
      crossWsQualified.push(assetPath.slice(contractsIdx));
    }
    if (parentAndBase) crossWsQualified.push(parentAndBase);
  }
  const crossWsRegexes = [...new Set(crossWsQualified)].map(toLiteralRegex);

  const dirLiteralRe = hasSpecificParentDir
    ? new RegExp(
        `['"\`](?:[^'"\`\\n]*\\/)?${parentDirName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`,
      )
    : null;

  const targetWorkspaces = ownerWs ? new Set([ownerWs]) : null;
  if (targetWorkspaces && ownerWs) {
    // Include direct workspace importers (not dist-only bundle consumers like
    // web-templates -> cli when scanning a local web-shell CSS module).
    const directConsumers = graph.workspaceReverseDeps.get(ownerWs);
    if (directConsumers) {
      for (const dep of directConsumers) targetWorkspaces.add(dep);
    }
  }

  for (const codeFile of graph.codeFiles) {
    const codeOwner = graph.fileOwner.get(codeFile);
    if (targetWorkspaces && codeOwner && !targetWorkspaces.has(codeOwner)) {
      continue;
    }
    let source;
    try {
      source = readFileSync(join(graph.root, codeFile), 'utf8');
    } catch {
      continue;
    }

    // Check if the owning workspace (or any indexed workspace for external
    // contracts) enumerates the asset's parent directory via readdir/glob.
    if (
      dirLiteralRe &&
      (!ownerWs || codeOwner === ownerWs) &&
      source.includes(parentDirName) &&
      DIR_ENUM_CALL_RE.test(source) &&
      dirLiteralRe.test(source)
    ) {
      dirEnumerated = true;
      break;
    }

    if (!source.includes(base)) continue;
    if (!RUNTIME_ASSET_SCAN_CALL_RE.test(source)) continue;

    let matched = false;
    if (ownerWs && codeOwner === ownerWs) {
      const sameDir = posix.dirname(codeFile) === assetDir;
      matched =
        sameWsRegexes.some((re) => re.test(source)) ||
        (sameDir && sameDirBaseRegex.test(source));
    } else {
      matched = crossWsRegexes.some((re) => re.test(source));
    }
    if (matched) {
      mappedFiles.push(codeFile);
    }
  }

  return { mappedFiles, generic: false, dirEnumerated };
}

function normalizeChangedFiles(changedFiles, maxChangedFiles) {
  if (!Array.isArray(changedFiles)) {
    return { ok: false, reason: 'invalid changedFiles input (expected array)' };
  }
  if (changedFiles.length === 0) {
    return { ok: false, reason: 'empty changed file list' };
  }
  if (changedFiles.length >= maxChangedFiles) {
    return {
      ok: false,
      reason: `changed file list truncated (>= ${maxChangedFiles} files)`,
    };
  }

  const paths = new Set();
  for (const entry of changedFiles) {
    if (typeof entry === 'string') {
      const norm = normalizeRelPath(entry);
      if (!norm) {
        return {
          ok: false,
          reason: `invalid changed file path: ${JSON.stringify(entry)}`,
        };
      }
      paths.add(norm);
      continue;
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      if (
        entry.status !== undefined &&
        !VALID_CHANGE_STATUSES.has(entry.status)
      ) {
        return {
          ok: false,
          reason: `invalid changed file status: ${JSON.stringify(entry.status)}`,
        };
      }
      const norm = normalizeRelPath(entry.filename);
      if (!norm) {
        return {
          ok: false,
          reason: `invalid changed file entry: ${JSON.stringify(entry)}`,
        };
      }
      paths.add(norm);
      if (entry.status === 'renamed' || entry.previous_filename !== undefined) {
        const prev = normalizeRelPath(entry.previous_filename);
        if (!prev) {
          return {
            ok: false,
            reason: `invalid previous_filename in renamed entry: ${JSON.stringify(entry)}`,
          };
        }
        paths.add(prev);
      }
      continue;
    }
    return {
      ok: false,
      reason: `invalid changed file entry: ${JSON.stringify(entry)}`,
    };
  }

  return { ok: true, paths: [...paths].sort() };
}

function makeGlobalFullResult(graph, reason) {
  const workspaces = {};
  let totalTests = 0;
  for (const wsDir of graph.scopedWorkspaces) {
    const count = graph.testsByWorkspace.get(wsDir)?.length ?? 0;
    totalTests += count;
    workspaces[wsDir] = {
      mode: 'full-workspace',
      files: [],
      totalTests: count,
      selectedCount: count,
      reason,
    };
  }
  return {
    mode: 'full',
    reason,
    workspaces,
    stats: {
      totalTests,
      selectedTests: totalTests,
      reductionPct: 0,
    },
  };
}

/**
 * Selects the minimal affected unit test files per scoped TypeScript workspace
 * using a repo-level value-only reverse-import graph, failing closed to
 * `full-workspace` whenever static reachability cannot guarantee soundness.
 */
export function selectAffectedTests(
  changedFiles,
  root = process.cwd(),
  options = {},
) {
  const maxRatio = options.maxRatio ?? DEFAULT_MAX_RATIO;
  const maxChangedFiles = options.maxChangedFiles ?? DEFAULT_MAX_CHANGED_FILES;
  const scanAssetReferences = options.scanAssetReferences ?? true;

  const graph = options.graph ?? buildImportGraph(root, options);

  const normalized = normalizeChangedFiles(changedFiles, maxChangedFiles);
  if (!normalized.ok) {
    return makeGlobalFullResult(graph, normalized.reason);
  }

  const scopedSet = new Set(graph.scopedWorkspaces);
  const wsFullReasons = new Map(); // wsDir -> reason
  const wsSelectedTests = new Map(); // wsDir -> Set<testFile>
  for (const wsDir of graph.scopedWorkspaces) {
    wsSelectedTests.set(wsDir, new Set());
  }

  const markFullWorkspace = (wsDir, reason) => {
    if (scopedSet.has(wsDir) && !wsFullReasons.has(wsDir)) {
      wsFullReasons.set(wsDir, reason);
    }
  };

  const markWorkspaceAndDependentsFull = (wsDir, reason) => {
    const dependents = getTransitiveDependentScopedWorkspaces(graph, wsDir);
    for (const depWs of dependents) {
      markFullWorkspace(depWs, reason);
    }
  };

  const reverseTraverse = (startNodes, triggerFile) => {
    let coreCovered = false;
    const visited = new Set();
    const queue = [];
    for (const node of startNodes) {
      if (!visited.has(node)) {
        visited.add(node);
        queue.push(node);
      }
    }

    while (queue.length > 0) {
      const current = queue.shift();

      // Reaching a workspace's Vitest setup file invalidates selection for
      // that workspace's runner only (downstream workspaces do not load it).
      const setupWs = graph.setupFileOwner.get(current);
      if (setupWs) {
        if (setupWs === 'packages/core') coreCovered = true;
        markFullWorkspace(
          setupWs,
          `transitive dependency of setup file ${current} (via ${triggerFile})`,
        );
      }

      // Reaching packages/core runtime SCC fails closed for all core dependents.
      if (graph.coreRuntimeSccNodes.has(current)) {
        coreCovered = true;
        markWorkspaceAndDependentsFull(
          'packages/core',
          `touches packages/core runtime SCC (${graph.coreRuntimeSccNodes.size} modules) via ${triggerFile}`,
        );
        continue;
      }

      if (graph.testFileSet.has(current)) {
        const testWs = graph.fileOwner.get(current);
        if (testWs && wsSelectedTests.has(testWs)) {
          wsSelectedTests.get(testWs).add(current);
          if (testWs === 'packages/core') coreCovered = true;
        }
      }

      const importers = graph.reverseEdges.get(current);
      if (!importers) continue;
      for (const imp of importers) {
        if (!visited.has(imp)) {
          visited.add(imp);
          queue.push(imp);
        }
      }
    }
    return coreCovered;
  };

  for (const filePath of normalized.paths) {
    // 1. Global config/setup/manifest fail-closed.
    if (isGlobalFailClosedFile(filePath)) {
      return makeGlobalFullResult(
        graph,
        `global config/setup changed: ${filePath}`,
      );
    }

    const ownerWs = findOwningWorkspace(filePath, graph);

    // 2. Inside an indexed workspace.
    if (ownerWs) {
      // 2a. Workspace manifest/tsconfig/build config (affects workspace + dependents)
      if (isWorkspaceSharedConfigPath(filePath, ownerWs)) {
        markWorkspaceAndDependentsFull(
          ownerWs,
          `workspace config/manifest changed: ${filePath}`,
        );
        continue;
      }

      // 2a-bis. Workspace Vitest config / setup / __mocks__ (affects owning runner)
      if (isWorkspaceTestRunnerConfigPath(filePath, ownerWs, graph)) {
        markFullWorkspace(
          ownerWs,
          `workspace test config/setup changed: ${filePath}`,
        );
        continue;
      }

      // 2b. packages/core runtime SCC or core root barrel.
      if (
        ownerWs === 'packages/core' &&
        (graph.coreRuntimeSccNodes.has(filePath) ||
          filePath === 'packages/core/index.ts' ||
          filePath === 'packages/core/src/index.ts')
      ) {
        markWorkspaceAndDependentsFull(
          'packages/core',
          `packages/core runtime SCC changed: ${filePath} (${graph.coreRuntimeSccNodes.size} modules)`,
        );
        continue;
      }

      // 2c. Code files (.ts/.tsx/.js/.jsx/.mts/.mjs/.cts/.cjs)
      if (CODE_EXT_RE.test(filePath)) {
        if (graph.testFileSet.has(filePath)) {
          if (wsSelectedTests.has(ownerWs)) {
            wsSelectedTests.get(ownerWs).add(filePath);
          }
          reverseTraverse([filePath], filePath);
          continue;
        }
        if (graph.allFiles.has(filePath)) {
          const coreCovered = reverseTraverse([filePath], filePath);
          // Check each source independently: a covered edit in the same PR
          // must not hide a missing runtime edge for another Core file.
          if (
            ownerWs === 'packages/core' &&
            scopedSet.has(ownerWs) &&
            !coreCovered
          ) {
            return makeGlobalFullResult(
              graph,
              `no Core test reaches ${filePath}`,
            );
          }
          // Nothing imports these scanners, so force-run them in whichever
          // scoped workspace owns them whenever a scanned workspace changes.
          if (!TEST_FILE_RE.test(filePath)) {
            for (const {
              test: scanTest,
              workspaces,
            } of SOURCE_SCAN_CONTRACT_TESTS) {
              if (workspaces && !workspaces.includes(ownerWs)) continue;
              const scanWs = graph.fileOwner.get(scanTest);
              if (
                graph.testFileSet.has(scanTest) &&
                scanWs &&
                wsSelectedTests.has(scanWs)
              ) {
                wsSelectedTests.get(scanWs).add(scanTest);
              }
            }
          }
          continue;
        }
        // Excluded E2E test/helper files inside packages/web-shell/client/e2e/
        if (filePath.startsWith('packages/web-shell/client/e2e/')) {
          const directImporters = graph.reverseEdges.get(filePath);
          if (directImporters?.size) {
            reverseTraverse(directImporters, filePath);
          }
          continue;
        }
        // Deleted test file: do not emit missing file path to Vitest.
        if (TEST_FILE_RE.test(filePath)) {
          const directImporters = graph.reverseEdges.get(filePath);
          if (directImporters?.size) {
            reverseTraverse(directImporters, filePath);
          }
          continue;
        }
        // Deleted non-test source file inside a workspace: fail closed safely.
        markWorkspaceAndDependentsFull(
          ownerWs,
          `deleted source file: ${filePath}`,
        );
        continue;
      }

      // 2d. Non-TS/JS files inside a workspace (assets & docs)
      const relInWs = filePath.slice(ownerWs.length + 1);
      const staticImporters = graph.reverseEdges.get(filePath);
      if (staticImporters?.size) {
        reverseTraverse(staticImporters, filePath);
        // Also check if another file reads it via content reference scan.
        if (scanAssetReferences) {
          const scan = scanAssetContentReferences(filePath, ownerWs, graph);
          if (scan.dirEnumerated) {
            markWorkspaceAndDependentsFull(
              ownerWs,
              `directory-enumerated runtime asset changed: ${filePath}`,
            );
          } else if (scan.generic) {
            // A generic basename is never literal-matched, so static importers
            // alone cannot prove no other runtime reader exists.
            markWorkspaceAndDependentsFull(
              ownerWs,
              `generic-basename runtime asset changed: ${filePath}`,
            );
          } else if (scan.mappedFiles.length > 0) {
            reverseTraverse(scan.mappedFiles, filePath);
          }
        }
        continue;
      }

      // Inert top-level workspace documentation (e.g., packages/web-shell/README.md)
      if (!relInWs.includes('/') && INERT_WORKSPACE_ROOT_DOCS.has(relInWs)) {
        continue;
      }

      if (scanAssetReferences) {
        const scan = scanAssetContentReferences(filePath, ownerWs, graph);
        if (
          !scan.generic &&
          !scan.dirEnumerated &&
          scan.mappedFiles.length > 0
        ) {
          reverseTraverse(scan.mappedFiles, filePath);
          continue;
        }
      }

      // Unmapped non-TS runtime asset: fail closed for owning workspace + dependents.
      markWorkspaceAndDependentsFull(
        ownerWs,
        `unmapped non-TS runtime asset changed: ${filePath}`,
      );
      continue;
    }

    // 3. Outside all indexed workspaces.
    const externalImporters = graph.reverseEdges.get(filePath);
    if (externalImporters?.size) {
      reverseTraverse(externalImporters, filePath);
      continue;
    }

    if (filePath.startsWith('packages/managed-agent-server/contracts/')) {
      if (scanAssetReferences) {
        const scan = scanAssetContentReferences(filePath, null, graph);
        if (
          !scan.generic &&
          !scan.dirEnumerated &&
          scan.mappedFiles.length > 0
        ) {
          reverseTraverse(scan.mappedFiles, filePath);
          continue;
        }
      }
      return makeGlobalFullResult(
        graph,
        `unmapped cross-language contract changed: ${filePath}`,
      );
    }

    if (isKnownNonTsUnitExternal(filePath)) {
      continue;
    }

    return makeGlobalFullResult(
      graph,
      `unmapped external/root file changed: ${filePath}`,
    );
  }

  // Assemble per-workspace output and apply --max-ratio guard.
  const workspaces = {};
  let totalTests = 0;
  let selectedTests = 0;

  for (const wsDir of graph.scopedWorkspaces) {
    const wsTotal = graph.testsByWorkspace.get(wsDir)?.length ?? 0;
    totalTests += wsTotal;

    if (wsFullReasons.has(wsDir)) {
      selectedTests += wsTotal;
      workspaces[wsDir] = {
        mode: 'full-workspace',
        files: [],
        totalTests: wsTotal,
        selectedCount: wsTotal,
        reason: wsFullReasons.get(wsDir),
      };
      continue;
    }

    const files = [...(wsSelectedTests.get(wsDir) ?? [])].sort();
    const ratio = wsTotal > 0 ? files.length / wsTotal : 0;

    if (wsTotal > 0 && ratio > maxRatio) {
      selectedTests += wsTotal;
      workspaces[wsDir] = {
        mode: 'full-workspace',
        files: [],
        totalTests: wsTotal,
        selectedCount: wsTotal,
        reason: `selected ratio ${(ratio * 100).toFixed(1)}% exceeds max-ratio ${(maxRatio * 100).toFixed(0)}%`,
      };
      continue;
    }

    selectedTests += files.length;
    workspaces[wsDir] = {
      mode: 'selected',
      files,
      totalTests: wsTotal,
      selectedCount: files.length,
      reason:
        files.length === 0
          ? 'no affected tests'
          : `value-only reverse-import selection (${files.length}/${wsTotal})`,
    };
  }

  const nonEmptyWorkspaces = Object.values(workspaces).filter(
    (w) => w.totalTests > 0,
  );
  const allFull =
    nonEmptyWorkspaces.length > 0 &&
    nonEmptyWorkspaces.every((w) => w.mode === 'full-workspace');

  const reductionPct =
    totalTests > 0
      ? Number((((totalTests - selectedTests) / totalTests) * 100).toFixed(2))
      : 0;

  return {
    mode: allFull ? 'full' : 'scoped',
    reason: allFull
      ? nonEmptyWorkspaces[0].reason
      : 'value-only reverse-import selection',
    workspaces,
    stats: {
      totalTests,
      selectedTests,
      reductionPct,
    },
  };
}

function parseGitNameStatus(output) {
  const entries = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const code = parts[0];
    if (!code) continue;
    const kind = code[0];
    if (kind === 'R' || kind === 'C') {
      if (parts.length >= 3) {
        entries.push({
          status: kind === 'R' ? 'renamed' : 'copied',
          previous_filename: parts[1],
          filename: parts[2],
        });
      }
    } else if (parts.length >= 2) {
      const status =
        kind === 'A'
          ? 'added'
          : kind === 'D'
            ? 'removed'
            : kind === 'M'
              ? 'modified'
              : 'modified';
      entries.push({ status, filename: parts[1] });
    }
  }
  return entries;
}

function readChangedFilesFromGit(root, baseRef, headRef) {
  const range = headRef ? `${baseRef}...${headRef}` : `${baseRef}...HEAD`;
  const stdout = execFileSync(
    'git',
    ['diff', '--name-status', '--no-renames', range],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return parseGitNameStatus(stdout);
}

function parseCliArgs(argv) {
  const args = {
    base: null,
    head: null,
    files: null,
    fileList: [],
    root: null,
    workspaces: null,
    maxRatio: undefined,
    maxChangedFiles: undefined,
    timings: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--timings') {
      args.timings = true;
    } else if (arg === '--base' && i + 1 < argv.length) {
      args.base = argv[++i];
    } else if (arg === '--head' && i + 1 < argv.length) {
      args.head = argv[++i];
    } else if (arg === '--files' && i + 1 < argv.length) {
      args.files = argv[++i];
    } else if (arg === '--file' && i + 1 < argv.length) {
      args.fileList.push(argv[++i]);
    } else if (arg === '--root' && i + 1 < argv.length) {
      args.root = argv[++i];
    } else if (arg === '--workspaces' && i + 1 < argv.length) {
      args.workspaces = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--max-ratio' && i + 1 < argv.length) {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        throw new Error(`Invalid --max-ratio value: ${argv[i]}`);
      }
      args.maxRatio = val;
    } else if (arg === '--max-changed-files' && i + 1 < argv.length) {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error(`Invalid --max-changed-files value: ${argv[i]}`);
      }
      args.maxChangedFiles = val;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return args;
}

function printUsage() {
  process.stderr.write(
    [
      'Usage: node scripts/ci/select-affected-tests.mjs [options]',
      '',
      'Options:',
      '  --base <ref>               Git base ref (runs git diff <base>...<head>)',
      '  --head <ref>               Git head ref (default: HEAD, used with --base)',
      '  --files <json|csv>         Changed file paths as JSON array or comma-separated list',
      '  --file <path>              Repeatable single changed file path',
      '  --root <dir>               Repository root (default: repo root)',
      '  --workspaces <a,b,c>       Comma-separated scoped workspace dirs',
      '  --max-ratio <0..1>         Fallback threshold to full-workspace (default: 0.65)',
      '  --max-changed-files <N>    Truncation fail-closed threshold (default: 300)',
      '  --timings                  Write graph build & selection timing to stderr',
      '  -h, --help                 Show this help message',
      '',
      'If neither --base nor --files/--file is given, reads a JSON array of',
      'changed file paths or GitHub PR file objects from stdin.',
      '',
    ].join('\n'),
  );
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
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const root = args.root
    ? resolve(args.root)
    : resolve(dirname(fileURLToPath(import.meta.url)), '../..');

  const t0 = performance.now();
  const graph = buildImportGraph(root, { workspaces: args.workspaces });
  const tGraph = performance.now();

  let changedFiles = null;
  let parseFailureReason = null;

  if (args.base) {
    try {
      changedFiles = readChangedFilesFromGit(root, args.base, args.head);
    } catch (err) {
      parseFailureReason = `git diff failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (args.files !== null || args.fileList.length > 0) {
    if (args.files !== null) {
      const trimmed = args.files.trim();
      if (trimmed.startsWith('[')) {
        try {
          changedFiles = JSON.parse(trimmed);
        } catch {
          parseFailureReason = 'invalid --files JSON';
        }
      } else {
        changedFiles = trimmed
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } else {
      changedFiles = [];
    }
    if (Array.isArray(changedFiles) && args.fileList.length > 0) {
      changedFiles = [...changedFiles, ...args.fileList];
    }
  } else {
    const stdinText = readFileSync(0, 'utf8').trim();
    if (!stdinText) {
      parseFailureReason = 'empty stdin';
    } else {
      try {
        changedFiles = JSON.parse(stdinText);
      } catch {
        parseFailureReason = 'invalid stdin JSON';
      }
    }
  }
  const tInput = performance.now();

  const result = parseFailureReason
    ? makeGlobalFullResult(graph, parseFailureReason)
    : selectAffectedTests(changedFiles, root, {
        workspaces: args.workspaces,
        maxRatio: args.maxRatio,
        maxChangedFiles: args.maxChangedFiles,
        graph,
      });

  const tEnd = performance.now();
  if (args.timings) {
    process.stderr.write(
      `[select-affected-tests] graphBuildMs=${(tGraph - t0).toFixed(1)} inputMs=${(tInput - tGraph).toFixed(1)} selectMs=${(tEnd - tInput).toFixed(1)} totalMs=${(tEnd - t0).toFixed(1)} codeFiles=${graph.codeFiles.length} coreScc=${graph.coreRuntimeSccNodes.size}\n`,
    );
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
