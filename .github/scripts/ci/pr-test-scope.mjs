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
  SATELLITE_ONLY_ROOTS,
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

// Product files directly read by CI/workflow/helper meta-tests. Touching any of
// these keeps CI meta-tests enabled.
const CI_META_READ_PREFIXES = [
  'packages/core/src/skills/bundled/autofix-pr/',
  'packages/core/src/skills/bundled/review/',
  'packages/serve/src/support/commands/autofix-pr/',
  'packages/browser-use/scripts/',
  'packages/chrome-extension/config/',
  'packages/chrome-extension/scripts/',
  'integrations/generated-ui/scripts/',
  'integrations/test-failure-explorer/scripts/',
  'packages/managed-agent-server/',
  'packages/sdk-java/',
  'integration-tests/',
  'packages/web-shell/client/e2e/visuals/',
  ...SATELLITE_ONLY_ROOTS,
];

const CI_META_READ_EXACT = new Set([
  'packages/web-shell/client/styles/globals.css',
  'packages/web-shell/client/pwa-registration.ts',
  'packages/web-shell/client/sw.js',
  'packages/web-shell/client/e2e/utils/sessionListDensityFixture.ts',
  'packages/web-shell/playwright.config.ts',
  'packages/web-shell/playwright.visuals.config.ts',
  'packages/cli/src/commands/review/lib/prebuild.ts',
  'packages/cli/src/commands/review/lib/sandbox-trust.ts',
  'packages/cli/src/commands/review/lib/sandboxed-exec.ts',
  'packages/cli/src/commands/review/run.ts',
  'packages/cli/src/ui/utils/textUtils.ts',
  'packages/core/src/utils/errorParsing.ts',
  'packages/audio-capture/install.js',
  'packages/browser-use/build.mjs',
]);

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

// Workspaces whose changes fan out broadly across the monorepo (including
// non-manifest consumers); keep full workspace unit tests when touched directly
// or reached by production changes.
const FULL_SUITE_TRIGGER_WORKSPACES = new Set(['packages/core']);

// Audited non-manifest reverse runtime edges (consumer loads source directly
// or tests cross-package contracts without a direct manifest dependency).
// Note: packages/core is deliberately NOT listed here — the sole core test that
// reads packages/web-shell is targeted via EXTRA_TARGETED_TESTS below so
// upstream packages (acp-bridge, acp-protocol, sdk-typescript, channels/*) do
// not transitively trip FULL_SUITE_TRIGGER_WORKSPACES.
const EXTRA_REVERSE_EDGES = {
  'packages/web-shell': ['packages/cli', 'packages/serve'],
};

// Audited cross-package single-file unit tests executed when a workspace is in
// the affected closure and the test's own workspace is not already running full.
const EXTRA_TARGETED_TESTS = {
  'packages/web-shell': [
    'packages/core:src/managed-runtime/managed-event-envelope.test.ts',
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
  if (!VALID_CHANGE_STATUSES.has(status) || typeof filename !== 'string') {
    return false;
  }
  if (status === 'renamed' && typeof previous !== 'string') return false;
  return true;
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
  for (const dir of closure) {
    for (const spec of EXTRA_TARGETED_TESTS[dir] ?? []) {
      const ws = spec.slice(0, spec.indexOf(':'));
      if (!runningFull.has(ws)) extras.add(spec);
    }
  }
  for (const spec of extraCandidates) {
    const ws = spec.slice(0, spec.indexOf(':'));
    if (!runningFull.has(ws)) extras.add(spec);
  }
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

  // Separate web-shell E2E paths mixed with other workspace changes so adding a
  // Playwright spec beside a serve/cli fix does not blow up workspace scoping.
  const e2eExtraCandidates = [];
  const workspacePaths = [];
  for (const path of tsCodePaths) {
    if (isWebShellE2ePath(path)) {
      if (WEB_SHELL_E2E_UNIT_TESTED_FILES.has(path)) {
        e2eExtraCandidates.push(WEB_SHELL_MOCK_DAEMON_TEST);
      }
      continue;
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

  // If the closure reaches a foundation workspace like packages/core, keep the
  // full unit suite (still benefiting from skipping CI meta-tests).
  for (const fullTrigger of FULL_SUITE_TRIGGER_WORKSPACES) {
    if (closure.has(fullTrigger)) {
      return {
        run_ci_meta_tests: runCiMetaTests,
        affected_workspaces: [],
        extra_tests: [],
        skip_unit_tests: false,
        skip_no_ak_integration: false,
        unit_test_only: false,
      };
    }
  }

  const affectedTestable = [...closure]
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
    e2eExtraCandidates,
  );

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
