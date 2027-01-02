/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspacePackageJsonPaths } from '../../../scripts/workspaces.js';
import {
  CI_META_READ_EXACT,
  CI_META_READ_MARKDOWN,
  CI_META_READ_PREFIXES,
  CI_PROFILES,
  GITHUB_CI_ONLY_FILES,
  TEST_READ_MARKDOWN,
  classifyChangedFiles,
  isInertMarkdownFile,
  isJavaOnlyFile,
  isSatelliteOnlyFile,
} from './classify-profile.mjs';

const VALID_CHANGE_STATUSES = new Set([
  'added',
  'modified',
  'removed',
  'renamed',
]);

const GITHUB_METADATA = new Set([
  '.github/dependabot.yml',
  '.github/issue-owners.json',
  '.github/pull_request_template.md',
  '.github/release.yml',
  '.github/spam-blocklist.txt',
]);

function isCiTestOrMetadata(path) {
  if (path.startsWith('scripts/tests/')) return true;
  if (!path.startsWith('.github/')) return false;
  return (
    GITHUB_METADATA.has(path) ||
    path.startsWith('.github/assets/') ||
    path.startsWith('.github/ISSUE_TEMPLATE/') ||
    classifyChangedFiles([path]) !== CI_PROFILES.FULL
  );
}

// Workspaces whose runtime changes can affect the required no-AK integration
// test suite (CLI, daemon/serve, SDK, ACP, transcript, web-shell/templates,
// core, or mem0 integration tests).
const NO_AK_INTEGRATION_WORKSPACES = new Set([
  'packages/core',
  'packages/cli',
  'packages/serve',
  'packages/acp-bridge',
  'packages/acp-protocol',
  'packages/sdk-typescript',
  'packages/sdk-protocol',
  'packages/web-templates',
  'packages/web-shell',
  'packages/settings',
  'packages/qwen-live',
  'packages/network-policy',
  'packages/browser-use',
  'integrations/generated-ui',
  'integrations/external-context-mem0',
]);

function isDirectCoreSourceChange({ status, filename }) {
  return (
    (status === 'added' || status === 'modified') &&
    /^packages\/core\/src\/.+\.[cm]?[jt]sx?$/.test(filename) &&
    filename !== 'packages/core/src/index.ts' &&
    !/\.d\.[cm]?ts$/.test(filename) &&
    !/\/(?:__mocks__|__fixtures__|fixtures|__snapshots__|e2e)\//.test(filename)
  );
}

// Audited non-manifest reverse runtime edges (consumer loads source directly
// or tests cross-package contracts without a direct manifest dependency).
// Note: packages/core is deliberately NOT listed here — the sole core test that
// reads packages/web-shell is targeted via CROSS_WORKSPACE_SCAN_TESTS below so
// upstream packages (acp-bridge, acp-protocol, sdk-typescript, channels/*) do
// not transitively trigger the full Core suite.
const EXTRA_REVERSE_EDGES = {
  'packages/web-shell': ['packages/cli', 'packages/serve'],
};

// Audited cross-package filesystem scanners, run as targeted single-file tests
// when a workspace they scan is in the affected closure and their own workspace
// is not already running full. The file selector force-runs a scanner only
// inside a workspace CI already scoped, but a serve-only closure never scopes
// packages/core and a cli-only one never scopes packages/serve, so these need
// the extra-test channel. `workspaces: null` walks every workspace.
const CROSS_WORKSPACE_SCAN_TESTS = [
  {
    spec: 'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
    workspaces: null,
  },
  {
    // It also walks core and serve sources, but a closure holding either
    // already scopes packages/serve. acp-bridge stays listed so the guard
    // outlives serve's dependency on it.
    spec: 'packages/serve:src/daemon-housekeeping.degradation.test.ts',
    workspaces: ['packages/cli', 'packages/acp-bridge'],
  },
];

// Audited single-file cross-package drift tests whose owning workspace is
// outside the edited file's manifest dependency closure (for example a
// web-shell drift test reading a serve source file by relative path).
const CROSS_WORKSPACE_FILE_TESTS = {
  'packages/serve/src/agent-host-client.ts': [
    'packages/web-shell:client/components/workspace-agents/add-runtime-dialog.drift.test.ts',
  ],
};

// Non-`src/` test, E2E, and conformance directories owned by specific
// workspaces.
const EXTRA_WORKSPACE_SOURCE_PREFIXES = {
  'packages/sdk-typescript': ['packages/sdk-typescript/test/'],
  'packages/acp-protocol': ['packages/acp-protocol/conformance/'],
  'packages/qwen': ['packages/qwen/e2e/'],
  'packages/cua-driver/typescript': ['packages/cua-driver/typescript/test/'],
  'integrations/external-context-mem0': [
    'integrations/external-context-mem0/test/',
  ],
};

// Exact product Vitest files that read each TEST_READ_MARKDOWN file from disk.
// Guarded by a repo-wide fs-read drift test in pr-test-scope.test.mjs so any
// new product test reading one of these Markdown files fails CI until mapped.
export const TEST_READ_MARKDOWN_TARGETED_TESTS = {
  '.github/pull_request_template.md': [
    'packages/core:src/utils/github-pr-template.test.ts',
  ],
  'AGENTS.md': ['packages/cli:src/commands/review/load-rules.test.ts'],
  'CLAUDE.md': [],
  'docs/users/configuration/settings.md': [
    'packages/cli:src/config/settings-docs-sync.test.ts',
  ],
  'integrations/generated-ui/README.md': [
    'integrations/generated-ui:src/check.test.ts',
    'integrations/generated-ui:src/contracts.test.ts',
  ],
  'integrations/generated-ui/skills/generated-ui/SKILL.md': [
    'integrations/generated-ui:src/app/surface.test.ts',
    'integrations/generated-ui:src/check.test.ts',
    'integrations/generated-ui:src/contracts.test.ts',
    'integrations/generated-ui:src/mcp.integration.test.ts',
  ],
  'integrations/test-failure-explorer/skills/test-failure-explorer/SKILL.md': [
    'integrations/test-failure-explorer:src/mcp.integration.test.ts',
  ],
  'packages/managed-agent-server/AGENTS.md': [
    'packages/cli:src/commands/review/load-rules.test.ts',
  ],
  'packages/web-shell/AGENTS.md': [
    'packages/cli:src/commands/review/load-rules.test.ts',
  ],
};

// Root Markdown files that are read by product Vitest suites (mapped above)
// but NOT read from disk by any .github/scripts helper or scripts/tests suite.
// Verified by the repo-wide fs-read drift guard in pr-test-scope.test.mjs.
export const NO_CI_META_TEST_MARKDOWN = new Set(['AGENTS.md', 'CLAUDE.md']);

function isScopedMarkdownPath(path) {
  if (Object.hasOwn(TEST_READ_MARKDOWN_TARGETED_TESTS, path)) return true;
  if (CI_META_READ_MARKDOWN.has(path)) return true;
  return GITHUB_CI_ONLY_FILES.has(path) && /\.md$/i.test(path);
}

function collectScopedMarkdownExtraTests(paths) {
  const extras = new Set();
  for (const path of paths) {
    if (Object.hasOwn(TEST_READ_MARKDOWN_TARGETED_TESTS, path)) {
      for (const spec of TEST_READ_MARKDOWN_TARGETED_TESTS[path]) {
        extras.add(spec);
      }
    }
  }
  return [...extras].sort();
}

const WEB_SHELL_E2E_CONFIG_FILES = new Set([
  'packages/web-shell/playwright.config.ts',
  'packages/web-shell/playwright.visuals.config.ts',
]);

// Files in web-shell's E2E layer that are directly asserted by
// packages/web-shell/client/mockDaemon-fixture.test.ts.
const WEB_SHELL_E2E_UNIT_TESTED_FILES = new Set([
  'packages/web-shell/playwright.config.ts',
  'packages/web-shell/client/e2e/utils/global-setup.ts',
]);

const WEB_SHELL_MOCK_DAEMON_TEST =
  'packages/web-shell:client/mockDaemon-fixture.test.ts';

const UNIT_TEST_FILE_RE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__snapshots__\/)/;

function isValidEntry(entry) {
  const { status, filename, previous_filename: previous } = entry ?? {};
  if (!VALID_CHANGE_STATUSES.has(status)) return false;
  const paths = status === 'renamed' ? [filename, previous] : [filename];
  return paths.every(
    (path) =>
      typeof path === 'string' &&
      !path.includes('\\') &&
      path.split('/').every((part) => part && part !== '.' && part !== '..'),
  );
}

function entryPaths(entry) {
  return entry.status === 'renamed'
    ? [entry.filename, entry.previous_filename]
    : [entry.filename];
}

function isInertDocsEntry(entry) {
  if (!isValidEntry(entry)) return false;
  return entryPaths(entry).every(isInertMarkdownFile);
}

function isNonTsIgnoredEntry(entry) {
  if (!isValidEntry(entry)) return false;
  const paths = entryPaths(entry);
  if (paths.some((path) => TEST_READ_MARKDOWN.has(path))) return false;
  return paths.every(isJavaOnlyFile) || paths.every(isSatelliteOnlyFile);
}

function isWebShellE2ePath(path) {
  return (
    path.startsWith('packages/web-shell/client/e2e/') ||
    WEB_SHELL_E2E_CONFIG_FILES.has(path)
  );
}

function isProductTreePath(path) {
  return (
    path.startsWith('packages/') ||
    path.startsWith('integrations/') ||
    path.startsWith('integration-tests/')
  );
}

function isManifestPath(path) {
  return (
    path === 'package.json' ||
    path.endsWith('/package.json') ||
    path.endsWith('/qwen-extension.json')
  );
}

function needsCiMetaTestsForPath(path) {
  if (NO_CI_META_TEST_MARKDOWN.has(path)) return false;
  if (!isProductTreePath(path)) return true;
  if (isManifestPath(path)) return true;
  if (CI_META_READ_EXACT.has(path)) return true;
  return CI_META_READ_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function isWorkspaceSourcePath(dir, path) {
  if (isManifestPath(path)) return false;
  if (dir === 'packages/web-shell') {
    return (
      path.startsWith('packages/web-shell/client/') &&
      !path.startsWith('packages/web-shell/client/e2e/')
    );
  }
  if (path.startsWith(`${dir}/src/`)) return true;
  const extras = EXTRA_WORKSPACE_SOURCE_PREFIXES[dir];
  return Boolean(extras?.some((prefix) => path.startsWith(prefix)));
}

function loadWorkspaceGraph(root) {
  const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const rootPkg = read('package.json');
  const manifests = getWorkspacePackageJsonPaths(root, rootPkg.workspaces);
  const dirs = [];
  const nameToDir = new Map();
  const manifestsByDir = new Map();

  for (const manifestPath of manifests) {
    const dir = manifestPath.slice(0, -'/package.json'.length);
    const pkg = read(manifestPath);
    dirs.push(dir);
    manifestsByDir.set(dir, pkg);
    if (pkg.name) nameToDir.set(pkg.name, dir);
  }

  const reverseDeps = new Map(dirs.map((d) => [d, new Set()]));
  for (const [dir, pkg] of manifestsByDir.entries()) {
    for (const section of [
      pkg.dependencies,
      pkg.devDependencies,
      pkg.peerDependencies,
      pkg.optionalDependencies,
    ]) {
      if (!section) continue;
      for (const depName of Object.keys(section)) {
        const depDir = nameToDir.get(depName);
        if (depDir && reverseDeps.has(depDir)) {
          reverseDeps.get(depDir).add(dir);
        }
      }
    }
  }

  for (const [fromDir, targets] of Object.entries(EXTRA_REVERSE_EDGES)) {
    const set = reverseDeps.get(fromDir);
    if (!set) continue;
    for (const target of targets) {
      if (manifestsByDir.has(target)) set.add(target);
    }
  }

  // Longest directory prefix first so nested workspaces claim their files.
  const dirsBySpecificity = [...dirs].sort((a, b) => b.length - a.length);
  return { dirsBySpecificity, manifestsByDir, reverseDeps };
}

function findOwningWorkspace(path, dirsBySpecificity) {
  return (
    dirsBySpecificity.find((dir) => isWorkspaceSourcePath(dir, path)) ?? ''
  );
}

function collectExtraTests(closure, affectedTestable, extraCandidates = []) {
  const runningFull = new Set(affectedTestable);
  const extras = new Set();
  const add = (spec) => {
    if (!runningFull.has(spec.slice(0, spec.indexOf(':')))) extras.add(spec);
  };
  for (const { spec, workspaces } of CROSS_WORKSPACE_SCAN_TESTS) {
    if (!workspaces || workspaces.some((dir) => closure.has(dir))) add(spec);
  }
  for (const spec of extraCandidates) add(spec);
  return [...extras].sort();
}

/**
 * Classifies a PR's changed files (trusted base compare API entries) into:
 * - run_ci_meta_tests: whether workflow/helper meta-tests need to run
 * - affected_workspaces: scoped workspace dirs for unit tests ([] = full suite)
 * - extra_tests: targeted `workspace:testPath` entries to run beside scoped suites
 * - skip_unit_tests: whether all workspace unit suites can be skipped
 * - skip_no_ak_integration: whether no-AK integration tests can be skipped
 * - unit_test_only: whether every non-doc change is a workspace unit test
 */
export function classifyPrTestScope(files, root) {
  const failClosed = {
    run_ci_meta_tests: true,
    affected_workspaces: [],
    extra_tests: [],
    skip_unit_tests: false,
    skip_no_ak_integration: false,
    unit_test_only: false,
  };

  // GitHub compare API caps at 300 entries; fail closed on empty or truncated.
  if (!Array.isArray(files) || !files.length || files.length >= 300) {
    return failClosed;
  }
  if (!files.every(isValidEntry)) {
    return failClosed;
  }

  const codeFiles = files.filter((entry) => !isInertDocsEntry(entry));
  if (!codeFiles.length) {
    return failClosed;
  }

  const allCodePaths = codeFiles.flatMap(entryPaths);
  const runCiMetaTests = allCodePaths.some(needsCiMetaTestsForPath);

  // Dedicated lightweight scope: PRs touching only audited test-read /
  // CI-meta / helper-read Markdown (e.g. AGENTS.md + CONTRIBUTING.md,
  // settings.md, pull_request_template.md) skip all 35 workspace unit suites
  // and no-AK integration, running only the exact mapped product Vitest files
  // via extra_tests (plus CI-meta tests when needed).
  if (allCodePaths.every(isScopedMarkdownPath)) {
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: [],
      extra_tests: collectScopedMarkdownExtraTests(allCodePaths),
      skip_unit_tests: true,
      skip_no_ak_integration: true,
      unit_test_only: false,
    };
  }

  // Some scripts/tests suites need dist, but none exercise the no-AK runtime.
  if (allCodePaths.every(isCiTestOrMetadata)) {
    return { ...failClosed, skip_no_ak_integration: true };
  }

  // Pure Java and satellite-tree files are tested by their dedicated workflows
  // and scripts/tests (kept active via run_ci_meta_tests), so ignore them when
  // computing the TypeScript workspace test scope.
  const tsCodeFiles = codeFiles.filter((entry) => !isNonTsIgnoredEntry(entry));
  const hasIgnoredNonTsFiles = tsCodeFiles.length < codeFiles.length;
  if (!tsCodeFiles.length) {
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: [],
      extra_tests: [],
      skip_unit_tests: false,
      skip_no_ak_integration: false,
      unit_test_only: false,
    };
  }

  const tsCodePaths = tsCodeFiles.flatMap(entryPaths);

  // Also handle Java/satellite PRs mixed only with scoped Markdown (e.g.
  // packages/managed-agent-server/AGENTS.md + a Java file).
  if (tsCodePaths.every(isScopedMarkdownPath)) {
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: [],
      extra_tests: collectScopedMarkdownExtraTests(tsCodePaths),
      skip_unit_tests: true,
      skip_no_ak_integration: true,
      unit_test_only: false,
    };
  }

  // Dedicated lightweight scope: web-shell Playwright E2E / config-only PRs
  // keep test_build + web_shell_e2e_smoke and skip unit suites + no-AK
  // (running mockDaemon-fixture.test.ts only when global-setup.ts or
  // playwright.config.ts changed).
  if (tsCodePaths.every(isWebShellE2ePath)) {
    const extraTests = tsCodePaths.some((p) =>
      WEB_SHELL_E2E_UNIT_TESTED_FILES.has(p),
    )
      ? [WEB_SHELL_MOCK_DAEMON_TEST]
      : [];
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: [],
      extra_tests: extraTests,
      skip_unit_tests: true,
      skip_no_ak_integration: true,
      unit_test_only: false,
    };
  }

  // Dedicated lightweight scope: integration-tests/**-only PRs skip workspace
  // unit tests while keeping test_build + integration_no_ak (+
  // typecheck:integration).
  if (tsCodePaths.every((p) => p.startsWith('integration-tests/'))) {
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: [],
      extra_tests: [],
      skip_unit_tests: true,
      skip_no_ak_integration: false,
      unit_test_only: false,
    };
  }

  const { dirsBySpecificity, manifestsByDir, reverseDeps } =
    loadWorkspaceGraph(root);

  // Separate web-shell E2E and scoped Markdown paths mixed with other
  // workspace changes so adding a Playwright spec or AGENTS.md/CONTRIBUTING.md
  // edit beside a serve/cli fix does not blow up workspace scoping.
  const extraCandidates = [];
  const workspacePaths = [];
  for (const path of tsCodePaths) {
    if (isWebShellE2ePath(path)) {
      if (WEB_SHELL_E2E_UNIT_TESTED_FILES.has(path)) {
        extraCandidates.push(WEB_SHELL_MOCK_DAEMON_TEST);
      }
      continue;
    }
    if (isScopedMarkdownPath(path)) {
      for (const spec of collectScopedMarkdownExtraTests([path])) {
        extraCandidates.push(spec);
      }
      continue;
    }
    if (Object.hasOwn(CROSS_WORKSPACE_FILE_TESTS, path)) {
      extraCandidates.push(...CROSS_WORKSPACE_FILE_TESTS[path]);
    }
    workspacePaths.push(path);
  }

  // Every remaining TS code file must belong to a known workspace's source tree
  // to qualify for workspace-scoped unit testing.
  const touchedWorkspaces = new Set();
  for (const path of workspacePaths) {
    const owner = findOwningWorkspace(path, dirsBySpecificity);
    if (!owner) {
      return {
        run_ci_meta_tests: runCiMetaTests,
        affected_workspaces: [],
        extra_tests: [],
        skip_unit_tests: false,
        skip_no_ak_integration: false,
        unit_test_only: false,
      };
    }
    touchedWorkspaces.add(owner);
  }

  const unitTestOnly =
    !hasIgnoredNonTsFiles &&
    !runCiMetaTests &&
    workspacePaths.length === tsCodePaths.length &&
    workspacePaths.every((path) => UNIT_TEST_FILE_RE.test(path));

  if (unitTestOnly) {
    // Pure unit-test changes inside workspace source trees need only the
    // owning workspace(s) and no CLI/daemon no-AK integration rerun.
    const testable = [...touchedWorkspaces].sort();
    const allHaveTestCi = testable.every((dir) =>
      Boolean(manifestsByDir.get(dir)?.scripts?.['test:ci']),
    );
    if (!allHaveTestCi || !testable.length) {
      return {
        run_ci_meta_tests: runCiMetaTests,
        affected_workspaces: [],
        extra_tests: [],
        skip_unit_tests: false,
        skip_no_ak_integration: false,
        unit_test_only: false,
      };
    }
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: testable,
      extra_tests: [],
      skip_unit_tests: false,
      skip_no_ak_integration: true,
      unit_test_only: true,
    };
  }

  // Production source changes: compute transitive reverse-dependency closure.
  const closure = new Set(touchedWorkspaces);
  const queue = [...touchedWorkspaces];
  while (queue.length) {
    const cur = queue.pop();
    for (const consumer of reverseDeps.get(cur) ?? []) {
      if (!closure.has(consumer)) {
        closure.add(consumer);
        queue.push(consumer);
      }
    }
  }

  // Core has consumers outside the manifest closure. Let the file selector
  // inspect every testable workspace, so a missing selection also runs them all.
  // Scoped Markdown and web-shell E2E paths are already handled outside the
  // workspace scope (mapped extra_tests, Playwright lane), so they must not
  // veto Core's direct-source eligibility: one AGENTS.md edit beside a Core fix
  // used to fail this check and hand back the full suites it just scoped.
  const coreScopeEntries = codeFiles.filter(
    (entry) =>
      !entryPaths(entry).some(
        (path) => isScopedMarkdownPath(path) || isWebShellE2ePath(path),
      ),
  );
  const reachesCore = closure.has('packages/core');
  if (
    reachesCore &&
    (!coreScopeEntries.every(isDirectCoreSourceChange) ||
      !manifestsByDir.get('packages/core')?.scripts?.['test:ci'])
  ) {
    return { ...failClosed, run_ci_meta_tests: runCiMetaTests };
  }

  const candidates = reachesCore ? manifestsByDir.keys() : closure;
  const affectedTestable = [...candidates]
    .filter((dir) => Boolean(manifestsByDir.get(dir)?.scripts?.['test:ci']))
    .sort();

  if (!affectedTestable.length) {
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: [],
      extra_tests: [],
      skip_unit_tests: false,
      skip_no_ak_integration: false,
      unit_test_only: false,
    };
  }

  const touchesNoAkSurface = [...closure].some((dir) =>
    NO_AK_INTEGRATION_WORKSPACES.has(dir),
  );
  const extraTests = collectExtraTests(
    closure,
    affectedTestable,
    extraCandidates,
  );
  // The file selector can narrow an affected workspace to `selected` tests, so
  // a mapped Markdown reader must stay in extra_tests even when its workspace
  // is in the closure; `collectExtraTests` only treats the closure as full.
  for (const path of tsCodePaths.filter(isScopedMarkdownPath)) {
    for (const spec of TEST_READ_MARKDOWN_TARGETED_TESTS[path] ?? []) {
      if (!extraTests.includes(spec)) extraTests.push(spec);
    }
  }
  extraTests.sort();

  return {
    run_ci_meta_tests: runCiMetaTests,
    affected_workspaces: affectedTestable,
    extra_tests: extraTests,
    skip_unit_tests: false,
    skip_no_ak_integration: !touchesNoAkSurface,
    unit_test_only: false,
  };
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
  const raw = readFileSync(0, 'utf8');
  const parsed = raw.trim() ? JSON.parse(raw) : [];
  const result = classifyPrTestScope(parsed, root);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
