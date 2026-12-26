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
      extra_tests: [],
      skip_unit_tests: false,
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

  it('breaks web-shell -> core poison via targeted extra_tests (#21848)', () => {
    const scope = classifyPrTestScope(
      [mod('packages/acp-bridge/src/index.ts')],
      REPO_ROOT,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_unit_tests, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.ok(scope.affected_workspaces.includes('packages/acp-bridge'));
    assert.ok(scope.affected_workspaces.includes('packages/web-shell'));
    assert.ok(scope.affected_workspaces.includes('packages/serve'));
    assert.ok(scope.affected_workspaces.includes('packages/cli'));
    assert.ok(!scope.affected_workspaces.includes('packages/core'));
    assert.deepEqual(scope.extra_tests, [
      'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
    ]);
  });

  it('treats non-docs test-free Markdown as inert (#22377, #22367)', () => {
    const webShell = classifyPrTestScope(
      [
        mod('packages/web-shell/client/App.tsx'),
        mod('packages/web-shell/README.md'),
      ],
      REPO_ROOT,
    );
    assert.equal(webShell.run_ci_meta_tests, false);
    assert.ok(webShell.affected_workspaces.includes('packages/web-shell'));
    assert.ok(!webShell.affected_workspaces.includes('packages/core'));
    assert.deepEqual(webShell.extra_tests, [
      'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
    ]);

    const serveWithDeployReadme = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.ts'),
        mod('deploy/kubernetes/README.md'),
      ],
      REPO_ROOT,
    );
    assert.equal(serveWithDeployReadme.run_ci_meta_tests, false);
    assert.deepEqual(serveWithDeployReadme.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);

    // Test-read Markdown (settings.md) is NOT inert and fails closed.
    const poisoned = classifyPrTestScope(
      [
        mod('packages/cli/src/ui/App.tsx'),
        mod('docs/users/configuration/settings.md'),
      ],
      REPO_ROOT,
    );
    assert.deepEqual(poisoned.affected_workspaces, []);
  });

  it('scopes mixed Java + TS PRs while keeping CI meta-tests enabled', () => {
    const mixed = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.ts'),
        mod(
          'packages/managed-agent-server/server/src/main/java/com/alibaba/Foo.java',
        ),
      ],
      REPO_ROOT,
    );
    assert.equal(mixed.run_ci_meta_tests, true);
    assert.equal(mixed.unit_test_only, false);
    assert.deepEqual(mixed.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);

    // Mixing pure Java with TS unit tests must NOT set unit_test_only (which
    // skips scripts/tests in run-unit-test-lanes.sh).
    const mixedUnit = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.test.ts'),
        mod(
          'packages/managed-agent-server/server/src/main/java/com/alibaba/Foo.java',
        ),
      ],
      REPO_ROOT,
    );
    assert.equal(mixedUnit.run_ci_meta_tests, true);
    assert.equal(mixedUnit.unit_test_only, false);
    assert.deepEqual(mixedUnit.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);

    // Touching a TS-read Java OpenAPI contract fails closed to full unit suite.
    const mixedOpenApi = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.ts'),
        mod(
          'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json',
        ),
      ],
      REPO_ROOT,
    );
    assert.equal(mixedOpenApi.run_ci_meta_tests, true);
    assert.deepEqual(mixedOpenApi.affected_workspaces, []);

    // Touching a full-lint-checked satellite file (Gradle wrapper integrity)
    // fails closed instead of being ignored.
    const mixedGradleWrapper = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.ts'),
        mod('packages/mobile-shell/gradle/wrapper/gradle-wrapper.jar'),
      ],
      REPO_ROOT,
    );
    assert.equal(mixedGradleWrapper.run_ci_meta_tests, true);
    assert.deepEqual(mixedGradleWrapper.affected_workspaces, []);
  });

  it('recognizes non-src workspace test/conformance/e2e dirs (#22418)', () => {
    // #22418: acp-protocol/conformance/initialize-request.json scopes without core.
    const conformance = classifyPrTestScope(
      [mod('packages/acp-protocol/conformance/initialize-request.json')],
      REPO_ROOT,
    );
    assert.equal(conformance.run_ci_meta_tests, false);
    assert.equal(conformance.skip_unit_tests, false);
    assert.equal(conformance.skip_no_ak_integration, false);
    assert.ok(
      conformance.affected_workspaces.includes('packages/acp-protocol'),
    );
    assert.ok(conformance.affected_workspaces.includes('packages/acp-bridge'));
    assert.ok(!conformance.affected_workspaces.includes('packages/core'));
    assert.deepEqual(conformance.extra_tests, [
      'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
    ]);

    const sdkUnit = classifyPrTestScope(
      [mod('packages/sdk-typescript/test/unit/client.test.ts')],
      REPO_ROOT,
    );
    assert.equal(sdkUnit.unit_test_only, true);
    assert.equal(sdkUnit.skip_no_ak_integration, true);
    assert.deepEqual(sdkUnit.affected_workspaces, ['packages/sdk-typescript']);

    const mem0Test = classifyPrTestScope(
      [mod('integrations/external-context-mem0/test/index.test.ts')],
      REPO_ROOT,
    );
    assert.equal(mem0Test.unit_test_only, true);
    assert.deepEqual(mem0Test.affected_workspaces, [
      'integrations/external-context-mem0',
    ]);

    const qwenE2e = classifyPrTestScope(
      [
        mod('packages/qwen/e2e/smoke.test.ts'),
        mod('packages/cli/src/ui/a.test.ts'),
      ],
      REPO_ROOT,
    );
    assert.equal(qwenE2e.unit_test_only, true);
    assert.deepEqual(qwenE2e.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
    ]);
  });

  it('skips workspace unit tests for integration-tests/**-only PRs', () => {
    // All integration-tests/** edits keep run_ci_meta_tests: true so
    // scripts/tests (budget/asset/workflow suites) and HELPER_TESTS still run
    // while all workspace unit suites are skipped.
    for (const file of [
      'integration-tests/cli/qwen-serve-routes.test.ts',
      'integration-tests/vitest.config.ts',
      'integration-tests/document-export-budget.ts',
      'integration-tests/terminal-capture/capture.test.ts',
    ]) {
      const scope = classifyPrTestScope([mod(file)], REPO_ROOT);
      assert.deepEqual(
        scope,
        {
          run_ci_meta_tests: true,
          affected_workspaces: [],
          extra_tests: [],
          skip_unit_tests: true,
          skip_no_ak_integration: false,
          unit_test_only: false,
        },
        file,
      );
    }
  });

  it('skips unit tests and no-AK for web-shell E2E-only PRs', () => {
    const specOnly = classifyPrTestScope(
      [mod('packages/web-shell/client/e2e/composer.spec.ts')],
      REPO_ROOT,
    );
    assert.deepEqual(specOnly, {
      run_ci_meta_tests: false,
      affected_workspaces: [],
      extra_tests: [],
      skip_unit_tests: true,
      skip_no_ak_integration: true,
      unit_test_only: false,
    });

    // Editing playwright.config.ts keeps CI meta-tests enabled and runs
    // mockDaemon-fixture.test.ts.
    const configEdit = classifyPrTestScope(
      [
        mod('packages/web-shell/playwright.config.ts'),
        mod('packages/web-shell/client/e2e/composer.spec.ts'),
      ],
      REPO_ROOT,
    );
    assert.deepEqual(configEdit, {
      run_ci_meta_tests: true,
      affected_workspaces: [],
      extra_tests: ['packages/web-shell:client/mockDaemon-fixture.test.ts'],
      skip_unit_tests: true,
      skip_no_ak_integration: true,
      unit_test_only: false,
    });

    // Playwright visuals config, visuals specs, and density fixture are read by
    // live scripts/tests and HELPER_TESTS suites, so run_ci_meta_tests is true.
    for (const file of [
      'packages/web-shell/playwright.visuals.config.ts',
      'packages/web-shell/client/e2e/visuals/screenshots.spec.ts',
      'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
    ]) {
      const scope = classifyPrTestScope([mod(file)], REPO_ROOT);
      assert.deepEqual(
        scope,
        {
          run_ci_meta_tests: true,
          affected_workspaces: [],
          extra_tests: [],
          skip_unit_tests: true,
          skip_no_ak_integration: true,
          unit_test_only: false,
        },
        file,
      );
    }

    // Mixing serve production changes + a web-shell E2E spec keeps serve scoped.
    const servePlusE2e = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.ts'),
        mod('packages/web-shell/client/e2e/sessions.spec.ts'),
      ],
      REPO_ROOT,
    );
    assert.equal(servePlusE2e.skip_unit_tests, false);
    assert.equal(servePlusE2e.skip_no_ak_integration, false);
    assert.deepEqual(servePlusE2e.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);
  });
});
