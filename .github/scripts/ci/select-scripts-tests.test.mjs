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
  isCiMetaScriptTest,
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
});
