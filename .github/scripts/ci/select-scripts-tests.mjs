/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// Patterns for scripts/tests suites that validate CI workflows, release
// automation, PR triage/autofix/verify-pr bots, runner fleets, Maven/Java
// tooling, or synthetic benchmarks rather than product code. On pure product
// PRs (where classify_pr verified no .github/, scripts/, manifests, or
// CI-referenced product files changed), skipping these avoids ~7-12 minutes of
// redundant meta-test execution per Linux unit shard while keeping every
// product-contract test running.
const CI_META_TEST_BASENAME_PATTERNS = [
  /workflow/i,
  /^action-pins\.test\./,
  /^approval-gate/,
  /^audio-prebuilds\.test\./,
  /^audit-runtime-critical\.test\./,
  /^bench-/,
  /^build-sandbox-output\.test\./,
  /^bun-aot-/,
  /^capture-tmux-ci\.test\./,
  /^check-build-status\.test\./,
  /^check-contract-/,
  /^check-failsafe-reports\.test\./,
  /^check-flyway-/,
  /^check-folder-shape/,
  /^check-immutable-managed-schema\.test\./,
  /^check-lockfile\.test\./,
  /^ci-/,
  /^clean-package-build-artifacts\.test\./,
  /^cli-ci-fail-fast\.test\./,
  /^configure-maven-mirror\.test\./,
  /^corepack-warmup\.test\./,
  /^desktop-/,
  /^downstream-release-runners\.test\./,
  /^dsw-/,
  /^e2e-/,
  /^event-transport-.*-ci\.test\./,
  /^generate-changelog\.test\./,
  /^generate-git-commit-info\.test\./,
  /^generate-managed-agent-configuration-reference\.test\./,
  /^generate-release-notes\.test\./,
  /^get-release-version/,
  /^hosted-process-ci\.test\./,
  /^install-pool-jdk\.test\./,
  /^install-script\.(?:dist-entries\.)?test\./,
  /^keep-manifest-layout\.test\./,
  /^legacy-filenames-config\.test\./,
  /^lint(?:-scope)?\.test\./,
  /^linux-unit-sequencer\.test\./,
  /^macos-ci-/,
  /^macos-native-helpers\.test\./,
  /^main-ci-/,
  /^managed-agent-dev\.test\./,
  /^managed-agent-server-e2e/,
  /^managed-local-package\.test\./,
  /^managed-schema-reset/,
  /^nightly-/,
  /^package-scripts\.test\./,
  /^pr-/,
  /^prepare/,
  /^qwen-autofix/,
  /^qwen-ci-/,
  /^qwen-fleet-/,
  /^qwen-pr-/,
  /^qwen-review-/,
  /^qwen-runner-/,
  /^qwen-triage/,
  /^refresh-unit-weights\.test\./,
  /^release-/,
  /^restore-ci-lock-cache\.test\./,
  /^review-artifact-upload\.test\./,
  /^rocketmq-/,
  /^runtime-archive-cache\.test\./,
  /^sandbox-runtime-source-manifest\.test\./,
  /^sdk-java-/,
  /^sdk-release-package/,
  /^security-checks-/,
  /^serve-ab-/,
  /^session-scan-(?:build|split-audit)/,
  /^spotbugs-gate\.test\./,
  /^startup-benchmark\.test\./,
  /^strict-pr-verifier\.test\./,
  /^triage-publish\.test\./,
  /^trusted-workflow-run-runners\.test\./,
  /^ts-file-size-ratchet\.test\./,
  /^update-dependency-audit-issue\.test\./,
  /^upload-aliyun-oss-assets\.test\./,
  /^verify-capture\.test\./,
  /^verify-pr-/,
  /^vitest-global-setup\.test\./,
  /^worker-preflight\.test\./,
  /^workflow-size\.test\./,
  /^workspaces\.test\./,
];

// CI-meta suites that load compiled workspace outputs (`packages/*/dist`) at
// runtime and therefore cannot run inside `lint_and_static` when `test_build`
// is skipped on `ci_meta_only`.
export const DIST_REQUIRED_CI_META_TESTS = new Set([
  'scripts/tests/bench-transcript-index.test.js',
  'scripts/tests/install-script.test.js',
]);

// Generic basenames that appear in many unrelated suites as mock/temp paths;
// match these by their last two path segments or full path rather than bare
// basename.
const GENERIC_BASENAMES = new Set([
  'README.md',
  'README.zh-CN.md',
  'SKILL.md',
  'AGENTS.md',
  'CLAUDE.md',
  'QWEN.md',
  'RELEASE.md',
  'package.json',
  'pom.xml',
  'tsconfig.json',
  'vitest.config.ts',
  'index.js',
  'index.ts',
  'index.mjs',
]);

export function isCiMetaScriptTest(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return CI_META_TEST_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

export function isCiMetaOnlyScriptTest(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    /^scripts\/tests\/.+\.test\.[jt]s$/.test(normalized) &&
    isCiMetaScriptTest(normalized) &&
    !DIST_REQUIRED_CI_META_TESTS.has(normalized)
  );
}

function collectTestFiles(dir, root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, root, out);
    } else if (/\.test\.[jt]s$/.test(entry.name)) {
      out.push(relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

export function selectProductScriptsTests(root) {
  const testsDir = join(root, 'scripts/tests');
  const all = collectTestFiles(testsDir, root).sort();
  return all.filter((file) => !isCiMetaScriptTest(file));
}

export function selectCiMetaScriptsTests(root) {
  const testsDir = join(root, 'scripts/tests');
  const all = collectTestFiles(testsDir, root).sort();
  return all.filter((file) => isCiMetaOnlyScriptTest(file));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function selectCiMetaScriptsTestsForChangedFiles(root, changedFiles) {
  const normalized = [
    ...new Set(
      (changedFiles ?? [])
        .map((file) =>
          String(file ?? '')
            .trim()
            .replace(/\\/g, '/'),
        )
        .filter(Boolean),
    ),
  ];
  if (!normalized.length) return selectCiMetaScriptsTests(root);

  const testsDir = join(root, 'scripts/tests');
  const all = collectTestFiles(testsDir, root).sort();
  const candidates = all.filter(
    (file) => !DIST_REQUIRED_CI_META_TESTS.has(file),
  );
  const candidateSet = new Set(candidates);
  const selected = new Set();

  for (const file of normalized) {
    if (candidateSet.has(file)) {
      selected.add(file);
    }
    if (file.startsWith('.github/workflows/')) {
      for (const guard of [
        'scripts/tests/workflow-size.test.js',
        'scripts/tests/action-pins.test.js',
      ]) {
        if (candidateSet.has(guard)) selected.add(guard);
      }
    }
    if (
      file.startsWith('packages/desktop/') ||
      file.startsWith('packages/live-host/') ||
      file.startsWith('packages/mobile-shell/')
    ) {
      if (candidateSet.has('scripts/tests/desktop-isolation.test.js')) {
        selected.add('scripts/tests/desktop-isolation.test.js');
      }
    }
  }

  const separator = String.raw`(?:/|['"\x60]\s*,\s*['"\x60])`;
  const matchers = normalized.map((file) => {
    const parts = file.split('/');
    const base = parts[parts.length - 1];
    const tail = parts.slice(-2).map(escapeRegExp).join(separator);
    const tailRe = new RegExp(String.raw`(?<![\w.-])${tail}(?![\w/-])`);
    const baseRe =
      !GENERIC_BASENAMES.has(base) && base.includes('.')
        ? new RegExp(String.raw`(?<![\w.-])${escapeRegExp(base)}(?![\w.-])`)
        : null;
    return { file, base, tailRe, baseRe };
  });

  const normalizedSet = new Set(normalized);
  for (const testFile of candidates) {
    if (selected.has(testFile)) continue;
    const fullPath = join(root, testFile);
    if (!existsSync(fullPath)) continue;
    const source = readFileSync(fullPath, 'utf8');
    let matched = false;
    for (const { file, base, tailRe, baseRe } of matchers) {
      if (!source.includes(base)) continue;
      if (
        source.includes(file) ||
        tailRe.test(source) ||
        baseRe?.test(source)
      ) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (const [, rel] of source.matchAll(
        /['"`]((?:\.\.?\/)+[^'"`\s]+)['"`]/g,
      )) {
        const resolved = posix.normalize(
          posix.join(posix.dirname(testFile), rel),
        );
        if (normalizedSet.has(resolved)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) selected.add(testFile);
  }

  return [...selected].sort();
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
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const mode = process.argv[2] ?? '';
  let selected;
  if (mode === '--ci-meta') {
    selected = selectCiMetaScriptsTests(root);
  } else if (mode === '--ci-meta-for-files') {
    const raw = readFileSync(0, 'utf8');
    const files = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    selected = selectCiMetaScriptsTestsForChangedFiles(root, files);
  } else {
    selected = selectProductScriptsTests(root);
  }
  if (selected.length) {
    process.stdout.write(`${selected.join('\n')}\n`);
  }
}
