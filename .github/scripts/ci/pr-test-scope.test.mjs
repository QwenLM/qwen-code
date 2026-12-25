/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyPrTestScope } from './pr-test-scope.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const mod = (filename) => ({ status: 'modified', filename });

describe('classifyPrTestScope', () => {
  it('fails closed on empty, malformed, or truncated file listings', () => {
    const expected = {
      run_ci_meta_tests: true,
      affected_workspaces: [],
      skip_no_ak_integration: false,
      unit_test_only: false,
    };
    assert.deepEqual(classifyPrTestScope([], REPO_ROOT), expected);
    assert.deepEqual(
      classifyPrTestScope(
        Array(300).fill(mod('packages/cli/src/a.ts')),
        REPO_ROOT,
      ),
      expected,
    );
    assert.deepEqual(
      classifyPrTestScope(
        [{ status: 'unknown', filename: 'packages/cli/src/a.ts' }],
        REPO_ROOT,
      ),
      expected,
    );
    assert.deepEqual(
      classifyPrTestScope(
        [{ status: 'renamed', filename: 'packages/cli/src/a.ts' }],
        REPO_ROOT,
      ),
      expected,
    );
  });

  it('scopes packages/cli production edits to cli + vscode-ide-companion and skips CI meta-tests', () => {
    const scope = classifyPrTestScope(
      [
        mod('packages/cli/src/ui/App.tsx'),
        mod('docs/design/2026-12-25-ui-note.md'),
      ],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.unit_test_only, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/cli',
      'packages/vscode-ide-companion',
    ]);
  });

  it('scopes packages/serve production edits to serve + cli + qwen + vscode-ide-companion', () => {
    const scope = classifyPrTestScope(
      [mod('packages/serve/src/routes/sessions.ts')],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);
  });

  it('scopes channel adapter edits to the adapter and its consumers without core or web-shell', () => {
    const scope = classifyPrTestScope(
      [mod('packages/channels/gitlab/src/adapter.ts')],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/channels/gitlab',
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);
  });

  it('skips no-AK integration for isolated non-CLI leaves like worker-gateway and node-repl', () => {
    const scope = classifyPrTestScope(
      [mod('packages/worker-gateway/src/index.ts')],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_no_ak_integration, true);
    assert.deepEqual(scope.affected_workspaces, ['packages/worker-gateway']);
  });

  it('fast-paths pure unit-test-only edits to only touched workspaces and skips no-AK integration', () => {
    const scope = classifyPrTestScope(
      [
        mod('packages/core/src/core/client.test.ts'),
        mod('packages/serve/src/routes/sessions.test.ts'),
      ],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.unit_test_only, true);
    assert.equal(scope.skip_no_ak_integration, true);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/core',
      'packages/serve',
    ]);
  });

  it('keeps full unit suite for packages/core production edits while still skipping CI meta-tests', () => {
    const scope = classifyPrTestScope(
      [mod('packages/core/src/tools/shell.ts')],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.deepEqual(scope.affected_workspaces, []);
    assert.equal(scope.skip_no_ak_integration, false);
  });

  it('keeps CI meta-tests enabled for .github, scripts, manifests, and CI-referenced product files', () => {
    for (const file of [
      '.github/workflows/ci.yml',
      'scripts/build.js',
      'package.json',
      'packages/cli/package.json',
      'packages/web-shell/client/sw.js',
      'packages/serve/src/support/commands/autofix-pr/fix.ts',
      'packages/cli/src/commands/review/run.ts',
      'integration-tests/concurrent-runner/export-html-from-chatrecord-jsonl.js',
    ]) {
      const scope = classifyPrTestScope([mod(file)], REPO_ROOT);
      assert.equal(scope.run_ci_meta_tests, true, file);
    }
  });
});
