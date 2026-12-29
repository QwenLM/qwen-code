#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isCiMetaOnlyScriptTest } from './select-scripts-tests.mjs';

export const CI_PROFILES = {
  DOCS_ONLY: 'docs_only',
  GITHUB_CI_ONLY: 'github_ci_only',
  CI_META_ONLY: 'ci_meta_only',
  JAVA_ONLY: 'java_only',
  HARNESS_ONLY: 'harness_only',
  FULL: 'full',
};

// The Java packages build and test in sdk-java.yml and managed-agent-gate.yml.
// A change confined to them needs Lint & Static and the scripts/tests suites
// (seventeen+ of them read these trees), not the TypeScript build, unit shards
// or browser lanes. The carve-outs are the exact paths TypeScript Vitest suites
// read from disk at run time: the OpenAPI contracts, cross-language parity Java
// constants, and verification test resource fixtures.
const JAVA_ONLY_ROOTS = [
  'packages/managed-agent-server/',
  'packages/sdk-java/',
];
const JAVA_FILES_READ_BY_TYPESCRIPT = [
  'packages/managed-agent-server/contracts/src/main/resources/openapi/',
  'packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/workspace/WorkspaceToolProfiles.java',
  'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/extensions/DefaultManagedExtensionPermissionPolicy.java',
  'packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ManagedLoopSkill.java',
  'packages/managed-agent-server/verification/src/test/resources/',
];

export function isJavaOnlyFile(file) {
  const normalized = file.replace(/\\/g, '/');
  return (
    JAVA_ONLY_ROOTS.some((root) => normalized.startsWith(root)) &&
    !JAVA_FILES_READ_BY_TYPESCRIPT.some((root) => normalized.startsWith(root))
  );
}

// Non-workspace satellite trees with dedicated workflows (sdk-python.yml,
// mobile-shell.yml, live-host.yml, desktop-packaging-check.yml,
// docs-page-action.yml) or deployment-only assets (deploy/) that no TypeScript
// workspace unit or no-AK integration test reads from disk.
export const SATELLITE_ONLY_ROOTS = [
  'packages/sdk-python/',
  'packages/mobile-shell/',
  'packages/desktop/',
  'packages/live-host/',
  'packages/cua-driver/python/',
  'docs-site/',
  'deploy/',
];

// Product inputs read directly by CI tests need both scope checks to agree.
export const CI_META_READ_PREFIXES = [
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

export const CI_META_READ_EXACT = new Set([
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
  'integrations/generated-ui/skills/generated-ui/SKILL.md',
]);

// Satellite paths directly verified by full-only lint checks in ci.yml
// (`scripts/check-desktop-isolation.js` verifies Gradle wrapper SHA-256).
const SATELLITE_FILES_CHECKED_BY_FULL_LINT = [
  'packages/mobile-shell/gradle/wrapper/',
];

export function isSatelliteOnlyFile(file) {
  const normalized = file.replace(/\\/g, '/');
  return (
    SATELLITE_ONLY_ROOTS.some((root) => normalized.startsWith(root)) &&
    !SATELLITE_FILES_CHECKED_BY_FULL_LINT.some((root) =>
      normalized.startsWith(root),
    )
  );
}

// packages/qwen and the Harness packages it builds on are leaves of the
// workspace graph: nothing else imports them, so a change confined to them
// runs harness-ci.yml instead of the full TypeScript lanes. Harness sync PRs
// also move the lockfile and .pnpmfile.mjs, which stay lite only beside a
// Harness change; on their own they keep the full profile.
const HARNESS_ONLY_ROOTS = ['packages/harness/', 'packages/qwen/'];
const HARNESS_DEPENDENCY_FILES = new Set(['pnpm-lock.yaml', '.pnpmfile.mjs']);
const HARNESS_DEPENDENCY = 'harness_dependency';

function isHarnessOnlyFile(file) {
  const normalized = file.replace(/\\/g, '/');
  return HARNESS_ONLY_ROOTS.some((root) => normalized.startsWith(root));
}

// Membership skips application tests while keeping full-effort automatic
// review (only docs_only downgrades review). Add a path only when the
// dep-free helper lane (actionlint/yamllint/helper tests) covers it, or no
// lane needs to cover it at all.
export const GITHUB_CI_ONLY_FILES = new Set([
  '.github/CODEOWNERS',
  '.github/actionlint.yaml',
  '.github/scripts/pr-safety-precheck.mjs',
  '.github/scripts/pr-safety-precheck.test.mjs',
  '.github/scripts/pr-safety-precheck.workflow.test.mjs',
  '.github/scripts/update-ecs-runner-qwen-workflow.test.mjs',
  '.github/workflows/qwen-pr-safety-precheck.yml',
  '.github/workflows/update-ecs-runner-qwen.yml',
  // Read directly by pr-safety-precheck.test.mjs (runs in the dep-free helper
  // lane on github_ci_only/full, skipped on docs_only). settings.md is also
  // read by packages/cli/src/config/settings-docs-sync.test.ts (full-only),
  // so it lives in TEST_READ_MARKDOWN instead.
  'docs/users/features/headless.md',
  // Read directly by contributor-merge-gate-docs.test.mjs (dep-free helper
  // lane on github_ci_only/full, skipped on docs_only).
  'CONTRIBUTING.md',
  'docs/developers/contributing.md',
]);

// Core CI, E2E, security, and product-read workflow definitions stay on the
// full profile so changes to the build/test/security gate itself always
// self-test end to end.
const CORE_CI_WORKFLOWS = new Set([
  '.github/workflows/ci.yml',
  '.github/workflows/e2e.yml',
  '.github/workflows/codeql.yml',
  // Read from disk by packages/cli/src/commands/review/lib/review-footer.test.ts.
  '.github/workflows/qwen-autofix.yml',
]);

// Core CI gate, classifier, runner, and product-read scripts stay on the full
// profile so edits to the gate/runner itself always execute full self-tests.
const CORE_CI_SCRIPTS = new Set([
  '.github/scripts/ci/build-cache-key.sh',
  '.github/scripts/ci/classify-platform-sensitivity.mjs',
  '.github/scripts/ci/classify-platform-sensitivity.test.mjs',
  '.github/scripts/ci/classify-pr-profile.sh',
  '.github/scripts/ci/classify-pr-profile.test.mjs',
  '.github/scripts/ci/classify-profile.mjs',
  '.github/scripts/ci/classify-profile.test.mjs',
  '.github/scripts/ci/classify-web-shell-smoke.mjs',
  '.github/scripts/ci/classify-web-shell-smoke.test.mjs',
  '.github/scripts/ci/classify-comment-only.mjs',
  '.github/scripts/ci/comment-only-diff.mjs',
  '.github/scripts/ci/comment-only-diff.test.mjs',
  '.github/scripts/ci/isolated-workspace.mjs',
  '.github/scripts/ci/lint-needs-install.mjs',
  '.github/scripts/ci/lint-needs-install.test.mjs',
  '.github/scripts/ci/merge-base-tip.sh',
  '.github/scripts/ci/pr-test-scope.mjs',
  '.github/scripts/ci/pr-test-scope.test.mjs',
  '.github/scripts/ci/reap-isolated-home.sh',
  '.github/scripts/ci/resolve-affected-shard.mjs',
  '.github/scripts/ci/run-in-isolated-netns.sh',
  '.github/scripts/ci/run-unit-test-lanes.sh',
  '.github/scripts/ci/run-unit-test-lanes.test.mjs',
  '.github/scripts/ci/select-scripts-tests.mjs',
  '.github/scripts/ci/select-scripts-tests.test.mjs',
  '.github/scripts/check-ci-budget.mjs',
  '.github/scripts/check-disk-floor.sh',
  '.github/scripts/check-harness-direct-edits.mjs',
  '.github/scripts/check-host-load.sh',
  '.github/scripts/check-lint-gate-freshness.mjs',
  '.github/scripts/check-test-duration.mjs',
  '.github/scripts/check-test-file-size.mjs',
  '.github/scripts/check-test-growth.mjs',
  '.github/scripts/check-workflow-size.sh',
  '.github/scripts/ecs-runner/check-font-baseline.sh',
  // Read from disk by packages/channels/github/src/pr-ci-failure.test.ts.
  '.github/scripts/ci-flaky-rerun.mjs',
  // Read from disk by packages/cli/src/commands/review/lib/sandboxed-exec.test.ts.
  '.github/scripts/ensure-tiered-review-cli.sh',
]);

function isDocsOnlyFile(file) {
  const normalized = file.replace(/\\/g, '/');
  return (
    // .md ONLY: MDX pages are executable (imported components, expressions)
    // and keep the full profile with its runtime/build failure surface.
    /^docs\/.+\.md$/i.test(normalized) ||
    // Extensionless or known-inert documentation extensions ONLY: the open
    // `(?:\.[^/]*)?` form classified executable files named after reserved
    // prose basenames (README.js, SECURITY.ts, LICENSE.sh) as docs, which
    // would downgrade an automatic review over runnable code. MDX is
    // excluded here for the same reason it is above.
    /^(?:README|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|SUPPORT|LICENSE|NOTICE)(?:\.(?:md|txt|rst))?$/i.test(
      normalized,
    )
  );
}

// Markdown read from disk by product Vitest suites under packages/,
// integrations/, or integration-tests/. Those suites run only on the full
// profile, so these files keep full.
export const TEST_READ_MARKDOWN = new Set([
  // Named by scripts/tests/e2e-workflow.test.js and path-joined in
  // packages/core/src/utils/github-pr-template*.test.ts.
  '.github/pull_request_template.md',
  'AGENTS.md',
  'CLAUDE.md',
  'docs/users/configuration/settings.md',
  'integrations/generated-ui/README.md',
  'integrations/generated-ui/skills/generated-ui/SKILL.md',
  'integrations/test-failure-explorer/skills/test-failure-explorer/SKILL.md',
  'packages/managed-agent-server/AGENTS.md',
  // Named by the review nested-rule tests, which read it from the base ref.
  'packages/web-shell/AGENTS.md',
]);

// Markdown read ONLY by CI/workflow meta-tests (`scripts/tests/` and
// `.github/scripts/`), never by product Vitest suites. Routing these to
// `ci_meta_only` runs ESLint/Prettier + HELPER_TESTS + only the referencing
// `scripts/tests` suites instead of the full 50-minute TS build & unit matrix.
export const CI_META_READ_MARKDOWN = new Set([
  '.github/workflows/qwen-autofix.md',
  '.qwen/skills/autofix/SKILL.md',
  '.qwen/skills/bugfix/SKILL.md',
  '.qwen/skills/ci-flaky-patrol/SKILL.md',
  '.qwen/skills/deflake/SKILL.md',
  '.qwen/skills/e2e-testing/SKILL.md',
  '.qwen/skills/prepare-pr/SKILL.md',
  '.qwen/skills/tmux-real-user-testing/SKILL.md',
  '.qwen/skills/triage/SKILL.md',
  '.qwen/skills/triage/references/issue-workflow.md',
  '.qwen/skills/triage/references/pr-workflow.md',
  '.qwen/skills/verify-pr/SKILL.md',
  '.qwen/skills/verify-pr/references/android.md',
  '.qwen/skills/verify-pr/references/database.md',
  '.qwen/skills/verify-pr/references/ios-browser.md',
  '.qwen/skills/verify-pr/references/web-shell.md',
  'docs/design/2026-11-06-triage-ecs-token-isolation.md',
  'docs/design/2026-11-06-triage-ecs-token-isolation.zh-CN.md',
  'docs/design/2026-11-29-verify-pr-on-push.md',
  'docs/design/2026-11-29-verify-pr-on-push.zh-CN.md',
  'docs/design/2026-11-30-verify-publish-report-recovery.md',
  'docs/design/2026-11-30-verify-publish-report-recovery.zh-CN.md',
  'docs/design/2026-12-02-triage-draft-guard.md',
  'docs/design/2026-12-02-triage-draft-guard.zh-CN.md',
  'docs/design/2026-12-12-triage-container-apt-resilience.md',
  'docs/design/2026-12-12-triage-container-apt-resilience.zh-CN.md',
  'packages/managed-agent-server/README.md',
  'packages/managed-agent-server/distribution/systemd/README.md',
  'packages/managed-agent-server/distribution/systemd/README.zh-CN.md',
  'scripts/ci/ephemeral-runner/README.md',
  'scripts/installation/INSTALLATION_GUIDE.md',
]);

// Markdown outside docs/ skips application tests but keeps full-effort
// review: it is often runtime instructions (skills, AGENTS.md), so it must not
// share docs_only's review downgrade. src/ and fixture trees are excluded
// because their Markdown ships in packages or feeds test contracts, and
// colocated tests assert its content (bundled SKILL.md parity checks).
export function isTestFreeMarkdown(file) {
  const normalized = file.replace(/\\/g, '/');
  return (
    /\.md$/i.test(normalized) &&
    !TEST_READ_MARKDOWN.has(normalized) &&
    !CI_META_READ_MARKDOWN.has(normalized) &&
    !GITHUB_CI_ONLY_FILES.has(normalized) &&
    !/(?:^|\/)(?:src|[^/]*fixtures)\//i.test(normalized)
  );
}

// True for prose/documentation files that no product or CI test reads from disk
// (both docs_only files and test-free Markdown outside docs/). Used by
// isolated-workspace.mjs and pr-test-scope.mjs so a package README edit does
// not poison workspace scoping into a full-suite fallback.
export function isInertMarkdownFile(file) {
  const normalized = file.replace(/\\/g, '/');
  if (
    TEST_READ_MARKDOWN.has(normalized) ||
    CI_META_READ_MARKDOWN.has(normalized) ||
    GITHUB_CI_ONLY_FILES.has(normalized)
  ) {
    return false;
  }
  return isDocsOnlyFile(normalized) || isTestFreeMarkdown(normalized);
}

function isNonCoreCiWorkflow(normalized) {
  if (
    normalized === '.github/workflows/.size-baseline' ||
    normalized === '.github/workflows/.ci-budget'
  ) {
    return true;
  }
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(normalized)) return false;
  if (CORE_CI_WORKFLOWS.has(normalized)) return false;
  const base = normalized.slice('.github/workflows/'.length);
  if (base.startsWith('build-')) return false;
  return true;
}

function isNonCoreCiScript(normalized) {
  if (!normalized.startsWith('.github/scripts/')) return false;
  return !CORE_CI_SCRIPTS.has(normalized);
}

function isCiMetaOnlyFile(file) {
  const normalized = file.replace(/\\/g, '/');
  if (CI_META_READ_MARKDOWN.has(normalized)) return true;
  if (isNonCoreCiWorkflow(normalized)) return true;
  if (isNonCoreCiScript(normalized)) return true;
  if (isCiMetaOnlyScriptTest(normalized)) return true;
  if (isSatelliteOnlyFile(normalized)) return true;
  return false;
}

const GITHUB_CI_ONLY_UNTESTED = new Set(['.github/CODEOWNERS']);

function classifyPath(file) {
  const normalized = file.replace(/\\/g, '/');
  // A test may read it from a TypeScript suite, so it keeps the full profile
  // even when it lives under docs/.
  if (TEST_READ_MARKDOWN.has(normalized)) {
    return CI_PROFILES.FULL;
  }
  if (CI_META_READ_MARKDOWN.has(normalized)) {
    return CI_PROFILES.CI_META_ONLY;
  }
  if (GITHUB_CI_ONLY_FILES.has(file)) return CI_PROFILES.GITHUB_CI_ONLY;
  if (isHarnessOnlyFile(file)) return CI_PROFILES.HARNESS_ONLY;
  if (HARNESS_DEPENDENCY_FILES.has(file)) return HARNESS_DEPENDENCY;
  if (isDocsOnlyFile(file)) return CI_PROFILES.DOCS_ONLY;
  if (isTestFreeMarkdown(file)) return CI_PROFILES.GITHUB_CI_ONLY;
  if (isJavaOnlyFile(file)) return CI_PROFILES.JAVA_ONLY;
  if (isCiMetaOnlyFile(file)) return CI_PROFILES.CI_META_ONLY;
  return CI_PROFILES.FULL;
}

function isTestedGithubCiOnlyEntry(entry) {
  const paths =
    typeof entry === 'string'
      ? [entry]
      : entry?.status === 'renamed'
        ? [entry.filename, entry.previous_filename].filter(Boolean)
        : [entry?.filename].filter(Boolean);
  return paths.some(
    (p) => GITHUB_CI_ONLY_FILES.has(p) && !GITHUB_CI_ONLY_UNTESTED.has(p),
  );
}

function classifyFileEntry(entry) {
  if (typeof entry === 'string') return classifyPath(entry);

  const filename = entry?.filename;
  if (!filename) return CI_PROFILES.FULL;

  const profile = classifyPath(filename);
  if (entry.status !== 'renamed') return profile;

  const previousProfile = entry.previous_filename
    ? classifyPath(entry.previous_filename)
    : CI_PROFILES.FULL;
  return previousProfile === profile ? profile : CI_PROFILES.FULL;
}

export function classifyChangedFiles(files) {
  const changedFiles = files.filter(Boolean);
  if (changedFiles.length === 0) return CI_PROFILES.FULL;

  const profiles = changedFiles.map(classifyFileEntry);
  if (profiles.every((profile) => profile === CI_PROFILES.DOCS_ONLY)) {
    return CI_PROFILES.DOCS_ONLY;
  }
  if (profiles.includes(CI_PROFILES.FULL)) return CI_PROFILES.FULL;
  if (profiles.includes(CI_PROFILES.HARNESS_ONLY)) {
    // Neither lite lane covers the other's tree.
    return profiles.includes(CI_PROFILES.JAVA_ONLY) ||
      profiles.includes(CI_PROFILES.CI_META_ONLY)
      ? CI_PROFILES.FULL
      : CI_PROFILES.HARNESS_ONLY;
  }
  if (profiles.includes(HARNESS_DEPENDENCY)) return CI_PROFILES.FULL;
  if (profiles.includes(CI_PROFILES.JAVA_ONLY)) {
    // java_only trims HELPER_TESTS and does not run arbitrary CI-meta suites,
    // so mixing Java with CI-meta files or helper-tested .github files fails
    // closed to full. Pure docs, test-free Markdown, and CODEOWNERS stay
    // java_only.
    if (
      profiles.includes(CI_PROFILES.CI_META_ONLY) ||
      changedFiles.some(isTestedGithubCiOnlyEntry)
    ) {
      return CI_PROFILES.FULL;
    }
    return CI_PROFILES.JAVA_ONLY;
  }
  // ci_meta_only runs ESLint, Prettier, actionlint, shellcheck, yamllint, full
  // HELPER_TESTS, and matching scripts/tests — a superset of github_ci_only
  // and docs_only.
  if (profiles.includes(CI_PROFILES.CI_META_ONLY)) {
    return CI_PROFILES.CI_META_ONLY;
  }
  // Any mix of docs, test-free Markdown and helper files still needs no
  // application tests; it keeps full review because it is not pure docs.
  return CI_PROFILES.GITHUB_CI_ONLY;
}

function parseChangedFiles(text) {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return line;
      }
    });
}

function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.log(CI_PROFILES.FULL);
    return;
  }

  try {
    const files = parseChangedFiles(readFileSync(filePath, 'utf8'));
    console.log(classifyChangedFiles(files));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::warning::Failed to read changed files: ${message}`);
    console.log(CI_PROFILES.FULL);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
