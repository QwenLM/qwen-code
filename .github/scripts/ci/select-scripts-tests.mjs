/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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
  /^install-script\.test\./,
  /^keep-manifest-layout\.test\./,
  /^landlock-helper-assets\.test\./,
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
  /^session-scan-(?:build|prebuilt-targets|split-audit)/,
  /^spotbugs-gate\.test\./,
  /^startup-benchmark\.test\./,
  /^strict-pr-verifier\.test\./,
  /^triage-publish\.test\./,
  /^trusted-workflow-run-runners\.test\./,
  /^ts-file-size-ratchet\.test\./,
  /^unit-vitest-configs\.test\./,
  /^update-dependency-audit-issue\.test\./,
  /^upload-aliyun-oss-assets\.test\./,
  /^verify-capture\.test\./,
  /^verify-pr-/,
  /^vitest-global-setup\.test\./,
  /^workflow-size\.test\./,
  /^workspaces\.test\./,
];

export function isCiMetaScriptTest(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return CI_META_TEST_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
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
  const selected = selectProductScriptsTests(root);
  if (selected.length) {
    process.stdout.write(`${selected.join('\n')}\n`);
  }
}
