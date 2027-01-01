/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { basename, posix, resolve } from 'node:path';

const SHELL_EXTENSION_RE = /\.(?:sh|bash|zsh)$/;
const SHELL_PATH_RE = /^([^.]+|.*\.(sh|zsh|bash))$/;
const SHELL_SHEBANG_RE =
  /^#!\s*(?:\/\S*\/)?(?:env(?:\s+-\S+)*\s+)?(?:sh|bash|zsh|dash|ksh|ash)(?:\s|$)/;
// A case arm's `)` is command position too: `prod) . ./helper ;;`.
const SOURCE_COMMAND_RE =
  /(?:^[ \t]*|[;&|({][ \t]*|^[ \t]*(?:case[ \t]+(?:"[^"]*"|'[^']*'|[^ \t'"]+)[ \t]+in[ \t]+)?\(?(?:(?:[^ \t'"();&\\|]|\\.|'[^']*'|"[^"]*")(?:[ \t]*\|[ \t]*(?=[^ \t|)]))?)+[ \t]*\)[ \t]*|(?:^|[ \t;&|({])(?:if|then|elif|else|do|!)[ \t]+)(?:\.|source)[ \t]+(?:--[ \t]+)?/g;
const SHELLCHECK_DIRECTIVE_RE = /^\s*#\s*shellcheck\b/;
const SHELLCHECK_SOURCE_RE = /\bsource=([^\r\n]+)/g;

function affectsAllFiles(file) {
  const name = basename(file);
  return (
    /^(?:eslint[.-]|\.eslintrc|\.eslintignore|\.oxlintrc(?:\.json)?$|oxlint\.config\.|prettier\.config\.|\.prettierrc|\.prettierignore|tsconfig.*\.json$|\.yamllint|\.shellcheckrc$|actionlint\.)/.test(
      name,
    ) ||
    /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.gitignore|\.gitattributes|\.editorconfig)$/.test(
      name,
    ) ||
    file.startsWith('eslint-rules/') ||
    /^scripts\/lint(?:[.-]|$)/.test(file)
  );
}

function isRegularFile(filePath) {
  try {
    return lstatSync(filePath).isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function isShellCandidate(file) {
  return (
    !file.startsWith('integration-tests/terminal-bench/') &&
    file !== 'packages/mobile-shell/gradlew'
  );
}

// Linux file(1) reports `#!/usr/bin/env sh` (and dash/env -S) as text/plain;
// reading only the leading bytes catches those shebangs without loading
// vendored binaries into memory.
function hasShellShebang(filePath) {
  const buffer = Buffer.alloc(256);
  const fd = openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    closeSync(fd);
  }
  if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21) return false;
  const firstLine = buffer
    .subarray(0, bytesRead)
    .toString('utf8')
    .split(/\r?\n/, 1)[0];
  return SHELL_SHEBANG_RE.test(firstLine);
}

function shellScripts(files, cwd) {
  const candidates = files.filter(
    (file) => isShellCandidate(file) && SHELL_PATH_RE.test(file),
  );
  const scripts = [];
  const probe = [];
  for (const file of candidates) {
    if (hasShellShebang(resolve(cwd, file))) {
      scripts.push(file);
    } else {
      probe.push(file);
    }
  }
  // Batch file(1) invocations to stay well below OS argv limits.
  for (let index = 0; index < probe.length; index += 50) {
    const batch = probe.slice(index, index + 50);
    const types = execFileSync(
      'file',
      ['--brief', '--mime-type', '--', ...batch.map((file) => `./${file}`)],
      {
        cwd,
        encoding: 'utf8',
      },
    )
      .trim()
      .split('\n');
    scripts.push(
      ...batch.filter((_, offset) => types[offset] === 'text/x-shellscript'),
    );
  }
  return scripts;
}

function extractFirstShellWord(text) {
  let index = 0;
  let result = '';
  let quote = null;
  let subDepth = 0;
  while (index < text.length) {
    const ch = text[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else result += ch;
      index += 1;
      continue;
    }
    if (ch === '\\' && index + 1 < text.length) {
      result += text[index + 1];
      index += 2;
      continue;
    }
    if (ch === '$' && text[index + 1] === '(') {
      subDepth += 1;
      result += '$(';
      index += 2;
      continue;
    }
    if (ch === ')' && subDepth > 0) {
      subDepth -= 1;
      result += ')';
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"' && subDepth === 0) quote = null;
      else result += ch;
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      index += 1;
      continue;
    }
    if (subDepth === 0 && /[ \t;#&|)]/.test(ch)) break;
    result += ch;
    index += 1;
  }
  return result;
}

function sourcesAnyHelper(content, targetNames) {
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) {
      if (!SHELLCHECK_DIRECTIVE_RE.test(line)) continue;
      SHELLCHECK_SOURCE_RE.lastIndex = 0;
      let directiveMatch;
      while ((directiveMatch = SHELLCHECK_SOURCE_RE.exec(line)) !== null) {
        const target = extractFirstShellWord(directiveMatch[1]);
        if (target && targetNames.has(posix.basename(target))) return true;
      }
      continue;
    }
    SOURCE_COMMAND_RE.lastIndex = 0;
    let match;
    while ((match = SOURCE_COMMAND_RE.exec(line)) !== null) {
      const target = extractFirstShellWord(
        line.slice(match.index + match[0].length),
      );
      if (target && targetNames.has(posix.basename(target))) return true;
    }
  }
  return false;
}

function isSourcedByTrackedShell(changedHelpers, cwd, git) {
  const targetNames = new Set(
    changedHelpers.map((file) => posix.basename(file)),
  );
  const changedSet = new Set(changedHelpers);
  const tracked = git('ls-files', '-z')
    .split('\0')
    .filter(
      (file) =>
        file &&
        !changedSet.has(file) &&
        isShellCandidate(file) &&
        SHELL_PATH_RE.test(file) &&
        isRegularFile(resolve(cwd, file)),
    );
  const entryScripts = new Set(
    tracked.filter((file) => SHELL_EXTENSION_RE.test(file)),
  );
  for (const script of shellScripts(
    tracked.filter((file) => !entryScripts.has(file)),
    cwd,
  )) {
    entryScripts.add(script);
  }
  for (const entry of entryScripts) {
    const content = readFileSync(resolve(cwd, entry), 'utf8');
    if (sourcesAnyHelper(content, targetNames)) return true;
  }
  return false;
}

export async function getLintScope({
  cwd = process.cwd(),
  baseSha = process.env.LINT_BASE_SHA,
} = {}) {
  if (!baseSha) return { full: true, reason: 'LINT_BASE_SHA is not set' };
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  try {
    if (!/^[a-f\d]{40}(?:[a-f\d]{24})?$/i.test(baseSha)) {
      throw new Error('LINT_BASE_SHA must be a full commit SHA');
    }
    const mergeBase = git('merge-base', '--all', baseSha, 'HEAD').trim();
    if (!/^[a-f\d]{40}(?:[a-f\d]{24})?$/i.test(mergeBase)) {
      throw new Error('No unique merge base');
    }
    // Once baseSha is already an ancestor of HEAD (e.g. after the CI trial
    // merge), it is the unique merge-base regardless of deeper shallow grafts,
    // and `git diff` only compares the two trees.
    if (
      mergeBase !== baseSha.toLowerCase() &&
      git('rev-parse', '--is-shallow-repository').trim() === 'true'
    ) {
      const shallow = readFileSync(
        resolve(cwd, git('rev-parse', '--git-path', 'shallow').trim()),
        'utf8',
      )
        .trim()
        .split('\n');
      const aboveBase = new Set(
        git('rev-list', `${mergeBase}..HEAD`, `${mergeBase}..${baseSha}`)
          .trim()
          .split('\n'),
      );
      if (shallow.some((sha) => aboveBase.has(sha))) {
        throw new Error('Shallow history above the merge base');
      }
    }
    // Disabling rename detection includes both paths, so moving a config away
    // still invalidates every file; only the existing destination is linted.
    const changed = git(
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      mergeBase,
      'HEAD',
      '--',
    )
      .split('\0')
      .filter(Boolean);
    if (changed.some(affectsAllFiles)) {
      return {
        full: true,
        reason: 'Lint configuration or dependencies changed',
      };
    }
    const files = changed.filter((file) => isRegularFile(resolve(cwd, file)));
    // Mirror the lane's own exclusions (getLinters().shellcheck in lint.js):
    // the terminal-bench tree is grep-ed out of the full lane, and the stock
    // Gradle wrapper is excluded there instead of carrying a hand-edited
    // directive the wrapper task overwrites on the next version bump. A
    // change to either must not pay for a whole-repository ShellCheck.
    const shellCandidates = changed.filter(isShellCandidate);
    const existing = new Set(files);
    const changedScripts = shellScripts(
      shellCandidates.filter((file) => existing.has(file)),
      cwd,
    );
    const changedScriptSet = new Set(changedScripts);
    // Sourced helpers affect unchanged entry scripts, including deleted
    // helpers. Keep deleted dot-free paths as a fail-safe, and only escalate
    // existing non-shell dot-free files (e.g. an extensionless helper vs a
    // Dockerfile or LICENSE) when a tracked shell script actually sources
    // their basename.
    const unresolvedDotFree = shellCandidates.filter(
      (file) =>
        existing.has(file) &&
        !file.includes('.') &&
        !changedScriptSet.has(file),
    );
    const shellChanged =
      changedScripts.length > 0 ||
      shellCandidates.some(
        (file) =>
          SHELL_EXTENSION_RE.test(file) ||
          (!file.includes('.') && !existing.has(file)),
      ) ||
      (unresolvedDotFree.length > 0 &&
        isSourcedByTrackedShell(unresolvedDotFree, cwd, git));
    return {
      full: false,
      // Must stay a superset of what `lint:ci` lints. Flat-config `--ext` is
      // additive to the config's own `files` scope, so the full lane also
      // lints `.mts`/`.cts` (tracked today: scripts/review-audit-layers.mts);
      // dropping them here would report green without opening the file.
      eslint: files.filter((file) => /\.[cm]?[jt]sx?$/.test(file)),
      prettier: files,
      shellcheck: shellChanged,
      yamllint: files.filter((file) => /\.ya?ml$/.test(file)),
      actionlint: changed.some(
        (file) =>
          file.startsWith('.github/workflows/') ||
          file.startsWith('.github/actions/') ||
          /(?:^|\/)action\.ya?ml$/.test(file),
      ),
    };
  } catch (error) {
    return {
      full: true,
      reason: `Incremental selection unavailable: ${error.message}`,
    };
  }
}
