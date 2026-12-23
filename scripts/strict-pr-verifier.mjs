#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Trusted local Strict PR verifier for qwen-code.
 *
 * Install a copy outside any PR checkout/workspace and pass it to:
 *   qwen serve --strict-verifier /absolute/path/to/qwen-code-strict-verifier.mjs
 *
 * Contract:
 *   argv[2]: JSON { prKey, headSha, checkout, baseRefName?, headRefName? }
 *   stdout:  one JSON object matching RealVerificationReport
 *   stderr:  human diagnostics only (never consumed as report)
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const SHA_RE = /^[0-9a-f]{40,64}$/i;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]+$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const SOURCE_CODE_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const DOC_EXT_RE = /\.(?:md|mdx|txt|png|svg|jpg|jpeg|webp|gif)$/i;
const ROOT_DOC_FILES = new Set([
  'README.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'LICENSE',
  'AGENTS.md',
  'CLAUDE.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
]);

// Moved to the serve package while their tests stayed in the CLI, whose suites
// load them through the re-exports at their old paths.
const SERVE_MODULES_TESTED_IN_CLI = new Set([
  'commands/autofix-pr/fix.ts',
  'commands/autofix-pr/refusal.ts',
  'commands/autofix-pr/schedule.ts',
  'commands/channel/channel-cwd.ts',
  'commands/channel/channel-registry.ts',
  'commands/channel/config-utils.ts',
  'commands/channel/daemon-worker.ts',
  'commands/channel/loop-runtime.ts',
  'commands/channel/memory-intent-classifier.ts',
  'commands/channel/observed-contact-store.ts',
  'commands/channel/proxy.ts',
  'commands/channel/runtime.ts',
  'config/config.ts',
  'services/web-shell-brand.ts',
]);
// The autofix modules moved from packages/cli/src/commands/autofix-pr, with
// their tests.
const MOVED_AUTOFIX_RE =
  /^packages\/serve\/src\/support\/commands\/autofix-pr\/(?:activity|cleanup|fix|refusal|schedule|state|status|watch-profile|worktree)(?:\.[\w-]+)*\.ts$/;

// Topological order for rebuilding affected workspace packages before probes.
const PACKAGE_BUILD_ORDER = [
  'packages/settings',
  'packages/sdk-protocol',
  'packages/core',
  'packages/sdk-typescript',
  'packages/serve',
  'packages/acp-bridge',
  'packages/web-shell',
  'packages/web-templates',
  'packages/cli',
];

const MAX_TARGETED_TESTS_PER_PKG = 20;
const MAX_MUTANTS = 2;
const MAX_MUTATION_PROBES = 6;
const DAEMON_BOOT_WAIT_MS = 120_000;
const GIT_NULL_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';

function logStep(message) {
  process.stderr.write(`[strict-verifier] ${message}\n`);
}

function stripAnsi(text) {
  return String(text ?? '').replace(
    // eslint-disable-next-line no-control-regex
    /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g,
    '',
  );
}

function compactText(text, max = 110) {
  const cleaned = stripAnsi(text).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

function runGit(checkout, args) {
  return execFileSync('git', ['-C', checkout, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(checkout, args) {
  try {
    return runGit(checkout, args).trim();
  } catch {
    return null;
  }
}

function tryGitRaw(checkout, args) {
  try {
    return runGit(checkout, args);
  } catch {
    return null;
  }
}

export function isNonExecutableDocFile(relPath) {
  if (ROOT_DOC_FILES.has(relPath)) return true;
  if (relPath.startsWith('.github/ISSUE_TEMPLATE/')) return true;
  if (relPath.startsWith('docs/') && DOC_EXT_RE.test(relPath)) return true;
  return false;
}

export function parseVitestSummary(output) {
  const plain = stripAnsi(output);
  const testLine = [...plain.matchAll(/^\s*Tests\s+(.+)$/gm)].at(-1)?.[1] ?? '';
  const fileLine =
    [...plain.matchAll(/^\s*Test Files\s+(.+)$/gm)].at(-1)?.[1] ?? '';
  const errorLine = [
    ...plain.matchAll(/^\s*Errors\s+(\d+)\s+errors?\s*$/gm),
  ].at(-1);
  const passed = Number(testLine.match(/(\d+)\s+passed/)?.[1] ?? 0);
  const failed = Number(testLine.match(/(\d+)\s+failed/)?.[1] ?? 0);
  const skipped = Number(testLine.match(/(\d+)\s+skipped/)?.[1] ?? 0);
  const failedFiles = Number(fileLine.match(/(\d+)\s+failed/)?.[1] ?? 0);
  const errors = Number(errorLine?.[1] ?? 0);
  return {
    passed,
    failed,
    skipped,
    failedFiles,
    errors,
    summaryLine: testLine.trim(),
  };
}

function overlayRunCompleted(run) {
  if (run.timedOut || run.code < 0) return false;
  const { errors, failedFiles } = parseVitestSummary(run.output);
  return (
    errors === 0 &&
    (run.code === 0 ||
      (failedFiles > 0 &&
        !/^Error: (?:Hook|Test) timed out in /m.test(stripAnsi(run.output))))
  );
}

function isTestPath(relPath) {
  return (
    TEST_FILE_RE.test(relPath) ||
    relPath.includes('/__tests__/') ||
    relPath.includes('/e2e/')
  );
}

function resolvePackageRoot(checkout, relPath) {
  if (relPath.startsWith('scripts/')) {
    return { pkgRel: 'scripts', pkgDir: checkout, isScripts: true };
  }
  const parts = relPath.split('/');
  const candidates = [];
  if (
    parts[0] === 'packages' &&
    (parts[1] === 'channels' || parts[1] === 'harness') &&
    parts.length >= 3
  ) {
    candidates.push(parts.slice(0, 3).join('/'));
  } else if (
    (parts[0] === 'packages' || parts[0] === 'integrations') &&
    parts.length >= 2
  ) {
    candidates.push(parts.slice(0, 2).join('/'));
  }
  for (const pkgRel of candidates) {
    const pkgDir = join(checkout, pkgRel);
    if (existsSync(join(pkgDir, 'package.json'))) {
      return { pkgRel, pkgDir, isScripts: false };
    }
  }
  return null;
}

function findVitestConfig(pkgDir, isScripts) {
  if (isScripts) {
    const cfg = join(pkgDir, 'scripts', 'tests', 'vitest.config.ts');
    return existsSync(cfg) ? cfg : null;
  }
  for (const name of [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.js',
    'vitest.config.mjs',
  ]) {
    const cfg = join(pkgDir, name);
    if (existsSync(cfg)) return cfg;
  }
  return null;
}

/** The old CLI path of a moved module whose tests stayed there. */
function cliPathForTests(relPath) {
  const dir = 'packages/serve/src/support/';
  if (!relPath.startsWith(dir)) return null;
  const file = relPath.slice(dir.length);
  return SERVE_MODULES_TESTED_IN_CLI.has(file)
    ? `packages/cli/src/${file}`
    : null;
}

function discoverCollocatedTests(
  checkout,
  relPath,
  pkgInfo,
  { includeTopicSplits = false } = {},
) {
  const found = [];
  if (pkgInfo.isScripts) {
    const stem = basename(relPath, extname(relPath));
    for (const ext of ['.test.js', '.test.ts', '.test.mjs']) {
      const candidate = `scripts/tests/${stem}${ext}`;
      if (existsSync(join(checkout, candidate))) found.push(candidate);
    }
    return found;
  }
  const absPath = join(checkout, cliPathForTests(relPath) ?? relPath);
  const dir = dirname(absPath);
  if (!existsSync(dir)) return found;
  const stem = basename(relPath, extname(relPath));
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!TEST_FILE_RE.test(entry)) continue;
    const isDirect =
      entry === `${stem}.test.ts` ||
      entry === `${stem}.test.tsx` ||
      entry === `${stem}.test.js` ||
      entry === `${stem}.spec.ts` ||
      entry === `${stem}.spec.tsx`;
    const isTopicSplit = includeTopicSplits && entry.startsWith(`${stem}.`);
    if (isDirect || isTopicSplit) {
      const candidateRel = relative(checkout, join(dir, entry))
        .split(sep)
        .join('/');
      if (!candidateRel.includes('/e2e/')) {
        found.push(candidateRel);
      }
    }
  }
  return found;
}

export function classifyChangedFiles(checkout, changedFiles) {
  const nonDocFiles = changedFiles.filter((f) => !isNonExecutableDocFile(f));
  const byPackage = new Map();
  const changedJsScripts = [];
  let touchesManagedJava = false;
  let touchesServeRuntime = false;
  let touchesAutofixCli = false;
  let touchesCliOrCore = false;
  let touchesWebShell = false;

  for (const relPath of changedFiles) {
    if (relPath.startsWith('packages/managed-agent-server/')) {
      touchesManagedJava = true;
    }
    if (
      (relPath.startsWith('packages/serve/src/') &&
        !relPath.startsWith('packages/serve/src/support/')) ||
      relPath.startsWith('packages/serve/src/support/serve/stat-cache-utils') ||
      relPath === 'packages/cli/src/commands/serve.ts'
    ) {
      touchesServeRuntime = true;
    }
    if (
      relPath.startsWith('packages/cli/src/commands/autofix-pr/') ||
      MOVED_AUTOFIX_RE.test(relPath)
    ) {
      touchesAutofixCli = true;
    }
    if (
      relPath.startsWith('packages/cli/src/') ||
      relPath.startsWith('packages/core/src/') ||
      relPath.startsWith('packages/settings/src/') ||
      relPath.startsWith('packages/serve/src/')
    ) {
      touchesCliOrCore = true;
    }
    if (relPath.startsWith('packages/web-shell/')) {
      touchesWebShell = true;
    }
    if (
      relPath.startsWith('scripts/') &&
      !relPath.startsWith('scripts/tests/') &&
      /\.(?:js|mjs|cjs)$/.test(relPath) &&
      existsSync(join(checkout, relPath))
    ) {
      changedJsScripts.push(relPath);
    }

    const pkgInfo = resolvePackageRoot(
      checkout,
      cliPathForTests(relPath) ?? relPath,
    );
    if (!pkgInfo) continue;
    let bucket = byPackage.get(pkgInfo.pkgRel);
    if (!bucket) {
      bucket = {
        ...pkgInfo,
        vitestConfig: findVitestConfig(pkgInfo.pkgDir, pkgInfo.isScripts),
        prodFiles: new Set(),
        // Changed elsewhere and loaded by this package's tests: substituted in
        // the base comparison only, mutated by the package that owns them.
        abOnlyFiles: new Set(),
        changedTests: new Set(),
        collocatedTests: new Set(),
      };
      byPackage.set(pkgInfo.pkgRel, bucket);
    }

    if (isTestPath(relPath)) {
      if (
        !relPath.includes('/e2e/') &&
        TEST_FILE_RE.test(relPath) &&
        existsSync(join(checkout, relPath))
      ) {
        bucket.changedTests.add(relPath);
      }
    } else if (SOURCE_CODE_RE.test(relPath)) {
      bucket.prodFiles.add(relPath);
      for (const t of discoverCollocatedTests(checkout, relPath, pkgInfo)) {
        bucket.collocatedTests.add(t);
      }
    }
  }

  // A module tested in the CLI and the serve files changed with it compare
  // against their base versions together in both packages' suites.
  const cliBucket = byPackage.get('packages/cli');
  const serveBucket = byPackage.get('packages/serve');
  const remapped = [...(cliBucket?.prodFiles ?? [])].filter((relPath) =>
    cliPathForTests(relPath),
  );
  if (serveBucket && remapped.length > 0) {
    for (const relPath of remapped) serveBucket.abOnlyFiles.add(relPath);
    for (const relPath of serveBucket.prodFiles) {
      cliBucket.abOnlyFiles.add(relPath);
    }
  }

  return {
    allDocsOnly: changedFiles.length > 0 && nonDocFiles.length === 0,
    nonDocFiles,
    byPackage,
    changedJsScripts,
    touchesManagedJava,
    touchesServeRuntime,
    touchesAutofixCli,
    touchesCliOrCore,
    touchesWebShell,
  };
}

function checkBilingualDesignDocs(checkout, changedFiles) {
  const missing = [];
  for (const relPath of changedFiles) {
    if (
      !relPath.startsWith('docs/design/') ||
      !relPath.endsWith('.md') ||
      basename(relPath) === 'README.md'
    ) {
      continue;
    }
    if (!existsSync(join(checkout, relPath))) continue;
    const sibling = relPath.endsWith('.zh-CN.md')
      ? relPath.slice(0, -'.zh-CN.md'.length) + '.md'
      : relPath.slice(0, -'.md'.length) + '.zh-CN.md';
    if (!existsSync(join(checkout, sibling))) {
      missing.push(sibling);
    }
  }
  return missing;
}

const MUTATION_RULES = [
  {
    label: 'strict true->false',
    match: /===\s*true\b/,
    replace: (line) => line.replace(/===\s*true\b/, '=== false'),
  },
  {
    label: 'strict false->true',
    match: /===\s*false\b/,
    replace: (line) => line.replace(/===\s*false\b/, '=== true'),
  },
  {
    label: 'inequality !==->===',
    match: /!==\s*true\b/,
    replace: (line) => line.replace(/!==\s*true\b/, '=== true'),
  },
  {
    label: 'return true->false',
    match: /\breturn\s+true\s*;/,
    replace: (line) => line.replace(/\breturn\s+true\s*;/, 'return false;'),
  },
  {
    label: 'return false->true',
    match: /\breturn\s+false\s*;/,
    replace: (line) => line.replace(/\breturn\s+false\s*;/, 'return true;'),
  },
  {
    label: 'threshold >=2->>=1',
    match: />=\s*2\b/,
    replace: (line) => line.replace(/>=\s*2\b/, '>= 1'),
  },
  {
    label: 'Math.max(2->1)',
    match: /Math\.max\(\s*2\s*,/,
    replace: (line) => line.replace(/Math\.max\(\s*2\s*,/, 'Math.max(1,'),
  },
  {
    label: 'branch !==->===',
    match: /^\s*(?:if\s*\(|return\b).+!==/,
    replace: (line) => line.replace('!==', '==='),
  },
  {
    label: 'branch ===->!==',
    match: /^\s*(?:if\s*\(|return\b).+===/,
    replace: (line) => line.replace('===', '!=='),
  },
  {
    label: 'guard &&->||',
    match: /^\s*(?:if\s*\(|return\b).+&&/,
    replace: (line) => line.replace('&&', '||'),
  },
];

function isSkippableMutationLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('import ') ||
    trimmed.startsWith('export type ') ||
    trimmed.startsWith('type ') ||
    trimmed.startsWith('interface ') ||
    trimmed.startsWith('readonly ')
  ) {
    return true;
  }
  return false;
}

export function extractMutationCandidates(
  checkout,
  baseSha,
  headSha,
  relFiles,
) {
  const byFile = [];
  for (const relPath of relFiles) {
    const absPath = join(checkout, relPath);
    if (!existsSync(absPath)) continue;
    let diff;
    try {
      diff = runGit(checkout, [
        'diff',
        '-U0',
        `${baseSha}..${headSha}`,
        '--',
        relPath,
      ]);
    } catch {
      continue;
    }
    const fileCandidates = [];
    let currentLine = 0;
    for (const raw of diff.split('\n')) {
      const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        currentLine = Number(hunk[1]);
        continue;
      }
      if (raw.startsWith('+++') || raw.startsWith('---')) continue;
      if (raw.startsWith('+')) {
        const line = raw.slice(1);
        const lineNumber = currentLine++;
        if (isSkippableMutationLine(line)) continue;
        for (const rule of MUTATION_RULES) {
          if (!rule.match.test(line)) continue;
          const mutated = rule.replace(line);
          if (mutated !== line) {
            fileCandidates.push({
              absPath: realpathSync(absPath),
              relPath,
              lineNumber,
              before: line,
              after: mutated,
              label: `${basename(relPath)}:${lineNumber} (${rule.label})`,
            });
            break;
          }
        }
      }
    }
    if (fileCandidates.length > 0) byFile.push(fileCandidates);
  }
  // Round-robin across files so mutation probes cover multiple changed modules.
  const interleaved = [];
  let round = 0;
  while (true) {
    let added = false;
    for (const list of byFile) {
      if (round < list.length) {
        interleaved.push(list[round]);
        added = true;
      }
    }
    if (!added) break;
    round += 1;
  }
  return interleaved;
}

const activeChildGroups = new Set();

function killChildGroup(child, sig) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Process group already exited.
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Already exited.
  }
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    for (const child of activeChildGroups) {
      killChildGroup(child, 'SIGKILL');
    }
    process.exit(143);
  });
}

function spawnCapture(cmd, args, opts = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildGroups.add(child);
    const chunks = [];
    let bytes = 0;
    const cap = 512 * 1024;
    const collect = (chunk) => {
      if (bytes >= cap) return;
      chunks.push(chunk);
      bytes += chunk.length;
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let timer;
    let killTimer;
    let timedOut = false;
    const cleanup = () => {
      activeChildGroups.delete(child);
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killChildGroup(child, 'SIGTERM');
        killTimer = setTimeout(() => {
          killChildGroup(child, 'SIGKILL');
        }, 3000);
        killTimer.unref?.();
      }, opts.timeoutMs);
      timer.unref?.();
    }
    child.on('error', (err) => {
      cleanup();
      resolvePromise({ code: -1, timedOut, output: err.message });
    });
    child.on('close', (code) => {
      if (timedOut) {
        killChildGroup(child, 'SIGKILL');
      }
      cleanup();
      resolvePromise({
        code: code ?? -1,
        timedOut,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

function findVitestBin(checkout, pkgDir) {
  for (const candidate of [
    join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs'),
    join(checkout, 'node_modules', 'vitest', 'vitest.mjs'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function createScratchEnv() {
  const root = mkdtempSync(join(tmpdir(), 'strict-verifier-env-'));
  const home = join(root, 'home');
  const appData = join(root, 'appdata');
  const localAppData = join(root, 'local-appdata');
  const xdgConfig = join(root, 'xdg-config');
  const xdgData = join(root, 'xdg-data');
  const xdgCache = join(root, 'xdg-cache');
  const xdgState = join(root, 'xdg-state');
  const qwenHome = join(root, '.qwen');
  const npmCache = join(root, 'npm-cache');
  const tmp = join(root, 'tmp');
  for (const dir of [
    home,
    appData,
    localAppData,
    xdgConfig,
    xdgData,
    xdgCache,
    xdgState,
    qwenHome,
    npmCache,
    tmp,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  return {
    root,
    env: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_CACHE_HOME: xdgCache,
      XDG_STATE_HOME: xdgState,
      QWEN_HOME: qwenHome,
      npm_config_cache: npmCache,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
    },
  };
}

async function withScratchEnv(fn) {
  const scratch = createScratchEnv();
  try {
    return await fn(scratch.env);
  } finally {
    rmSync(scratch.root, { recursive: true, force: true });
  }
}

export function buildPackageEnv(pkgRel, scratchEnv, baseEnv = process.env) {
  if (!scratchEnv?.HOME) {
    throw new Error('Scratch HOME is required for package commands.');
  }
  const env = {
    ...baseEnv,
    ...scratchEnv,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
    QWEN_SKIP_NOTICE_GENERATION: '1',
    NO_COLOR: '1',
    CI: '1',
  };
  const opts = [];
  if (pkgRel === 'packages/web-shell') {
    opts.push('--no-experimental-webstorage');
  }
  if (pkgRel === 'packages/cli' || pkgRel === 'packages/serve') {
    opts.push('--max-old-space-size=6144');
  }
  if (opts.length > 0) {
    env.NODE_OPTIONS = opts.join(' ');
  }
  return env;
}

function pickPackageTests(bucket) {
  const changed = [...bucket.changedTests].sort();
  const extraCap = changed.length >= 4 ? 0 : changed.length > 0 ? 2 : 12;
  const extra = [...bucket.collocatedTests]
    .filter((t) => !bucket.changedTests.has(t))
    .sort()
    .slice(0, extraCap);
  return [...changed, ...extra].slice(0, MAX_TARGETED_TESTS_PER_PKG);
}

function testArgsForPackage(checkout, bucket, testRelPaths) {
  if (bucket.isScripts) return testRelPaths;
  return testRelPaths.map((rel) =>
    relative(bucket.pkgDir, join(checkout, rel)).split(sep).join('/'),
  );
}

async function runVitestOverlay({
  checkout,
  bucket,
  testRelPaths,
  vitestBin,
  mode,
  substitutions,
  mutation,
  timeoutMs = 120_000,
}) {
  const tmpDir = mkdtempSync(join(tmpdir(), `strict-${mode}-`));
  const witnessPath = join(tmpDir, 'witness.json');
  const dataPath = join(tmpDir, 'overlay-data.json');
  const configPath = join(tmpDir, 'vitest.overlay.mts');
  try {
    writeFileSync(
      dataPath,
      JSON.stringify({ mode, substitutions, mutation }),
      'utf8',
    );
    writeFileSync(witnessPath, JSON.stringify({ intercepted: [] }), 'utf8');

    // Use a filesystem path (not a file:// URL) so Vite's config bundler
    // bundles the package vitest.config.ts and resolves TS `.js` specifiers.
    const baseConfigPath = bucket.vitestConfig.replace(/\\/g, '/');
    const pkgDirJson = JSON.stringify(bucket.pkgDir);
    const cacheDirJson = JSON.stringify(join(tmpDir, 'vite-cache'));
    const configSource = `
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import baseExport from ${JSON.stringify(baseConfigPath)};

const data = JSON.parse(readFileSync(${JSON.stringify(dataPath)}, 'utf8'));
const witnessPath = ${JSON.stringify(witnessPath)};
const intercepted = new Set<string>();

function record(file: string) {
  intercepted.add(file);
  writeFileSync(witnessPath, JSON.stringify({ intercepted: [...intercepted] }));
}

function canonical(id: string): string {
  const clean = id.split('?')[0] ?? id;
  try {
    return realpathSync(clean);
  } catch {
    return clean;
  }
}

const overlayPlugin = {
  name: 'strict-verifier-overlay',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    const file = canonical(id);
    if (data.mode === 'ab' && data.substitutions && Object.prototype.hasOwnProperty.call(data.substitutions, file)) {
      record(file);
      const baseCode = data.substitutions[file];
      if (baseCode === null) {
        return { code: 'throw new Error("STRICT_BASE_MISSING: ' + file.replace(/\\\\/g, '/') + '");', map: null };
      }
      return { code: baseCode, map: null };
    }
    if (data.mode === 'mutate' && data.mutation && file === data.mutation.absPath) {
      const lines = code.split('\\n');
      const idx = data.mutation.lineNumber - 1;
      if (idx >= 0 && idx < lines.length && lines[idx] === data.mutation.before) {
        lines[idx] = data.mutation.after;
        record(file);
        return { code: lines.join('\\n'), map: null };
      }
    }
    return null;
  },
};

const resolved = typeof baseExport === 'function'
  ? await baseExport({ mode: 'test', command: 'serve' })
  : baseExport;

const pkgDir = ${pkgDirJson};
const resolvedRoot = resolved?.root ? resolve(pkgDir, resolved.root) : pkgDir;

export default {
  ...resolved,
  root: resolvedRoot,
  cacheDir: ${cacheDirJson},
  plugins: [overlayPlugin, ...(resolved?.plugins ?? [])],
  test: {
    ...(resolved?.test ?? {}),
    reporters: ['default'],
    outputFile: undefined,
  },
};
`;
    writeFileSync(configPath, configSource, 'utf8');

    const testArgs = testArgsForPackage(checkout, bucket, testRelPaths);
    const args = [
      vitestBin,
      'run',
      '--no-coverage',
      '--maxWorkers=2',
      '--minWorkers=1',
      '--config',
      configPath,
      ...testArgs,
    ];
    const run = await withScratchEnv((scratchEnv) =>
      spawnCapture(process.execPath, args, {
        cwd: bucket.pkgDir,
        env: buildPackageEnv(bucket.pkgRel, scratchEnv),
        timeoutMs,
      }),
    );
    let witness = { intercepted: [] };
    try {
      witness = JSON.parse(readFileSync(witnessPath, 'utf8'));
    } catch {
      // ignore
    }
    return { ...run, intercepted: witness.intercepted ?? [] };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function allocateLoopbackPort() {
  const srv = createServer();
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise((res) => srv.close(res));
  return port;
}

async function runIsolatedDaemonProbe(checkout) {
  const entry = join(checkout, 'packages', 'cli', 'dist', 'index.js');
  if (!existsSync(entry)) {
    return {
      ok: false,
      reason: 'packages/cli/dist/index.js missing after build',
    };
  }
  const probeRoot = mkdtempSync(join(tmpdir(), 'strict-daemon-probe-'));
  const qwenHome = join(probeRoot, '.qwen');
  const workCwd = join(probeRoot, 'ws');
  mkdirSync(qwenHome, { recursive: true });
  mkdirSync(workCwd, { recursive: true });
  writeFileSync(
    join(qwenHome, 'settings.json'),
    JSON.stringify({
      serve: {
        autofixPr: {
          centralDriver: true,
          audit: { enabled: true, maxAuditRounds: 8 },
        },
      },
    }),
  );

  const port = await allocateLoopbackPort();
  const token = randomBytes(24).toString('hex');
  const child = spawn(
    process.execPath,
    [entry, 'serve', '--port', String(port), '--no-web', '--require-auth'],
    {
      cwd: workCwd,
      env: {
        HOME: probeRoot,
        QWEN_HOME: qwenHome,
        QWEN_RUNTIME_DIR: join(probeRoot, 'rt'),
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        QWEN_SERVER_TOKEN: token,
        QWEN_SERVE_NO_PERSISTENT_REGISTRATION: '1',
        NO_COLOR: '1',
      },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  activeChildGroups.add(child);

  let stderrTail = '';
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600);
  });

  try {
    const deadline = Date.now() + DAEMON_BOOT_WAIT_MS;
    let healthOk = false;
    let fleetBody = null;
    while (Date.now() < deadline && child.exitCode === null) {
      await delay(400);
      try {
        if (!healthOk) {
          const h = await fetch(`http://127.0.0.1:${port}/health`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
          });
          if (h.status === 200) healthOk = true;
        }
        if (healthOk) {
          const r = await fetch(`http://127.0.0.1:${port}/autofix-pr/fleet`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
          });
          if (r.status === 200) {
            const parsed = await r.json();
            if (parsed?.v === 1 && parsed?.centralDriverEnabled === true) {
              fleetBody = parsed;
              break;
            }
          }
        }
      } catch {
        // Still booting.
      }
    }
    if (!healthOk || !fleetBody) {
      return {
        ok: false,
        timedOut: child.exitCode === null,
        reason: `Isolated daemon probe ${child.exitCode === null ? 'timed out' : `exited ${child.exitCode}`}: ${compactText(stderrTail.replaceAll(token, '[redacted]'), 80)}`,
      };
    }
    return {
      ok: true,
      summary:
        'isolated daemon /health=200 /autofix-pr/fleet=200' +
        (fleetBody.strictSupported === true ? ' strictSupported=true' : ''),
    };
  } finally {
    if (child.exitCode === null) {
      await new Promise((res) => {
        child.once('exit', res);
        killChildGroup(child, 'SIGTERM');
        setTimeout(() => {
          killChildGroup(child, 'SIGKILL');
        }, 4000).unref?.();
      });
    }
    activeChildGroups.delete(child);
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

async function runIsolatedCliProbe(checkout, touchesAutofixCli) {
  const entry = join(checkout, 'packages', 'cli', 'dist', 'index.js');
  if (!existsSync(entry)) {
    return {
      ok: false,
      reason: 'packages/cli/dist/index.js missing after build',
    };
  }
  const probeRoot = mkdtempSync(join(tmpdir(), 'strict-cli-probe-'));
  try {
    const args = touchesAutofixCli
      ? [entry, 'autofix-pr', 'prepare', '--help']
      : [entry, '--version'];
    const res = await spawnCapture(process.execPath, args, {
      cwd: probeRoot,
      env: {
        HOME: probeRoot,
        QWEN_HOME: join(probeRoot, '.qwen'),
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        NO_COLOR: '1',
      },
      timeoutMs: 30_000,
    });
    if (res.code !== 0 || !res.output.trim()) {
      return {
        ok: false,
        reason: `Isolated CLI probe exited ${res.code}: ${compactText(res.output, 80)}`,
      };
    }
    if (touchesAutofixCli && !res.output.includes('--strict')) {
      return {
        ok: false,
        reason: 'Isolated CLI autofix-pr prepare --help missing --strict flag',
      };
    }
    return {
      ok: true,
      summary: touchesAutofixCli
        ? 'isolated CLI autofix-pr prepare --help verified --strict'
        : `isolated CLI --version=${compactText(res.output, 32)}`,
    };
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

function resolveMergeBase(checkout, headSha, baseRefName) {
  const candidates = [];
  if (
    typeof baseRefName === 'string' &&
    SAFE_REF_RE.test(baseRefName) &&
    !baseRefName.startsWith('-') &&
    !baseRefName.includes('..')
  ) {
    candidates.push(
      `refs/remotes/origin/${baseRefName}`,
      `origin/${baseRefName}`,
      `refs/heads/${baseRefName}`,
    );
  }
  candidates.push('refs/remotes/origin/main', 'origin/main', 'refs/heads/main');

  for (const ref of candidates) {
    const mb = tryGit(checkout, ['merge-base', ref, headSha]);
    if (!mb || !SHA_RE.test(mb)) continue;
    if (mb.toLowerCase() !== headSha.toLowerCase()) {
      return { baseSha: mb, baseRef: ref };
    }
  }
  return null;
}

export async function verifyCheckout(input) {
  const prKey = typeof input?.prKey === 'string' ? input.prKey : '';
  const headSha =
    typeof input?.headSha === 'string' ? input.headSha.trim() : '';
  const checkout =
    typeof input?.checkout === 'string' ? input.checkout.trim() : '';
  const baseRefName =
    typeof input?.baseRefName === 'string'
      ? input.baseRefName.trim()
      : undefined;

  const reply = (status, extra) => ({
    prKey,
    headSha,
    status,
    ...extra,
  });

  if (!prKey || !SHA_RE.test(headSha) || !checkout || !existsSync(checkout)) {
    return reply('blocked', {
      evidence: 'Invalid verification request or missing checkout directory.',
    });
  }

  let stat;
  try {
    stat = statSync(checkout);
  } catch {
    return reply('blocked', {
      evidence: 'Cannot stat checkout directory.',
    });
  }
  if (!stat.isDirectory()) {
    return reply('blocked', {
      evidence: 'Checkout path is not a directory.',
    });
  }

  const actualHead = tryGit(checkout, ['rev-parse', 'HEAD']);
  if (!actualHead || actualHead.toLowerCase() !== headSha.toLowerCase()) {
    return reply('blocked', {
      evidence: `Checkout HEAD ${actualHead?.slice(0, 12) ?? 'unknown'} does not match target ${headSha.slice(0, 12)}.`,
    });
  }

  const unmerged = tryGit(checkout, ['diff', '--name-only', '--diff-filter=U']);
  if (unmerged === null) {
    return reply('blocked', {
      evidence: 'Unable to inspect checkout for unresolved merge conflicts.',
    });
  }
  if (unmerged) {
    return reply('blocked', {
      evidence: 'Checkout has unresolved merge conflicts.',
    });
  }

  const dirty = tryGit(checkout, ['status', '--porcelain']);
  if (dirty === null) {
    return reply('blocked', {
      evidence: 'Unable to inspect checkout worktree status.',
    });
  }
  if (dirty) {
    return reply('blocked', {
      evidence:
        'Checkout has uncommitted or untracked changes; cannot attest HEAD.',
    });
  }

  const baseInfo = resolveMergeBase(checkout, headSha, baseRefName);
  if (!baseInfo) {
    return reply('blocked', {
      evidence: 'Unable to resolve merge-base for PR diff inspection.',
    });
  }

  const diffFilesRaw = tryGit(checkout, [
    'diff',
    '--name-only',
    `${baseInfo.baseSha}..${headSha}`,
  ]);
  if (diffFilesRaw === null) {
    return reply('blocked', {
      evidence: 'Unable to inspect changed files for head.',
    });
  }
  const changedFiles = diffFilesRaw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (changedFiles.length === 0) {
    return reply('not_applicable', {
      noExecutableChange: true,
      evidence: `Empty diff between ${baseInfo.baseSha.slice(0, 10)} and ${headSha.slice(0, 10)}.`,
    });
  }

  const missingBilingual = checkBilingualDesignDocs(checkout, changedFiles);
  if (missingBilingual.length > 0) {
    return reply('failed', {
      evidence: `Missing bilingual design doc counterpart: ${missingBilingual[0]}.`,
    });
  }

  const classified = classifyChangedFiles(checkout, changedFiles);
  if (classified.allDocsOnly) {
    return reply('not_applicable', {
      noExecutableChange: true,
      evidence: `Docs-only change (${changedFiles.length} non-executable doc files); no runtime behavior affected.`,
    });
  }

  if (classified.touchesManagedJava) {
    const mvnCheck = await spawnCapture('mvn', ['--version'], {
      cwd: checkout,
      timeoutMs: 10_000,
    });
    if (mvnCheck.code !== 0) {
      return reply('blocked', {
        evidence:
          'managed-agent-server changed but Maven/Java toolchain is unavailable locally.',
      });
    }
  }

  if (!existsSync(join(checkout, 'node_modules'))) {
    return reply('blocked', {
      evidence: 'node_modules missing in checkout; install dependencies first.',
    });
  }

  // 1. Rebuild affected workspace packages in topological order so real probes
  //    always exercise compiled outputs matching headSha.
  const packagesToBuild = new Set();
  for (const [pkgRel, bucket] of classified.byPackage.entries()) {
    if (bucket.isScripts || bucket.prodFiles.size === 0) continue;
    const pkgJsonPath = join(bucket.pkgDir, 'package.json');
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      if (pkgJson?.scripts?.build) packagesToBuild.add(pkgRel);
    } catch {
      // ignore
    }
  }
  if (
    (classified.touchesCliOrCore || classified.touchesServeRuntime) &&
    existsSync(join(checkout, 'packages', 'cli', 'package.json'))
  ) {
    packagesToBuild.add('packages/cli');
  }

  const orderedBuilds = [
    ...PACKAGE_BUILD_ORDER.filter((p) => packagesToBuild.has(p)),
    ...[...packagesToBuild].filter((p) => !PACKAGE_BUILD_ORDER.includes(p)),
  ];

  const builtPackages = [];
  for (const pkgRel of orderedBuilds) {
    const t0 = Date.now();
    logStep(`building ${pkgRel}...`);
    const pkgDir = join(checkout, pkgRel);
    let buildRes;
    const webShellBucket = classified.byPackage.get('packages/web-shell');
    const touchesWebShellLib =
      pkgRel === 'packages/web-shell' &&
      [...(webShellBucket?.prodFiles ?? [])].some((f) =>
        /(?:transcript|daemon-react-sdk|managed-host|code-highlighter)/.test(f),
      );
    buildRes = await withScratchEnv(async (scratchEnv) => {
      if (pkgRel === 'packages/web-shell' && !touchesWebShellLib) {
        // Build the production SPA bundle, regenerate dist/types declarations
        // wiped by vite build, and run the full web-shell TS check without
        // rebuilding the unrelated 3.6MB transcript/Mermaid library bundle.
        const env = {
          ...buildPackageEnv(pkgRel, scratchEnv),
          NODE_OPTIONS: '--max-old-space-size=4096',
        };
        let res = await spawnCapture('npx', ['vite', 'build'], {
          cwd: pkgDir,
          env,
          timeoutMs: 240_000,
        });
        if (res.code === 0) {
          res = await spawnCapture('npx', ['tsc', '-p', 'tsconfig.lib.json'], {
            cwd: pkgDir,
            env,
            timeoutMs: 180_000,
          });
        }
        if (res.code === 0) {
          res = await spawnCapture(
            'npx',
            ['tsc', '-p', 'tsconfig.json', '--noEmit'],
            {
              cwd: pkgDir,
              env,
              timeoutMs: 180_000,
            },
          );
        }
        return res;
      }
      return spawnCapture('npm', ['run', 'build'], {
        cwd: pkgDir,
        env: buildPackageEnv(pkgRel, scratchEnv),
        timeoutMs: 240_000,
      });
    });
    logStep(`build ${pkgRel} exit=${buildRes.code} (${Date.now() - t0}ms)`);
    if (buildRes.timedOut) {
      return reply('blocked', {
        evidence: `Build timed out in ${pkgRel}; host resources may be contended.`,
      });
    }
    if (buildRes.code !== 0) {
      const errLine =
        stripAnsi(buildRes.output)
          .split('\n')
          .find((l) => /error TS|Error:|Failed/i.test(l)) ?? buildRes.output;
      return reply('failed', {
        evidence: `Build failed in ${pkgRel}: ${compactText(errLine, 85)}`,
      });
    }
    builtPackages.push(pkgRel.replace(/^packages\//, ''));
  }

  // 2. Syntax-check modified JS/MJS scripts.
  for (const scriptRel of classified.changedJsScripts) {
    const check = await spawnCapture(
      process.execPath,
      ['--check', join(checkout, scriptRel)],
      { cwd: checkout, timeoutMs: 15_000 },
    );
    if (check.code !== 0) {
      return reply('failed', {
        evidence: `Syntax error in ${scriptRel}: ${compactText(check.output, 80)}`,
      });
    }
  }

  // 3. Run targeted Vitest suites against HEAD (`after` arm).
  let totalPassed = 0;
  let totalFiles = 0;
  const executedBuckets = [];
  for (const bucket of classified.byPackage.values()) {
    const testRelPaths = pickPackageTests(bucket);
    if (testRelPaths.length === 0) continue;
    if (!bucket.vitestConfig) continue;
    const vitestBin = findVitestBin(checkout, bucket.pkgDir);
    if (!vitestBin) {
      return reply('blocked', {
        evidence: `Vitest binary missing for ${bucket.pkgRel}.`,
      });
    }
    const testArgs = testArgsForPackage(checkout, bucket, testRelPaths);
    const vitestArgs = [
      vitestBin,
      'run',
      '--no-coverage',
      '--maxWorkers=2',
      '--minWorkers=1',
      ...(bucket.isScripts ? ['--config', bucket.vitestConfig] : []),
      ...testArgs,
    ];
    const t0 = Date.now();
    logStep(`vitest head ${bucket.pkgRel} (${testRelPaths.length} files)...`);
    const run = await withScratchEnv((scratchEnv) =>
      spawnCapture(process.execPath, vitestArgs, {
        cwd: bucket.pkgDir,
        env: buildPackageEnv(bucket.pkgRel, scratchEnv),
        timeoutMs: 240_000,
      }),
    );
    const summary = parseVitestSummary(run.output);
    logStep(
      `vitest head ${bucket.pkgRel} exit=${run.code} passed=${summary.passed} failed=${summary.failed} (${Date.now() - t0}ms)`,
    );
    if (run.timedOut) {
      return reply('blocked', {
        evidence: `Targeted tests timed out in ${bucket.pkgRel}.`,
      });
    }
    if (run.code !== 0 || summary.failed > 0 || summary.passed === 0) {
      const failLine =
        stripAnsi(run.output)
          .split('\n')
          .find((l) => /FAIL |AssertionError|Error:/i.test(l)) ?? run.output;
      return reply('failed', {
        evidence: `Targeted tests failed in ${bucket.pkgRel}: ${compactText(failLine, 80)}`,
      });
    }
    totalPassed += summary.passed;
    totalFiles += testRelPaths.length;
    executedBuckets.push({ bucket, testRelPaths, passed: summary.passed });
  }

  // 4. Real-environment runtime boundary probes.
  const probes = [];
  if (classified.touchesServeRuntime) {
    const t0 = Date.now();
    logStep('running isolated daemon probe...');
    const daemonProbe = await runIsolatedDaemonProbe(checkout);
    logStep(
      `isolated daemon probe ok=${daemonProbe.ok} (${Date.now() - t0}ms)`,
    );
    if (!daemonProbe.ok) {
      return reply(daemonProbe.timedOut ? 'blocked' : 'failed', {
        evidence: daemonProbe.reason,
      });
    }
    probes.push(daemonProbe.summary);
  } else if (classified.touchesCliOrCore) {
    const t0 = Date.now();
    logStep('running isolated CLI probe...');
    const cliProbe = await runIsolatedCliProbe(
      checkout,
      classified.touchesAutofixCli,
    );
    logStep(`isolated CLI probe ok=${cliProbe.ok} (${Date.now() - t0}ms)`);
    if (!cliProbe.ok) {
      return reply('failed', { evidence: cliProbe.reason });
    }
    probes.push(cliProbe.summary);
  }
  if (classified.touchesWebShell) {
    const distDir = join(checkout, 'packages', 'web-shell', 'dist');
    if (!existsSync(distDir) || readdirSync(distDir).length === 0) {
      return reply('failed', {
        evidence: 'packages/web-shell/dist missing or empty after build.',
      });
    }
    probes.push('web-shell production dist verified');
  }
  if (classified.changedJsScripts.length > 0) {
    probes.push(
      `node --check passed (${classified.changedJsScripts.length} scripts)`,
    );
  }

  if (totalPassed === 0 && probes.length === 0) {
    return reply('inconclusive', {
      evidence: `No targeted tests or runtime probes covered ${classified.nonDocFiles.length} executable file(s).`,
    });
  }

  // 5. Zero-mutation Base vs Head A/B comparison (Vite pre-transform overlay).
  const changedProdFiles = [...classified.byPackage.values()].flatMap(
    ({ prodFiles }) => [...prodFiles],
  );
  // Head-tested buckets already have a Vitest config. Keep owner suites first;
  // a test-only bucket can witness base divergence but never owns mutations.
  const mutationBuckets = executedBuckets.filter(
    ({ bucket }) => bucket.prodFiles.size > 0,
  );
  const abCandidates = [
    ...mutationBuckets,
    ...executedBuckets.filter(({ bucket }) => bucket.prodFiles.size === 0),
  ];
  // A build or probe stands in for the A/B comparison only once no candidate
  // suite turns out to load a changed source. Deciding upfront would certify a
  // related consumer without any base comparison just because no owner ran.
  const probeFallbackAvailable = probes.length > 0 || builtPackages.length > 0;
  let abInterceptedAny = false;
  let abSummary = '';
  if (changedProdFiles.length === 0) {
    abSummary = `Test-only diff (${baseInfo.baseSha.slice(0, 8)}..${headSha.slice(0, 8)}): no production files changed`;
  } else {
    let abDiverged = false;
    let abNonDivergentDesc = '';
    const substitutions = {};
    // Co-changed dependencies must all come from base, even across packages.
    // The overlay only substitutes and records files the suite actually loads.
    for (const relPath of changedProdFiles) {
      const absPath = join(checkout, relPath);
      if (!existsSync(absPath)) continue;
      const canon = realpathSync(absPath);
      const baseBlob = tryGitRaw(checkout, [
        'show',
        `${baseInfo.baseSha}:${relPath}`,
      ]);
      // Only an absent tree entry represents a genuinely new file.
      if (
        baseBlob === null &&
        tryGitRaw(checkout, [
          '--literal-pathspecs',
          'ls-tree',
          '-z',
          baseInfo.baseSha,
          '--',
          relPath,
        ]) !== ''
      ) {
        return reply('blocked', {
          evidence: `Unable to read base source ${relPath} at ${baseInfo.baseSha.slice(0, 8)}.`,
        });
      }
      substitutions[canon] = baseBlob;
    }
    for (const { bucket, testRelPaths, passed } of abCandidates) {
      const vitestBin = findVitestBin(checkout, bucket.pkgDir);
      if (!vitestBin || Object.keys(substitutions).length === 0) continue;
      // Prefer changed tests first (most likely to assert new HEAD behavior),
      // keeping the first A/B pass fast.
      const changedFirst = testRelPaths.filter((t) =>
        bucket.changedTests.has(t),
      );
      const abTests =
        changedFirst.length > 0
          ? changedFirst.slice(0, 4)
          : testRelPaths.slice(0, 4);
      const t0 = Date.now();
      logStep(`A/B base overlay ${bucket.pkgRel} (${abTests.length} files)...`);
      let baseRun = await runVitestOverlay({
        checkout,
        bucket,
        testRelPaths: abTests,
        vitestBin,
        mode: 'ab',
        substitutions,
      });
      logStep(
        `A/B base overlay ${bucket.pkgRel} exit=${baseRun.code} intercepted=${baseRun.intercepted.length} (${Date.now() - t0}ms)`,
      );
      if (baseRun.code === 0 && abTests.length < testRelPaths.length) {
        const t1 = Date.now();
        logStep(
          `A/B full retry ${bucket.pkgRel} (${testRelPaths.length} files)...`,
        );
        baseRun = await runVitestOverlay({
          checkout,
          bucket,
          testRelPaths,
          vitestBin,
          mode: 'ab',
          substitutions,
        });
        logStep(
          `A/B full retry ${bucket.pkgRel} exit=${baseRun.code} intercepted=${baseRun.intercepted.length} (${Date.now() - t1}ms)`,
        );
      }
      if (!overlayRunCompleted(baseRun)) {
        return reply('blocked', {
          evidence: `A/B base overlay did not complete in ${bucket.pkgRel}.`,
        });
      }
      if (baseRun.intercepted.length > 0) {
        abInterceptedAny = true;
        if (baseRun.code !== 0) {
          abDiverged = true;
          abSummary = `base FAIL vs head PASS (${passed} tests, ${baseRun.intercepted.length} prod files substituted in ${bucket.pkgRel})`;
          break;
        } else {
          abNonDivergentDesc = `${bucket.pkgRel} (${baseRun.intercepted.length} prod files substituted, base still passed ${passed} tests)`;
        }
      }
    }
    if (!abDiverged) {
      if (abInterceptedAny) {
        return reply('inconclusive', {
          evidence: `A/B did not diverge: targeted tests also passed on base ${baseInfo.baseSha.slice(0, 8)} (${abNonDivergentDesc}).`,
        });
      }
      if (mutationBuckets.length > 0 || !probeFallbackAvailable) {
        return reply('inconclusive', {
          evidence: `Targeted tests did not load any changed production file via Vite transform; refusing to certify ${headSha.slice(0, 10)} as passed.`,
        });
      }
      abSummary = `No Vitest package paired with changed prod files; verified via ${probes.join(', ') || 'build'}`;
    }
  }

  // 6. Zero-mutation Load-Bearing Mutation Verification.
  let mutationSummary = '';
  if (changedProdFiles.length === 0) {
    mutationSummary = 'Test-only diff: no changed production branch to mutate';
  } else if (mutationBuckets.length === 0) {
    mutationSummary = abInterceptedAny
      ? 'No production-owning suite ran; A/B divergence witnessed by a consumer suite'
      : 'No Vitest overlay target for mutation; covered by build and isolated runtime probe';
  } else {
    let attempted = 0;
    let probesRun = 0;
    let killed = 0;
    let firstKilled = '';
    let firstSurvived = '';
    const owners = new Map();
    for (const executed of mutationBuckets) {
      for (const file of executed.bucket.prodFiles) owners.set(file, executed);
    }
    const candidates = extractMutationCandidates(
      checkout,
      baseInfo.baseSha,
      headSha,
      [...owners.keys()],
    );
    for (const candidate of candidates) {
      if (attempted >= MAX_MUTANTS || probesRun >= MAX_MUTATION_PROBES) break;
      const { bucket, testRelPaths } = owners.get(candidate.relPath);
      const vitestBin = findVitestBin(checkout, bucket.pkgDir);
      if (!vitestBin) continue;
      probesRun += 1;
      const directTests = discoverCollocatedTests(
        checkout,
        candidate.relPath,
        bucket,
        { includeTopicSplits: true },
      ).filter((t) => testRelPaths.includes(t));
      const mutTests =
        directTests.length > 0
          ? directTests.slice(0, 3)
          : testRelPaths.slice(0, 3);
      const t0 = Date.now();
      logStep(`mutation ${candidate.label} on ${mutTests.length} test(s)...`);
      const mutRun = await runVitestOverlay({
        checkout,
        bucket,
        testRelPaths: mutTests,
        vitestBin,
        mode: 'mutate',
        mutation: candidate,
      });
      logStep(
        `mutation ${candidate.label} exit=${mutRun.code} intercepted=${mutRun.intercepted.length} (${Date.now() - t0}ms)`,
      );
      if (!overlayRunCompleted(mutRun)) {
        return reply('blocked', {
          evidence: `Mutation overlay did not complete in ${bucket.pkgRel} (${candidate.label}).`,
        });
      }
      if (mutRun.intercepted.length === 0) continue;
      attempted += 1;
      if (mutRun.code !== 0) {
        killed += 1;
        if (!firstKilled) firstKilled = candidate.label;
      } else if (!firstSurvived) {
        firstSurvived = candidate.label;
      }
    }
    if (attempted > 0) {
      if (killed === 0) {
        return reply('inconclusive', {
          evidence: `Load-bearing mutation survived (0/${attempted} killed, e.g. ${firstSurvived}); tests did not catch injected fault.`,
        });
      }
      mutationSummary = `killed ${killed}/${attempted} (${firstKilled})`;
    } else {
      return reply('inconclusive', {
        evidence:
          'No executable guard/branch mutant intersected loaded Vitest modules; refusing to certify as passed.',
      });
    }
  }

  // Confirm zero tracked contamination after build/tests/probes/overlays;
  // verifier-owned build output may be untracked.
  const dirtyAfter = tryGit(checkout, [
    'status',
    '--porcelain',
    '--untracked-files=no',
  ]);
  if (dirtyAfter === null) {
    return reply('inconclusive', {
      evidence: 'Unable to re-inspect checkout status after verification.',
    });
  }
  if (dirtyAfter) {
    return reply('inconclusive', {
      evidence:
        'Verification left uncommitted changes to tracked files in the checkout.',
    });
  }

  const scenarioParts = [];
  if (builtPackages.length > 0) {
    scenarioParts.push(`build(${builtPackages.join(',')})`);
  }
  if (totalPassed > 0) {
    scenarioParts.push(`vitest(${totalFiles}f/${totalPassed}t)`);
  }
  if (probes.length > 0) {
    scenarioParts.push(probes[0]);
  }

  return reply('passed', {
    scenario: compactText(scenarioParts.join(' + '), 115),
    evidence: compactText(
      `HEAD ${headSha.slice(0, 10)}: ${totalPassed} targeted tests passed` +
        (probes.length > 0 ? `; ${probes.join('; ')}` : ''),
      115,
    ),
    ab: compactText(abSummary, 115),
    mutation: compactText(mutationSummary, 115),
  });
}

async function main() {
  let input;
  try {
    input = JSON.parse(process.argv[2] ?? '{}');
  } catch {
    process.stdout.write(
      JSON.stringify({
        prKey: '',
        headSha: '',
        status: 'blocked',
        evidence: 'Invalid JSON argument passed to strict verifier.',
      }) + '\n',
    );
    return;
  }
  const report = await verifyCheckout(input);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

const isMain = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(fileURLToPath(import.meta.url)) ===
        realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
