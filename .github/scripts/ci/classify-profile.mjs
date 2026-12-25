#!/usr/bin/env node
import { readFileSync } from 'node:fs';

export const CI_PROFILES = {
  DOCS_ONLY: 'docs_only',
  GITHUB_CI_ONLY: 'github_ci_only',
  JAVA_ONLY: 'java_only',
  HARNESS_ONLY: 'harness_only',
  FULL: 'full',
};

// The Java packages build and test in sdk-java.yml and managed-agent-gate.yml.
// A change confined to them needs Lint & Static and the scripts/tests suites
// (seventeen of them read these trees), not the TypeScript build, unit shards
// or browser lanes. The carve-outs are files TypeScript suites read at run
// time: the OpenAPI contracts and the capability-parity fixtures.
const JAVA_ONLY_ROOTS = [
  'packages/managed-agent-server/',
  'packages/sdk-java/',
];
const JAVA_FILES_READ_BY_TYPESCRIPT = [
  'packages/managed-agent-server/contracts/',
  'packages/managed-agent-server/verification/src/test/resources/',
];

function isJavaOnlyFile(file) {
  const normalized = file.replace(/\\/g, '/');
  return (
    JAVA_ONLY_ROOTS.some((root) => normalized.startsWith(root)) &&
    !JAVA_FILES_READ_BY_TYPESCRIPT.some((root) => normalized.startsWith(root))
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

// Markdown that a test names by path. Those tests run only on the full
// profile, so this Markdown keeps it; classify-profile.test.mjs fails when a
// test names Markdown on the lightweight path that is missing here.
export const TEST_READ_MARKDOWN = new Set([
  // Named by scripts/tests/e2e-workflow.test.js when it asserts the e2e push
  // path filters, so a change to the template keeps the full profile.
  '.github/pull_request_template.md',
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
  'AGENTS.md',
  'CLAUDE.md',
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
  'docs/users/configuration/settings.md',
  'integrations/generated-ui/README.md',
  'integrations/generated-ui/skills/generated-ui/SKILL.md',
  'integrations/test-failure-explorer/skills/test-failure-explorer/SKILL.md',
  'packages/cua-driver/docs/tool-output-format.md',
  'packages/cua-driver/scripts/README.md',
  'packages/managed-agent-server/AGENTS.md',
  'packages/managed-agent-server/README.md',
  'packages/managed-agent-server/distribution/systemd/README.md',
  'packages/managed-agent-server/distribution/systemd/README.zh-CN.md',
  'packages/sdk-java/client/QWEN.md',
  'packages/sdk-java/qwencode/RELEASE.md',
  'packages/sdk-python/README.md',
  'packages/sdk-typescript/README.md',
  // Named by the review nested-rule tests, which read it from the base ref.
  'packages/web-shell/AGENTS.md',
  'scripts/ci/ephemeral-runner/README.md',
  'scripts/installation/INSTALLATION_GUIDE.md',
]);

// Markdown outside docs/ skips application tests but keeps full-effort
// review: it is often runtime instructions (skills, AGENTS.md), so it must not
// share docs_only's review downgrade. src/ and fixture trees are excluded
// because their Markdown ships in packages or feeds test contracts, and
// colocated tests assert its content (bundled SKILL.md parity checks).
function isTestFreeMarkdown(file) {
  const normalized = file.replace(/\\/g, '/');
  return (
    /\.md$/i.test(normalized) &&
    !TEST_READ_MARKDOWN.has(normalized) &&
    !/(?:^|\/)(?:src|[^/]*fixtures)\//i.test(normalized)
  );
}

function classifyPath(file) {
  // A test may read it from a TypeScript suite, so it keeps the full profile
  // even when it lives under docs/.
  if (TEST_READ_MARKDOWN.has(file.replace(/\\/g, '/'))) {
    return CI_PROFILES.FULL;
  }
  if (GITHUB_CI_ONLY_FILES.has(file)) return CI_PROFILES.GITHUB_CI_ONLY;
  if (isHarnessOnlyFile(file)) return CI_PROFILES.HARNESS_ONLY;
  if (HARNESS_DEPENDENCY_FILES.has(file)) return HARNESS_DEPENDENCY;
  if (isDocsOnlyFile(file)) return CI_PROFILES.DOCS_ONLY;
  if (isTestFreeMarkdown(file)) return CI_PROFILES.GITHUB_CI_ONLY;
  if (isJavaOnlyFile(file)) return CI_PROFILES.JAVA_ONLY;
  return CI_PROFILES.FULL;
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
    return profiles.includes(CI_PROFILES.JAVA_ONLY)
      ? CI_PROFILES.FULL
      : CI_PROFILES.HARNESS_ONLY;
  }
  if (profiles.includes(HARNESS_DEPENDENCY)) return CI_PROFILES.FULL;
  // Java plus docs or helper files: the java_only lanes cover both.
  if (profiles.includes(CI_PROFILES.JAVA_ONLY)) return CI_PROFILES.JAVA_ONLY;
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
