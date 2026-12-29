#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Diff-only license header check and auto-fixer for newly added source/test files.
 *
 * Enforces the repository's Apache-2.0 Qwen copyright header strictly on newly
 * added files without touching legacy files that predate the check.
 *
 * Usage:
 *   node scripts/check-license-headers.mjs [--fix] [--staged] [--ci] [--base <sha>] [files...]
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/i;
const BASE_REF_CANDIDATES = [
  'refs/remotes/upstream/main^{commit}',
  'refs/remotes/origin/main^{commit}',
  'refs/heads/main^{commit}',
];

export const LICENSE_REQUIRED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
]);

const EXEMPT_PREFIXES = [
  'third_party/',
  'vendor/',
  'external/',
  'packages/sdk-java/',
  'packages/managed-agent-server/',
  'packages/cua-driver/',
  'packages/harness/',
];

const EXEMPT_SEGMENTS = ['/__snapshots__/', '/fixtures/', '/testdata/'];

const QWEN_COPYRIGHT_RE =
  /Copyright\s+(?:\(c\)\s*)?202\d(?:-202\d)?\s+Qwen(?:\s+(?:Team|Code))?\b/i;
const SPDX_APACHE_RE = /SPDX-License-Identifier:\s*Apache-2\.0\b/;
const GOOGLE_COPYRIGHT_RE =
  /Copyright\s+(?:\(c\)\s*)?20\d\d(?:-20\d\d)?\s+Google\s+LLC\b/i;
// Qwen, Google and port-attributed headers returned above, so any remaining
// dated notice (year before or after the holder, ©, (c), 19xx, `-present`,
// comma ranges) is another holder's. Word/whitespace boundaries keep code like
// `copyright2020`, `/(c) 2024/` or `TODO(c) 2024` from matching.
const OTHER_COPYRIGHT_RE =
  /(?:\bcopyright\b|©|(?<![A-Za-z0-9/])\(c\))[^\n]*(?:19|20)\d\d/i;
const THIRD_PARTY_PORT_RE =
  /(?:Portions\s+Copyright|Adapted\s+from|Derived\s+from|Ported\s+from|Origin\s+licen[cs]e|SPDX-FileCopyrightText)/i;

const LEADING_PRAGMA_RE =
  /^(?:\/\/\s*@vitest-environment\b.*|#\s*-\*-\s*coding[:=].*|#\s*coding[:=].*)$/i;

function normalizePosix(filePath) {
  return String(filePath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

export function needsLicenseHeader(filePath) {
  const normalized = normalizePosix(filePath);
  if (!normalized) return false;
  const low = normalized.toLowerCase();
  if (
    low.endsWith('.d.ts') ||
    low.endsWith('.generated.ts') ||
    low.endsWith('.generated.tsx') ||
    low.endsWith('.generated.js') ||
    low.endsWith('.generated.mjs') ||
    low.endsWith('.generated.cjs')
  ) {
    return false;
  }
  const padded = `/${low}`;
  if (EXEMPT_SEGMENTS.some((seg) => padded.includes(seg))) {
    return false;
  }
  if (EXEMPT_PREFIXES.some((prefix) => low.startsWith(prefix))) {
    return false;
  }
  return LICENSE_REQUIRED_EXTENSIONS.has(extname(low));
}

export function checkContent(content) {
  const header = String(content ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .slice(0, 30)
    .join('\n');

  if (THIRD_PARTY_PORT_RE.test(header)) {
    return { ok: true, code: 'third-party-port' };
  }
  const hasQwen = QWEN_COPYRIGHT_RE.test(header);
  const hasGoogle = GOOGLE_COPYRIGHT_RE.test(header);
  const hasSpdx = SPDX_APACHE_RE.test(header);

  if (hasGoogle && !hasQwen) {
    return {
      ok: false,
      code: 'stray-google-copyright',
      fixable: false,
      message:
        'uses Google LLC copyright instead of Qwen Team (preserve original notice only for genuine third-party ports with a port attribution line)',
    };
  }
  if (hasQwen && hasSpdx) {
    return { ok: true, code: 'ok' };
  }
  if (hasQwen && !hasSpdx) {
    return {
      ok: false,
      code: 'missing-spdx',
      fixable: false,
      message:
        'has Qwen copyright line but is missing SPDX-License-Identifier: Apache-2.0',
    };
  }
  if (OTHER_COPYRIGHT_RE.test(header)) {
    return {
      ok: false,
      code: 'other-holder-copyright',
      fixable: false,
      message:
        'carries a copyright notice for another holder (keep it with a `Portions Copyright`/`Adapted from`/`Ported from` port attribution line, or replace it with the Qwen Team header for original code)',
    };
  }
  return {
    ok: false,
    code: 'missing-header',
    fixable: true,
    message: 'missing standard `Copyright 2026 Qwen Team` Apache-2.0 header',
  };
}

export function buildStandardHeader(
  filePath,
  year = new Date().getUTCFullYear(),
  eol = '\n',
) {
  const ext = extname(normalizePosix(filePath).toLowerCase());
  if (ext === '.py') {
    return [
      `# Copyright ${year} Qwen Team`,
      '# SPDX-License-Identifier: Apache-2.0',
      '',
    ].join(eol);
  }
  return [
    '/**',
    ' * @license',
    ` * Copyright ${year} Qwen Team`,
    ' * SPDX-License-Identifier: Apache-2.0',
    ' */',
    '',
  ].join(eol);
}

export function fixContent(
  content,
  filePath,
  year = new Date().getUTCFullYear(),
) {
  const check = checkContent(content);
  if (check.ok || !check.fixable) {
    return { changed: false, content, check };
  }

  const raw = String(content ?? '');
  const hasBom = raw.startsWith('\uFEFF');
  const body = hasBom ? raw.slice(1) : raw;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const header = buildStandardHeader(filePath, year, eol);

  const lines = body.split(/\r?\n/);
  const prefixLines = [];
  let idx = 0;

  // Keep shebang on line 1 when present.
  if (idx < lines.length && lines[idx].startsWith('#!')) {
    prefixLines.push(lines[idx]);
    idx += 1;
  }
  // Keep file-top directives (e.g. `@vitest-environment`, Python coding cookie)
  // directly above the license header.
  while (idx < lines.length && LEADING_PRAGMA_RE.test(lines[idx].trim())) {
    prefixLines.push(lines[idx]);
    idx += 1;
  }
  // Trim redundant blank lines immediately before the remaining body.
  while (idx < lines.length && lines[idx].trim() === '') {
    idx += 1;
  }

  const rest = lines.slice(idx).join(eol);
  const parts = [];
  if (prefixLines.length > 0) {
    parts.push(prefixLines.join(eol));
  }
  parts.push(header.trimEnd());
  if (rest.length > 0) {
    parts.push(rest);
  }

  const updated = `${hasBom ? '\uFEFF' : ''}${parts.join(eol + eol)}${
    rest.length > 0 ? '' : eol
  }`;
  return { changed: true, content: updated, check: checkContent(updated) };
}

function isRegularFile(absPath) {
  try {
    return lstatSync(absPath).isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveDefaultBaseRef(cwd) {
  for (const ref of BASE_REF_CANDIDATES) {
    try {
      const sha = runGit(cwd, ['rev-parse', '--verify', ref]).trim();
      if (SHA_RE.test(sha)) return sha;
    } catch {
      // Try next candidate.
    }
  }
  return '';
}

function resolveAddedFilesFromBase(cwd, baseSha) {
  let diffBase = '';
  try {
    diffBase = runGit(cwd, ['merge-base', baseSha, 'HEAD']).trim();
  } catch {
    // Shallow CI checkouts may have baseSha without full merge-base ancestry.
    try {
      runGit(cwd, ['cat-file', '-e', `${baseSha}^{commit}`]);
    } catch {
      throw new Error(
        `Unable to resolve added-file license header base ${baseSha}: merge-base with HEAD failed and the commit is not available locally (fetch the base commit and retry)`,
      );
    }
    diffBase = baseSha;
  }
  return runGit(cwd, [
    'diff',
    '--diff-filter=A',
    '--name-only',
    '--no-renames',
    '-z',
    diffBase,
    'HEAD',
    '--',
  ])
    .split('\0')
    .filter(Boolean);
}

function resolveStagedAddedFiles(cwd) {
  return runGit(cwd, [
    'diff',
    '--cached',
    '--diff-filter=A',
    '--name-only',
    '--no-renames',
    '-z',
    '--',
  ])
    .split('\0')
    .filter(Boolean);
}

function resolveWorkingTreeNewFiles(cwd) {
  // `-uall`: otherwise a new untracked directory collapses to `?? dir/`.
  const out = runGit(cwd, ['status', '--porcelain', '-uall', '-z']);
  const files = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (status.startsWith('R') || status.startsWith('C')) {
      i += 1; // Skip original path in -z rename/copy records.
      continue;
    }
    if (status === '??' || status[0] === 'A' || status[1] === 'A') {
      files.push(path);
    }
  }
  return files;
}

export function collectTargetFiles({
  cwd = process.cwd(),
  files = [],
  staged = false,
  baseSha = '',
  ci = false,
} = {}) {
  if (files.length > 0) {
    return {
      skipped: false,
      files: [...new Set(files.map(normalizePosix))].filter(
        (file) => needsLicenseHeader(file) && isRegularFile(resolve(cwd, file)),
      ),
    };
  }

  if (staged) {
    const stagedAdded = resolveStagedAddedFiles(cwd);
    return {
      skipped: false,
      files: [...new Set(stagedAdded.map(normalizePosix))].filter(
        (file) => needsLicenseHeader(file) && isRegularFile(resolve(cwd, file)),
      ),
    };
  }

  const explicitBase = String(
    baseSha || process.env.LINT_BASE_SHA || process.env.BASE_SHA || '',
  ).trim();

  if (explicitBase) {
    if (!SHA_RE.test(explicitBase)) {
      throw new Error(
        `Invalid base SHA for added-file license header check: ${JSON.stringify(explicitBase)}`,
      );
    }
    const added = resolveAddedFilesFromBase(cwd, explicitBase);
    return {
      skipped: false,
      files: [...new Set(added.map(normalizePosix))].filter(
        (file) => needsLicenseHeader(file) && isRegularFile(resolve(cwd, file)),
      ),
    };
  }

  if (ci) {
    return {
      skipped: true,
      reason: 'no base SHA configured',
      files: [],
    };
  }

  const defaultBase = resolveDefaultBaseRef(cwd);
  const combined = new Set();
  if (defaultBase) {
    for (const file of resolveAddedFilesFromBase(cwd, defaultBase)) {
      combined.add(normalizePosix(file));
    }
  }
  for (const file of resolveWorkingTreeNewFiles(cwd)) {
    combined.add(normalizePosix(file));
  }
  return {
    skipped: false,
    files: [...combined].filter(
      (file) => needsLicenseHeader(file) && isRegularFile(resolve(cwd, file)),
    ),
  };
}

export function checkLicenseHeaders({
  cwd = process.cwd(),
  files = [],
  staged = false,
  baseSha = '',
  ci = false,
  fix = false,
  year = new Date().getUTCFullYear(),
} = {}) {
  const selection = collectTargetFiles({ cwd, files, staged, baseSha, ci });
  if (selection.skipped) {
    return {
      ok: true,
      skipped: true,
      reason: selection.reason,
      checked: [],
      fixed: [],
      violations: [],
    };
  }

  const fixed = [];
  const violations = [];

  for (const relPath of selection.files) {
    const absPath = resolve(cwd, relPath);
    const original = readFileSync(absPath, 'utf8');
    if (fix) {
      const result = fixContent(original, relPath, year);
      if (result.changed) {
        writeFileSync(absPath, result.content, 'utf8');
        fixed.push(relPath);
        continue;
      }
      if (!result.check.ok) {
        violations.push({ file: relPath, ...result.check });
      }
      continue;
    }
    const check = checkContent(original);
    if (!check.ok) {
      violations.push({ file: relPath, ...check });
    }
  }

  return {
    ok: violations.length === 0,
    skipped: false,
    checked: selection.files,
    fixed,
    violations,
  };
}

export function runLicenseHeaderCheck(options = {}) {
  const result = checkLicenseHeaders(options);
  if (result.skipped) {
    console.log(`Skipping added-file license header check: ${result.reason}.`);
    return result;
  }
  if (result.fixed.length > 0) {
    console.log(
      `Added standard Qwen Team Apache-2.0 header to ${result.fixed.length} file(s):`,
    );
    for (const file of result.fixed) {
      console.log(`  + ${file}`);
    }
  }
  if (!result.ok) {
    console.error(
      `\nLicense header check failed for ${result.violations.length} newly added file(s):`,
    );
    for (const item of result.violations) {
      console.error(`  - ${item.file}: ${item.message}`);
    }
    if (result.violations.some((item) => item.fixable)) {
      console.error(
        '\nRun `npm run fix:license-headers` to insert the standard Qwen Team Apache-2.0 header.',
      );
    }
    const error = new Error(
      `License header check failed for ${result.violations.length} file(s).`,
    );
    error.code = 'LICENSE_HEADER_CHECK_FAILED';
    throw error;
  }
  if (result.checked.length === 0) {
    console.log(
      'License header check passed: no newly added source/test files.',
    );
  } else {
    console.log(
      `License header check passed (${result.checked.length} newly added file(s) verified).`,
    );
  }
  return result;
}

function parseArgs(argv) {
  const options = {
    fix: false,
    staged: false,
    ci: false,
    baseSha: '',
    files: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fix') options.fix = true;
    else if (arg === '--staged') options.staged = true;
    else if (arg === '--ci') options.ci = true;
    else if (arg === '--base') {
      options.baseSha = argv[i + 1] ?? '';
      i += 1;
    } else if (arg.startsWith('--base=')) {
      options.baseSha = arg.slice('--base='.length);
    } else if (arg === '--') {
      options.files.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.files.push(arg);
    }
  }
  return options;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    runLicenseHeaderCheck(parseArgs(process.argv.slice(2)));
  } catch (error) {
    if (error?.code !== 'LICENSE_HEADER_CHECK_FAILED') {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exitCode = 1;
  }
}
