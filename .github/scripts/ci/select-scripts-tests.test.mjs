/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DIST_REQUIRED_CI_META_TESTS,
  isCiMetaOnlyScriptTest,
  isCiMetaScriptTest,
  selectCiMetaScriptsTests,
  selectCiMetaScriptsTestsForChangedFiles,
  selectProductScriptsTests,
} from './select-scripts-tests.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('select-scripts-tests', () => {
  it('excludes slow CI/workflow/release/verify-pr meta-tests', () => {
    for (const meta of [
      'scripts/tests/qwen-triage-workflow.test.js',
      'scripts/tests/qwen-autofix-weakening-workflow.test.js',
      'scripts/tests/strict-pr-verifier.test.js',
      'scripts/tests/qwen-pr-review-workflow.test.js',
      'scripts/tests/verify-pr-prepare.test.js',
      'scripts/tests/verify-pr-bwrap-host.test.js',
      'scripts/tests/sdk-java-lock.test.js',
      'scripts/tests/release-branch-retry.test.js',
      'scripts/tests/release-versioning.test.js',
      'scripts/tests/package-scripts.test.js',
      'scripts/tests/workspaces.test.js',
      'scripts/tests/ci-platform-lanes.test.js',
      'scripts/tests/bench-transcript-index.test.js',
      'scripts/tests/worker-preflight.test.js',
    ]) {
      assert.equal(isCiMetaScriptTest(meta), true, meta);
    }
  });

  it('retains product-contract script tests on product PRs', () => {
    const selected = new Set(selectProductScriptsTests(REPO_ROOT));
    assert.ok(selected.size > 0 && selected.size < 100);
    for (const kept of [
      'scripts/tests/acp-serve-boundary-guard.test.js',
      'scripts/tests/cross-package-contracts.test.js',
      'scripts/tests/export-transcript-document-template.test.js',
      'scripts/tests/export-html-import-meta-guard.test.js',
      'scripts/tests/transcript-css-entry-filter.test.js',
      'scripts/tests/usage-trend-retention-parity.test.ts',
      'scripts/tests/web-shell-compression-contract.test.js',
      'scripts/tests/web-shell-publish-artifacts.test.js',
      'scripts/tests/web-terminal-build.test.ts',
      'scripts/tests/mod-worker-bundle.test.js',
      'scripts/tests/generated-ui-assets.test.js',
      'scripts/tests/no-config-object-create.test.js',
      'scripts/tests/vscode-companion-no-webui-config.test.js',
      'scripts/tests/node-warning-purity.test.ts',
      'scripts/tests/ready-prompt-budget.test.ts',
      // These read product files, so their guards must not depend on the
      // CI-meta trigger being enabled.
      'scripts/tests/unit-vitest-configs.test.ts',
      'scripts/tests/landlock-helper-assets.test.js',
      'scripts/tests/session-scan-prebuilt-targets.test.js',
    ]) {
      assert.equal(selected.has(kept), true, `expected ${kept} to be retained`);
    }
  });

  it('excludes dist-requiring tests from ci_meta_only selection', () => {
    for (const distTest of DIST_REQUIRED_CI_META_TESTS) {
      assert.equal(isCiMetaOnlyScriptTest(distTest), false, distTest);
    }
    const ciMeta = new Set(selectCiMetaScriptsTests(REPO_ROOT));
    assert.ok(ciMeta.has('scripts/tests/qwen-pr-review-workflow.test.js'));
    assert.ok(!ciMeta.has('scripts/tests/bench-transcript-index.test.js'));
    assert.ok(!ciMeta.has('scripts/tests/install-script.test.js'));
    assert.ok(!ciMeta.has('scripts/tests/acp-serve-boundary-guard.test.js'));
    // The dist-entries sibling builds its own fixture dist, so it belongs in
    // the ci_meta_only lane rather than DIST_REQUIRED_CI_META_TESTS.
    assert.ok(ciMeta.has('scripts/tests/install-script.dist-entries.test.js'));
  });

  it('selects matching CI-meta scripts/tests for changed files', () => {
    // #22427: workflow + meta-test edit selects referencing suites plus workflow guards.
    const reviewSuites = selectCiMetaScriptsTestsForChangedFiles(REPO_ROOT, [
      '.github/workflows/qwen-code-pr-review.yml',
      'scripts/tests/qwen-pr-review-workflow.test.js',
    ]);
    assert.ok(
      reviewSuites.includes('scripts/tests/qwen-pr-review-workflow.test.js'),
    );
    assert.ok(reviewSuites.includes('scripts/tests/workflow-size.test.js'));
    assert.ok(reviewSuites.includes('scripts/tests/action-pins.test.js'));
    assert.ok(reviewSuites.length < 30);

    // #19109: managed-agent-server/README.md selects the suites that read it.
    const readmeSuites = selectCiMetaScriptsTestsForChangedFiles(REPO_ROOT, [
      'packages/managed-agent-server/README.md',
    ]);
    assert.ok(readmeSuites.includes('scripts/tests/managed-agent-dev.test.js'));
    assert.ok(
      readmeSuites.includes('scripts/tests/managed-agent-server-e2e.test.js'),
    );
    assert.ok(readmeSuites.length < 20);

    // Satellite desktop changes always include desktop-isolation.test.js.
    const desktopSuites = selectCiMetaScriptsTestsForChangedFiles(REPO_ROOT, [
      'packages/desktop/src-tauri/src/main.rs',
    ]);
    assert.ok(
      desktopSuites.includes('scripts/tests/desktop-isolation.test.js'),
    );

    // Empty input fails closed to the full non-dist CI-meta suite list.
    assert.deepEqual(
      selectCiMetaScriptsTestsForChangedFiles(REPO_ROOT, []),
      selectCiMetaScriptsTests(REPO_ROOT),
    );
  });
});
