/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectAffectedTests } from '../../../scripts/ci/select-affected-tests.mjs';
import { TEST_READ_MARKDOWN } from './classify-profile.mjs';
import {
  NO_CI_META_TEST_MARKDOWN,
  TEST_READ_MARKDOWN_TARGETED_TESTS,
  classifyPrTestScope,
} from './pr-test-scope.mjs';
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
      '.github/scripts/ci/run-unit-test-lanes.sh',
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

  it('targets the web-shell join-token drift test on serve-only agent-host-client edits without widening to full web-shell', () => {
    const targetFile = 'packages/serve/src/agent-host-client.ts';
    const driftSpec =
      'packages/web-shell:client/components/workspace-agents/add-runtime-dialog.drift.test.ts';
    const driftPath =
      'packages/web-shell/client/components/workspace-agents/add-runtime-dialog.drift.test.ts';

    assert.ok(existsSync(join(REPO_ROOT, driftPath)), driftPath);

    const scope = classifyPrTestScope([mod(targetFile)], REPO_ROOT);
    assert.ok(scope.affected_workspaces.includes('packages/serve'));
    assert.ok(!scope.affected_workspaces.includes('packages/web-shell'));
    assert.ok(scope.extra_tests.includes(driftSpec));

    // Confirm file selection over the serve-only closure omits web-shell, so
    // extra_tests is what keeps the drift check active without running the full
    // web-shell suite.
    const serveOnlySelected = selectAffectedTests([targetFile], REPO_ROOT, {
      workspaces: scope.affected_workspaces,
    });
    assert.equal(serveOnlySelected.mode, 'scoped');
    assert.equal(serveOnlySelected.workspaces['packages/web-shell'], undefined);

    // When web-shell is already in the closure, extra_tests avoids duplicating
    // it because the static inline URL edge selects the drift test directly.
    const mixed = classifyPrTestScope(
      [mod(targetFile), mod('packages/web-shell/client/App.tsx')],
      REPO_ROOT,
    );
    assert.ok(mixed.affected_workspaces.includes('packages/web-shell'));
    assert.ok(!mixed.extra_tests.includes(driftSpec));

    const withWebShell = selectAffectedTests([targetFile], REPO_ROOT, {
      workspaces: ['packages/serve', 'packages/web-shell'],
    });
    assert.equal(withWebShell.mode, 'scoped');
    assert.ok(
      withWebShell.workspaces['packages/web-shell'].files.includes(driftPath),
    );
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

    // Mapped test-read Markdown (settings.md) stays scoped instead of blowing
    // up to all workspaces. packages/cli is in the closure, but the file
    // selector may run only selected tests for it, so the mapped
    // settings-docs-sync.test.ts must still be listed in extra_tests.
    const cliWithSettingsDoc = classifyPrTestScope(
      [
        mod('packages/cli/src/ui/App.tsx'),
        mod('docs/users/configuration/settings.md'),
      ],
      root,
    );
    assert.equal(cliWithSettingsDoc.run_ci_meta_tests, true);
    assert.equal(cliWithSettingsDoc.skip_unit_tests, false);
    assert.deepEqual(cliWithSettingsDoc.affected_workspaces, [
      'packages/cli',
      'packages/vscode-ide-companion',
    ]);
    assert.deepEqual(cliWithSettingsDoc.extra_tests, [
      'packages/cli:src/config/settings-docs-sync.test.ts',
      'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
      'packages/serve:src/daemon-housekeeping.degradation.test.ts',
    ]);

    // Unmapped non-doc root config files still fail closed.
    const poisoned = classifyPrTestScope(
      [mod('packages/cli/src/ui/App.tsx'), mod('tsconfig.json')],
      root,
    );
    assert.deepEqual(poisoned.affected_workspaces, []);
  });

  it('targets exact product tests for TEST_READ_MARKDOWN PRs instead of full suites (#23049)', (t) => {
    const root = createFixtureRepo(t);

    // Exact #23049 shape: AGENTS.md + CONTRIBUTING.md skips all 35 workspace
    // unit suites and no-AK integration, running only load-rules.test.ts plus
    // CI-meta helper tests (contributor-merge-gate-docs.test.mjs).
    assert.deepEqual(
      classifyPrTestScope([mod('AGENTS.md'), mod('CONTRIBUTING.md')], root),
      {
        run_ci_meta_tests: true,
        affected_workspaces: [],
        extra_tests: ['packages/cli:src/commands/review/load-rules.test.ts'],
        skip_unit_tests: true,
        skip_no_ak_integration: true,
        unit_test_only: false,
      },
    );

    // AGENTS.md alone (or with inert docs / web-shell AGENTS.md) does not need
    // CI-meta tests either — only load-rules.test.ts runs.
    assert.deepEqual(
      classifyPrTestScope(
        [
          mod('AGENTS.md'),
          mod('packages/web-shell/AGENTS.md'),
          mod('docs/guide.md'),
        ],
        root,
      ),
      {
        run_ci_meta_tests: false,
        affected_workspaces: [],
        extra_tests: ['packages/cli:src/commands/review/load-rules.test.ts'],
        skip_unit_tests: true,
        skip_no_ak_integration: true,
        unit_test_only: false,
      },
    );

    // settings.md targets settings-docs-sync.test.ts and keeps CI-meta tests
    // for pr-safety-precheck.test.mjs.
    assert.deepEqual(
      classifyPrTestScope([mod('docs/users/configuration/settings.md')], root),
      {
        run_ci_meta_tests: true,
        affected_workspaces: [],
        extra_tests: ['packages/cli:src/config/settings-docs-sync.test.ts'],
        skip_unit_tests: true,
        skip_no_ak_integration: true,
        unit_test_only: false,
      },
    );

    // generated-ui SKILL.md targets its readers and keeps CI-meta
    // tests for scripts/tests packaging assertions.
    assert.deepEqual(
      classifyPrTestScope(
        [mod('integrations/generated-ui/skills/generated-ui/SKILL.md')],
        root,
      ),
      {
        run_ci_meta_tests: true,
        affected_workspaces: [],
        extra_tests: [
          'integrations/generated-ui:src/app/surface.test.ts',
          'integrations/generated-ui:src/check.test.ts',
          'integrations/generated-ui:src/contracts.test.ts',
          'integrations/generated-ui:src/mcp.integration.test.ts',
        ],
        skip_unit_tests: true,
        skip_no_ak_integration: true,
        unit_test_only: false,
      },
    );

    // managed-agent-server/AGENTS.md is not dropped by the Java filter when
    // edited alone or beside a Java file.
    for (const files of [
      [mod('packages/managed-agent-server/AGENTS.md')],
      [
        mod('packages/managed-agent-server/AGENTS.md'),
        mod(
          'packages/managed-agent-server/control-plane/src/main/java/Foo.java',
        ),
      ],
    ]) {
      assert.deepEqual(classifyPrTestScope(files, root), {
        run_ci_meta_tests: true,
        affected_workspaces: [],
        extra_tests: ['packages/cli:src/commands/review/load-rules.test.ts'],
        skip_unit_tests: true,
        skip_no_ak_integration: true,
        unit_test_only: false,
      });
    }

    // Mixing AGENTS.md with an unrelated leaf workspace keeps the leaf scoped
    // and appends load-rules.test.ts as an extra test.
    const leafPlusAgents = classifyPrTestScope(
      [mod('packages/worker-gateway/src/index.ts'), mod('AGENTS.md')],
      root,
    );
    assert.deepEqual(leafPlusAgents, {
      run_ci_meta_tests: false,
      affected_workspaces: ['packages/worker-gateway'],
      extra_tests: [
        'packages/cli:src/commands/review/load-rules.test.ts',
        'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
      ],
      skip_unit_tests: false,
      skip_no_ak_integration: true,
      unit_test_only: false,
    });

    // A scoped Markdown edit beside a direct Core source change keeps Core's
    // file-selection scope. The Markdown path is handled outside the workspace
    // scope, so it must not fail the Core direct-source check, and its mapped
    // load-rules.test.ts stays in extra_tests because the selector may narrow
    // packages/cli to selected tests.
    assert.deepEqual(
      classifyPrTestScope(
        [mod('packages/core/src/leaf.ts'), mod('AGENTS.md')],
        root,
      ),
      {
        run_ci_meta_tests: false,
        affected_workspaces: Object.keys(DEFAULT_FIXTURE_WORKSPACES).sort(),
        extra_tests: ['packages/cli:src/commands/review/load-rules.test.ts'],
        skip_unit_tests: false,
        skip_no_ak_integration: false,
        unit_test_only: false,
      },
    );
  });

  it('keeps TEST_READ_MARKDOWN_TARGETED_TESTS in sync with live repo disk-reading tests', () => {
    // 1. Exact key parity with TEST_READ_MARKDOWN so newly added entries fail
    //    CI until mapped.
    assert.deepEqual(
      Object.keys(TEST_READ_MARKDOWN_TARGETED_TESTS).sort(),
      [...TEST_READ_MARKDOWN].sort(),
    );

    // 2. Every mapped workspace:testPath must exist on disk.
    for (const [md, specs] of Object.entries(
      TEST_READ_MARKDOWN_TARGETED_TESTS,
    )) {
      for (const spec of specs) {
        const sepIdx = spec.indexOf(':');
        assert.ok(sepIdx > 0, `invalid spec ${spec} for ${md}`);
        const ws = spec.slice(0, sepIdx);
        const rel = spec.slice(sepIdx + 1);
        const full = join(REPO_ROOT, ws, rel);
        assert.ok(existsSync(full), `missing mapped test ${spec} for ${md}`);
      }
    }

    // 3. Repo-wide fs-read drift guard: any product test reading one of the
    //    mapped Markdown files from the repository must be listed in
    //    TEST_READ_MARKDOWN_TARGETED_TESTS, and no .github/scripts or
    //    scripts/tests suite may read a NO_CI_META_TEST_MARKDOWN file from the
    //    repository root.
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
      .split('\0')
      .filter(Boolean);
    const FS_READ_RE =
      /\b(?:readFile|readFileSync|existsSync|statSync|lstatSync|accessSync|openSync|readdir|readdirSync|createReadStream)\b/;
    const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const separator = String.raw`(?:/|['"\x60]\s*,\s*['"\x60])`;

    const missingProduct = [];
    const unexpectedCiMeta = [];
    for (const tf of tracked) {
      if (
        tf === '.github/scripts/ci/classify-profile.test.mjs' ||
        tf === '.github/scripts/ci/pr-test-scope.test.mjs'
      ) {
        continue;
      }
      const isProductTest =
        (tf.startsWith('packages/') ||
          tf.startsWith('integrations/') ||
          tf.startsWith('integration-tests/')) &&
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(tf);
      const isCiMetaTest =
        (tf.startsWith('.github/scripts/') ||
          tf.startsWith('scripts/tests/')) &&
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(tf);
      if (!isProductTest && !isCiMetaTest) continue;
      if (!existsSync(join(REPO_ROOT, tf))) continue;

      const source = readFileSync(join(REPO_ROOT, tf), 'utf8');
      if (!/\.md/i.test(source) || !FS_READ_RE.test(source)) continue;

      const relTargets = new Set();
      for (const [, relative] of source.matchAll(
        /['"\x60]((?:\.\.?\/)+[^'"\x60\s]*\.md)['"\x60]/gi,
      )) {
        relTargets.add(
          posix.normalize(posix.join(posix.dirname(tf), relative)),
        );
      }

      if (isProductTest) {
        for (const [md, specs] of Object.entries(
          TEST_READ_MARKDOWN_TARGETED_TESTS,
        )) {
          const base = posix.basename(md);
          if (!source.includes(base)) continue;
          const parts = md.split('/');
          let readsRepoFile = relTargets.has(md);
          if (!readsRepoFile && parts.length >= 2) {
            const fullPat = new RegExp(
              String.raw`(?:repoRoot|REPO_ROOT|ROOT|packageRoot|projectRoot|workspaceRoot|process\.cwd\([^)]*\)|readFile(?:Sync)?\()[^;\n]{0,120}${parts.slice(-2).map(escape).join(separator)}`,
            );
            readsRepoFile = fullPat.test(source);
          } else if (!readsRepoFile && parts.length === 1) {
            const rootPat = new RegExp(
              String.raw`(?:repoRoot|REPO_ROOT|ROOT|workspaceRoot)\s*,\s*['"\x60]${escape(base)}['"\x60]`,
            );
            readsRepoFile = rootPat.test(source);
          }
          if (!readsRepoFile) continue;

          const mapped = specs.some((spec) => {
            const sepIdx = spec.indexOf(':');
            return `${spec.slice(0, sepIdx)}/${spec.slice(sepIdx + 1)}` === tf;
          });
          if (!mapped) missingProduct.push(`${md} <- ${tf}`);
        }
      }

      if (isCiMetaTest) {
        for (const md of NO_CI_META_TEST_MARKDOWN) {
          if (!source.includes(md)) continue;
          const rootPat = new RegExp(
            String.raw`(?:repoRoot|REPO_ROOT|ROOT|workspaceRoot)\s*,\s*['"\x60]${escape(md)}['"\x60]`,
          );
          if (relTargets.has(md) || rootPat.test(source)) {
            unexpectedCiMeta.push(`${md} <- ${tf}`);
          }
        }
      }
    }

    assert.deepEqual(missingProduct.sort(), []);
    assert.deepEqual(unexpectedCiMeta.sort(), []);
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
