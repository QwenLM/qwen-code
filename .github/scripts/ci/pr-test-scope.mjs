/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspacePackageJsonPaths } from '../../../scripts/workspaces.js';
import { CI_PROFILES, classifyChangedFiles } from './classify-profile.mjs';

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
  'integration-tests/terminal-capture/',
];

const CI_META_READ_EXACT = new Set([
  'packages/web-shell/client/styles/globals.css',
  'packages/web-shell/client/pwa-registration.ts',
  'packages/web-shell/client/sw.js',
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
const EXTRA_REVERSE_EDGES = {
  'packages/serve': ['packages/cli'],
  'packages/web-shell': [
    'packages/web-templates',
    'packages/vscode-ide-companion',
    'packages/cli',
    'packages/serve',
    'packages/core',
  ],
};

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
  return classifyChangedFiles([entry]) === CI_PROFILES.DOCS_ONLY;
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
  return path.startsWith(`${dir}/src/`);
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

/**
 * Classifies a PR's changed files (trusted base compare API entries) into:
 * - run_ci_meta_tests: whether workflow/helper meta-tests need to run
 * - affected_workspaces: scoped workspace dirs for unit tests ([] = full suite)
 * - skip_no_ak_integration: whether no-AK integration tests can be skipped
 * - unit_test_only: whether every non-doc change is a workspace unit test
 */
export function classifyPrTestScope(files, root) {
  const failClosed = {
    run_ci_meta_tests: true,
    affected_workspaces: [],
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

  const { dirsBySpecificity, manifestsByDir, reverseDeps } =
    loadWorkspaceGraph(root);

  // Every code file must belong to a known workspace's source tree to qualify
  // for workspace-scoped unit testing.
  const touchedWorkspaces = new Set();
  for (const path of allCodePaths) {
    const owner = findOwningWorkspace(path, dirsBySpecificity);
    if (!owner) {
      return {
        run_ci_meta_tests: runCiMetaTests,
        affected_workspaces: [],
        skip_no_ak_integration: false,
        unit_test_only: false,
      };
    }
    touchedWorkspaces.add(owner);
  }

  const unitTestOnly = allCodePaths.every((path) =>
    UNIT_TEST_FILE_RE.test(path),
  );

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
        skip_no_ak_integration: false,
        unit_test_only: false,
      };
    }
    return {
      run_ci_meta_tests: runCiMetaTests,
      affected_workspaces: testable,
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
      skip_no_ak_integration: false,
      unit_test_only: false,
    };
  }

  const touchesNoAkSurface = [...closure].some((dir) =>
    NO_AK_INTEGRATION_WORKSPACES.has(dir),
  );

  return {
    run_ci_meta_tests: runCiMetaTests,
    affected_workspaces: affectedTestable,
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
