/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectAffectedTests } from '../../../scripts/ci/select-affected-tests.mjs';
import { classifyPrTestScope } from './pr-test-scope.mjs';
import { resolveAffectedWorkspacesForShard } from './resolve-affected-shard.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const mod = (filename) => ({ status: 'modified', filename });

const DEFAULT_FIXTURE_WORKSPACES = {
  'packages/core': {
    name: '@qwen-code/qwen-code-core',
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/acp-protocol': {
    name: '@qwen-code/acp-protocol',
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/acp-bridge': {
    name: '@qwen-code/acp-bridge',
    dependencies: { '@qwen-code/acp-protocol': 'workspace:*' },
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/web-shell': {
    name: '@qwen-code/web-shell',
    dependencies: { '@qwen-code/acp-bridge': 'workspace:*' },
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/channels/gitlab': {
    name: '@qwen-code/channel-gitlab',
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/serve': {
    name: '@qwen-code/serve',
    dependencies: {
      '@qwen-code/acp-bridge': 'workspace:*',
      '@qwen-code/channel-gitlab': 'workspace:*',
      '@qwen-code/web-shell': 'workspace:*',
    },
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/cli': {
    name: '@qwen-code/qwen-code',
    dependencies: {
      '@qwen-code/qwen-code-core': 'workspace:*',
      '@qwen-code/serve': 'workspace:*',
    },
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/qwen': {
    name: '@qwen-code/qwen-code-next',
    dependencies: {
      '@qwen-code/acp-protocol': 'workspace:*',
      '@qwen-code/serve': 'workspace:*',
    },
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/vscode-ide-companion': {
    name: 'qwen-code-vscode-ide-companion',
    dependencies: { '@qwen-code/qwen-code': 'workspace:*' },
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/worker-gateway': {
    name: '@qwen-code/worker-gateway',
    scripts: { 'test:ci': 'vitest run' },
  },
  'packages/sdk-typescript': {
    name: '@qwen-code/sdk-typescript',
    scripts: { 'test:ci': 'vitest run' },
  },
  'integrations/external-context-mem0': {
    name: '@qwen-code/external-context-mem0',
    scripts: { 'test:ci': 'vitest run' },
  },
};

function createFixtureRepo(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pr-test-scope-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const manifests = { ...DEFAULT_FIXTURE_WORKSPACES };
  for (const [dir, patch] of Object.entries(overrides)) {
    const base = manifests[dir] ?? {};
    manifests[dir] = {
      ...base,
      ...patch,
      dependencies: {
        ...base.dependencies,
        ...patch.dependencies,
      },
      scripts: {
        ...base.scripts,
        ...patch.scripts,
      },
    };
  }

  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'fixture-monorepo',
      private: true,
      workspaces: Object.keys(manifests).sort(),
    }),
  );

  for (const [dir, pkg] of Object.entries(manifests)) {
    const pkgDir = join(root, dir);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkg));
  }

  return root;
}

describe('classifyPrTestScope', () => {
  it('skips only no-AK for script tests and CI metadata', (t) => {
    const root = createFixtureRepo(t);
    const suite = mod('scripts/tests/bench-transcript-index.test.js');
    const files = [
      suite,
      mod('.github/workflows/tui-parity.yml'),
      mod('.github/pull_request_template.md'),
      mod('.github/dependabot.yml'),
      mod('.github/ISSUE_TEMPLATE/feature_request.yml'),
      mod('docs/guide.md'),
    ];
    for (const entries of [[suite], files]) {
      assert.deepEqual(classifyPrTestScope(entries, root), {
        run_ci_meta_tests: true,
        affected_workspaces: [],
        extra_tests: [],
        skip_unit_tests: false,
        skip_no_ak_integration: true,
        unit_test_only: false,
      });
    }
  });

  it('keeps no-AK for core CI, product changes and moves across the boundary', (t) => {
    const root = createFixtureRepo(t);
    const suite = mod('scripts/tests/example.test.js');
    for (const path of [
      '.github/actions/setup/action.yml',
      '.github/ci-base-images.json',
      '.github/workflows/ci.yml',
      '.github/workflows/e2e.yml',
      '.github/scripts/ci/classify-comment-only.mjs',
      'packages/cli/src/app.ts',
      'packages/sdk-java/client/pom.xml',
      'scripts/tests/../build.js',
    ]) {
      const rename = { ...suite, status: 'renamed', previous_filename: path };
      for (const entries of [[suite, mod(path)], [rename]]) {
        assert.equal(
          classifyPrTestScope(entries, root).skip_no_ak_integration,
          false,
          path,
        );
      }
    }
  });

  it('fails closed on empty, malformed, or truncated file listings', (t) => {
    const root = createFixtureRepo(t);
    const expected = {
      run_ci_meta_tests: true,
      affected_workspaces: [],
      extra_tests: [],
      skip_unit_tests: false,
      skip_no_ak_integration: false,
      unit_test_only: false,
    };
    assert.deepEqual(classifyPrTestScope([], root), expected);
    assert.deepEqual(
      classifyPrTestScope(Array(300).fill(mod('packages/cli/src/a.ts')), root),
      expected,
    );
    assert.deepEqual(
      classifyPrTestScope(
        [{ status: 'unknown', filename: 'packages/cli/src/a.ts' }],
        root,
      ),
      expected,
    );
    assert.deepEqual(
      classifyPrTestScope(
        [{ status: 'renamed', filename: 'packages/cli/src/a.ts' }],
        root,
      ),
      expected,
    );
  });

  it('scopes packages/cli production edits to cli + vscode-ide-companion and skips CI meta-tests', (t) => {
    const root = createFixtureRepo(t);
    const scope = classifyPrTestScope(
      [
        mod('packages/cli/src/ui/App.tsx'),
        mod('docs/design/2026-12-25-ui-note.md'),
      ],
      root,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.unit_test_only, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/cli',
      'packages/vscode-ide-companion',
    ]);
    // Neither scanner's owning workspace is in this closure, so the selector
    // cannot force-run them and both must arrive through extra_tests.
    assert.deepEqual(scope.extra_tests, [
      'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
      'packages/serve:src/daemon-housekeeping.degradation.test.ts',
    ]);
  });

  it('scopes packages/serve production edits to serve + cli + qwen + vscode-ide-companion', (t) => {
    const root = createFixtureRepo(t);
    const scope = classifyPrTestScope(
      [mod('packages/serve/src/routes/sessions.ts')],
      root,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
      'packages/serve',
      'packages/vscode-ide-companion',
    ]);
    // Core is outside this closure, so the every-workspace envelope scanner
    // needs extra_tests; serve runs full and covers its own two scanners.
    assert.deepEqual(scope.extra_tests, [
      'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
    ]);
  });

  it('scopes channel adapter edits to the adapter and its consumers without core or web-shell', (t) => {
    const root = createFixtureRepo(t);
    const scope = classifyPrTestScope(
      [mod('packages/channels/gitlab/src/adapter.ts')],
      root,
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

  it('skips no-AK integration for isolated non-CLI leaves like worker-gateway', (t) => {
    const root = createFixtureRepo(t);
    const scope = classifyPrTestScope(
      [mod('packages/worker-gateway/src/index.ts')],
      root,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_no_ak_integration, true);
    assert.deepEqual(scope.affected_workspaces, ['packages/worker-gateway']);
  });

  it('fast-paths pure unit-test-only edits to only touched workspaces and skips no-AK integration', (t) => {
    const root = createFixtureRepo(t);
    const scope = classifyPrTestScope(
      [
        mod('packages/core/src/core/client.test.ts'),
        mod('packages/serve/src/routes/sessions.test.ts'),
      ],
      root,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.unit_test_only, true);
    assert.equal(scope.skip_no_ak_integration, true);
    assert.deepEqual(scope.affected_workspaces, [
      'packages/core',
      'packages/serve',
    ]);
  });

  it('routes Core changes through file selection across all testable workspaces and shards', (t) => {
    const root = createFixtureRepo(t, { 'packages/no-tests': {} });
    const changes = [mod('packages/core/src/leaf.ts')];
    const scope = classifyPrTestScope(changes, root);
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_unit_tests, false);
    assert.equal(scope.unit_test_only, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.deepEqual(
      scope.affected_workspaces,
      Object.keys(DEFAULT_FIXTURE_WORKSPACES).sort(),
    );

    // Serve reads Core directly without declaring a manifest dependency.
    for (const [dir, source] of [
      ['packages/core', './leaf.js'],
      ['packages/serve', '../../core/src/leaf.js'],
    ]) {
      const src = join(root, dir, 'src');
      mkdirSync(src);
      writeFileSync(join(src, 'hit.test.ts'), `import '${source}';`);
      writeFileSync(join(src, 'other.test.ts'), '');
    }
    writeFileSync(
      join(root, 'packages/core/src/leaf.ts'),
      'export const n = 1;',
    );
    const contracts = join(root, 'packages/core/src/managed-runtime');
    mkdirSync(contracts);
    writeFileSync(join(contracts, 'managed-event-envelope.test.ts'), '');
    writeFileSync(join(contracts, 'other.test.ts'), '');
    const data = selectAffectedTests(changes, root, {
      workspaces: scope.affected_workspaces,
    });
    const scheduled = [];
    for (const shard of [1, 2, 3]) {
      const plan = resolveAffectedWorkspacesForShard({
        root,
        data,
        workspaceTokens: scope.affected_workspaces,
        suiteArgs: [`--shard=${shard}/3`],
      });
      assert.deepEqual(plan.full, []);
      for (const { dir, files } of plan.selected) {
        scheduled.push(...files.map((file) => `${dir}/${file}`));
      }
    }
    assert.deepEqual(scheduled.sort(), [
      'packages/core/src/hit.test.ts',
      'packages/core/src/managed-runtime/managed-event-envelope.test.ts',
      'packages/serve/src/hit.test.ts',
    ]);
  });

  it('keeps full coverage for unsafe or mixed Core changes', (t) => {
    const root = createFixtureRepo(t);
    const leaf = mod('packages/core/src/leaf.ts');
    for (const entry of [
      mod('packages/core/src/index.ts'),
      mod('packages/core/src/types.d.ts'),
      mod('packages/core/src/data.json'),
      mod('packages/core/src/__mocks__/fs.ts'),
      mod('packages/cli/src/app.ts'),
      { ...leaf, status: 'removed' },
      {
        ...leaf,
        status: 'renamed',
        previous_filename: 'packages/core/src/x.ts',
      },
    ]) {
      const scope = classifyPrTestScope([leaf, entry], root);
      assert.deepEqual(scope.affected_workspaces, [], entry.filename);
      assert.equal(scope.skip_no_ak_integration, false);
    }
  });

  it('keeps CI meta-tests enabled for .github, scripts, manifests, and CI-referenced product files', (t) => {
    const root = createFixtureRepo(t);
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
      const scope = classifyPrTestScope([mod(file)], root);
      assert.equal(scope.run_ci_meta_tests, true, file);
    }
  });

  it('breaks web-shell -> core poison via targeted extra_tests (#21848)', (t) => {
    const root = createFixtureRepo(t);
    const scope = classifyPrTestScope(
      [mod('packages/acp-bridge/src/index.ts')],
      root,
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

  it('treats non-docs test-free Markdown as inert (#22377, #22367)', (t) => {
    const root = createFixtureRepo(t);
    const webShell = classifyPrTestScope(
      [
        mod('packages/web-shell/client/App.tsx'),
        mod('packages/web-shell/README.md'),
      ],
      root,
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
      root,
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
      root,
    );
    assert.deepEqual(poisoned.affected_workspaces, []);
  });

  it('scopes mixed Java + TS PRs while keeping CI meta-tests enabled', (t) => {
    const root = createFixtureRepo(t);
    const mixed = classifyPrTestScope(
      [
        mod('packages/serve/src/routes/sessions.ts'),
        mod(
          'packages/managed-agent-server/server/src/main/java/com/alibaba/Foo.java',
        ),
      ],
      root,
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
      root,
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
      root,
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
      root,
    );
    assert.equal(mixedGradleWrapper.run_ci_meta_tests, true);
    assert.deepEqual(mixedGradleWrapper.affected_workspaces, []);
  });

  it('recognizes non-src workspace test/conformance/e2e dirs (#22418)', (t) => {
    const root = createFixtureRepo(t);
    // In a graph where packages/core does not depend on acp-protocol, editing
    // acp-protocol/conformance/ scopes to acp-protocol + its consumers without core.
    const conformance = classifyPrTestScope(
      [mod('packages/acp-protocol/conformance/initialize-request.json')],
      root,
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
      root,
    );
    assert.equal(sdkUnit.unit_test_only, true);
    assert.equal(sdkUnit.skip_no_ak_integration, true);
    assert.deepEqual(sdkUnit.affected_workspaces, ['packages/sdk-typescript']);

    const mem0Test = classifyPrTestScope(
      [mod('integrations/external-context-mem0/test/index.test.ts')],
      root,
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
      root,
    );
    assert.equal(qwenE2e.unit_test_only, true);
    assert.deepEqual(qwenE2e.affected_workspaces, [
      'packages/cli',
      'packages/qwen',
    ]);
  });

  it('fails closed to full unit suite when packages/core depends on packages/acp-protocol', (t) => {
    // Mirrors PR #22572 adding @qwen-code/acp-protocol to packages/core/package.json:
    // touching packages/acp-protocol/conformance/* reaches packages/core in the
    // reverse-dependency closure and must fail closed to affected_workspaces: [].
    const root = createFixtureRepo(t, {
      'packages/core': {
        dependencies: { '@qwen-code/acp-protocol': 'workspace:*' },
      },
    });
    const scope = classifyPrTestScope(
      [mod('packages/acp-protocol/conformance/initialize-request.json')],
      root,
    );
    assert.equal(scope.run_ci_meta_tests, false);
    assert.equal(scope.skip_unit_tests, false);
    assert.equal(scope.skip_no_ak_integration, false);
    assert.deepEqual(scope.affected_workspaces, []);
    assert.deepEqual(scope.extra_tests, []);
  });

  it('skips workspace unit tests for integration-tests/**-only PRs', (t) => {
    const root = createFixtureRepo(t);
    // All integration-tests/** edits keep run_ci_meta_tests: true so
    // scripts/tests (budget/asset/workflow suites) and HELPER_TESTS still run
    // while all workspace unit suites are skipped.
    for (const file of [
      'integration-tests/cli/qwen-serve-routes.test.ts',
      'integration-tests/vitest.config.ts',
      'integration-tests/document-export-budget.ts',
      'integration-tests/terminal-capture/capture.test.ts',
    ]) {
      const scope = classifyPrTestScope([mod(file)], root);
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

  it('skips unit tests and no-AK for web-shell E2E-only PRs', (t) => {
    const root = createFixtureRepo(t);
    const specOnly = classifyPrTestScope(
      [mod('packages/web-shell/client/e2e/composer.spec.ts')],
      root,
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
      root,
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
      const scope = classifyPrTestScope([mod(file)], root);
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
      root,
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

  it('loads the live repository workspace graph cleanly without brittle topology assumptions', () => {
    // Structural smoke check against REPO_ROOT: verifies real workspace
    // discovery and core invariants without hardcoding which packages are
    // outside packages/core's dependency graph.
    const empty = classifyPrTestScope([], REPO_ROOT);
    assert.equal(empty.run_ci_meta_tests, true);
    assert.deepEqual(empty.affected_workspaces, []);

    const coreProd = classifyPrTestScope(
      [mod('packages/core/src/tools/shell.ts')],
      REPO_ROOT,
    );
    assert.equal(coreProd.run_ci_meta_tests, false);
    assert.equal(coreProd.skip_unit_tests, false);
    assert.ok(coreProd.affected_workspaces.includes('packages/core'));
    assert.ok(coreProd.affected_workspaces.includes('packages/cli'));
    assert.equal(coreProd.skip_no_ak_integration, false);

    const unitOnly = classifyPrTestScope(
      [
        mod('packages/core/src/core/client.test.ts'),
        mod('packages/serve/src/routes/sessions.test.ts'),
      ],
      REPO_ROOT,
    );
    assert.equal(unitOnly.run_ci_meta_tests, false);
    assert.equal(unitOnly.unit_test_only, true);
    assert.equal(unitOnly.skip_no_ak_integration, true);
    assert.deepEqual(unitOnly.affected_workspaces, [
      'packages/core',
      'packages/serve',
    ]);

    const cliProd = classifyPrTestScope(
      [mod('packages/cli/src/ui/App.tsx')],
      REPO_ROOT,
    );
    assert.equal(cliProd.run_ci_meta_tests, false);
    assert.equal(cliProd.skip_unit_tests, false);
    assert.equal(cliProd.skip_no_ak_integration, false);
    if (cliProd.affected_workspaces.length > 0) {
      assert.ok(cliProd.affected_workspaces.includes('packages/cli'));
    }
  });
});
