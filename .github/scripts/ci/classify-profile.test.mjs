import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

import {
  CI_META_READ_MARKDOWN,
  GITHUB_CI_ONLY_FILES,
  TEST_READ_MARKDOWN,
  classifyChangedFiles,
} from './classify-profile.mjs';

test('uses docs_only for markdown-only changes', () => {
  assert.equal(
    classifyChangedFiles(['README.md', 'docs/usage.md']),
    'docs_only',
  );
  // Markdown outside docs/ skips tests too, but keeps full review.
  assert.equal(
    classifyChangedFiles(['README.md', 'docs/usage.md', '.qwen/design/foo.md']),
    'github_ci_only',
  );
});

test('skips application tests for Markdown on any path outside src/ and fixtures', () => {
  for (const file of [
    '.qwen/skills/example/SKILL.md',
    '.qwen/e2e-tests/web-shell/plan.md',
    // Not the pull request template: e2e-workflow.test.js names that path, so
    // it keeps the full profile (see TEST_READ_MARKDOWN).
    '.github/workflows/qwen-autofix-round-seed.md',
    'packages/web-shell/README.md',
    'integrations/external-context/GUIDE.MD',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'github_ci_only', file);
  }
});

test('keeps product-read Markdown on full and CI-meta Markdown on ci_meta_only', () => {
  for (const file of TEST_READ_MARKDOWN) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
  for (const file of CI_META_READ_MARKDOWN) {
    assert.equal(classifyChangedFiles([file]), 'ci_meta_only', file);
  }
  assert.equal(
    classifyChangedFiles(['AGENTS.md', '.qwen/skills/example/SKILL.md']),
    'full',
  );
  // #19109: managed-agent-server README is read only by scripts/tests suites,
  // so it routes to ci_meta_only rather than full 50m TS unit CI.
  assert.equal(
    classifyChangedFiles(['packages/managed-agent-server/README.md']),
    'ci_meta_only',
  );
});

// Matches a filesystem-reading test that names a Markdown file by its path,
// by its last two segments (joined with `/` or as separate quoted arguments,
// which covers path.join(root, 'packages', 'x', 'README.md')), or by a
// relative literal resolved against the test file.
// Verifies two fail-closed invariants:
// 1. Any Markdown named by an fs-reading product test (packages/, integrations/,
//    integration-tests/) must stay on the `full` profile.
// 2. Any Markdown named by an fs-reading CI/scripts test must not slip onto a
//    profile that skips that test (`docs_only`, or `github_ci_only` for suites
//    outside HELPER_TESTS_DEP_FREE).
test('keeps fs-read Markdown on profiles that execute its tests', () => {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
  const tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  })
    .split('\0')
    .filter(Boolean);
  const ciYml = readFileSync(
    posix.join(root, '.github/workflows/ci.yml'),
    'utf8',
  );
  const depFreeMatch = /^ {2}HELPER_TESTS_DEP_FREE:\s+'([^']+)'/m.exec(ciYml);
  assert.ok(depFreeMatch, 'HELPER_TESTS_DEP_FREE missing in ci.yml');
  const depFreeSuites = new Set(depFreeMatch[1].trim().split(/\s+/));

  const checkedMd = new Map();
  for (const file of tracked) {
    if (!/\.md$/i.test(file) || GITHUB_CI_ONLY_FILES.has(file)) continue;
    const profile = classifyChangedFiles([file]);
    if (profile === 'github_ci_only' || profile === 'ci_meta_only') {
      checkedMd.set(file, profile);
    }
  }
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const separator = String.raw`(?:/|['"\x60]\s*,\s*['"\x60])`;
  const matchers = [...checkedMd.entries()].map(([file, profile]) => {
    const tail = file.split('/').slice(-2).map(escape).join(separator);
    return [
      file,
      profile,
      posix.basename(file),
      new RegExp(String.raw`(?<![\w.-])${tail}(?![\w/-])`),
    ];
  });
  const FS_READ_RE =
    /\b(?:readFile|readFileSync|existsSync|statSync|lstatSync|accessSync|openSync|readdir|readdirSync|createReadStream)\b/;
  const named = new Set();
  for (const testFile of tracked) {
    if (
      testFile === '.github/scripts/ci/classify-profile.test.mjs' ||
      !(
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(testFile) ||
        /^(?:scripts\/tests|integration-tests)\/.*\.[cm]?[jt]sx?$/.test(
          testFile,
        )
      ) ||
      !existsSync(posix.join(root, testFile))
    ) {
      continue;
    }
    const source = readFileSync(posix.join(root, testFile), 'utf8');
    if (!/\.md/i.test(source) || !FS_READ_RE.test(source)) continue;
    const isProductTest =
      testFile.startsWith('packages/') ||
      testFile.startsWith('integrations/') ||
      testFile.startsWith('integration-tests/');
    const isDepFreeHelper = depFreeSuites.has(testFile);
    const violates = (profile) => {
      if (isProductTest) return true;
      if (isDepFreeHelper) return false;
      return profile === 'github_ci_only';
    };
    for (const [file, profile, basename, pattern] of matchers) {
      if (!violates(profile)) continue;
      if (source.includes(basename) && pattern.test(source)) {
        named.add(`${file} (${profile}) <- ${testFile}`);
      }
    }
    for (const [, relative] of source.matchAll(
      /['"\x60]((?:\.\.?\/)+[^'"\x60\s]*\.md)['"\x60]/gi,
    )) {
      const file = posix.normalize(
        posix.join(posix.dirname(testFile), relative),
      );
      const profile = checkedMd.get(file);
      if (profile && violates(profile)) {
        named.add(`${file} (${profile}) <- ${testFile}`);
      }
    }
  }
  assert.deepEqual([...named].sort(), []);
});

test('keeps Markdown that ships in src/ or feeds fixtures on the full profile', () => {
  for (const file of [
    'packages/core/src/skills/bundled/review/SKILL.md',
    'packages/cli/src/commands/extensions/examples/starter/QWEN.md',
    'packages/cli/src/commands/review/__fixtures__/comment.md',
    'integration-tests/fixtures/chat-transcript-contract/v1/turn.md',
    'integrations/test-failure-explorer/test-fixtures/report.md',
    'packages/cua-driver/compat-fixtures/apps/notes.md',
    'packages/foo/Src/notes.md',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
});

test('keeps non-Markdown lookalikes outside docs/ on the full profile', () => {
  for (const file of [
    'packages/web-shell/README.mdx',
    'packages/web-shell/notes.md.ts',
    'packages/web-shell/notes.md/index.ts',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
});

test('uses docs_only for uppercase and extensionless docs', () => {
  assert.equal(
    classifyChangedFiles(['README.MD', 'docs/guide.MD', 'LICENSE', 'README']),
    'docs_only',
  );
});

test('MDX is executable content, never docs_only', () => {
  // MDX pages can import components and carry expressions — a runtime/build
  // failure surface the docs-only downgrade must not skip over.
  assert.equal(classifyChangedFiles(['docs/guide.mdx']), 'full');
  assert.equal(classifyChangedFiles(['docs/guide.MDX']), 'full');
  assert.equal(classifyChangedFiles(['README.mdx']), 'full');
  assert.equal(
    classifyChangedFiles(['docs/usage.md', 'docs/guide.mdx']),
    'full',
  );
});

test('falls back to full for root docs names used as directories', () => {
  assert.equal(classifyChangedFiles(['README.md/evil.ts']), 'full');
  assert.equal(classifyChangedFiles(['LICENSE.txt/src/index.ts']), 'full');
});

test('uses github_ci_only for the allowed GitHub CI helper files', () => {
  assert.equal(
    classifyChangedFiles([...GITHUB_CI_ONLY_FILES]),
    'github_ci_only',
  );
});

test('uses github_ci_only for each allowed GitHub CI helper file', () => {
  assert.deepEqual(
    [...GITHUB_CI_ONLY_FILES].sort(),
    [
      '.github/CODEOWNERS',
      '.github/actionlint.yaml',
      '.github/scripts/pr-safety-precheck.mjs',
      '.github/scripts/pr-safety-precheck.test.mjs',
      '.github/scripts/pr-safety-precheck.workflow.test.mjs',
      '.github/scripts/update-ecs-runner-qwen-workflow.test.mjs',
      '.github/workflows/qwen-pr-safety-precheck.yml',
      '.github/workflows/update-ecs-runner-qwen.yml',
      'CONTRIBUTING.md',
      'docs/developers/contributing.md',
      'docs/users/features/headless.md',
    ].sort(),
  );
  for (const file of GITHUB_CI_ONLY_FILES) {
    assert.equal(classifyChangedFiles([file]), 'github_ci_only', file);
  }
});

test('routes test-read docs pages to full or github_ci_only instead of docs_only', () => {
  // settings.md is read by both pr-safety-precheck.test.mjs and the full-only
  // packages/cli/src/config/settings-docs-sync.test.ts suite.
  assert.equal(
    classifyChangedFiles(['docs/users/configuration/settings.md']),
    'full',
  );
  assert.equal(
    classifyChangedFiles([
      'docs/users/configuration/settings.md',
      'docs/usage.md',
    ]),
    'full',
  );
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'docs/users/configuration/settings-next.md',
        previous_filename: 'docs/users/configuration/settings.md',
        status: 'renamed',
      },
    ]),
    'full',
  );
  // headless.md is read only by the dep-free precheck helper suite.
  assert.equal(
    classifyChangedFiles(['docs/users/features/headless.md']),
    'github_ci_only',
  );
  assert.equal(
    classifyChangedFiles(['docs/users/features/headless.md', 'docs/usage.md']),
    'github_ci_only',
  );
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'docs/users/features/headless-next.md',
        previous_filename: 'docs/users/features/headless.md',
        status: 'renamed',
      },
    ]),
    'full',
  );
  // Both contributor guides are read by contributor-merge-gate-docs.test.mjs
  // in the dep-free helper lane, so a page-only edit must not drop to docs_only.
  for (const guide of ['CONTRIBUTING.md', 'docs/developers/contributing.md']) {
    assert.equal(classifyChangedFiles([guide]), 'github_ci_only', guide);
    assert.equal(
      classifyChangedFiles([guide, 'docs/usage.md']),
      'github_ci_only',
      guide,
    );
    assert.equal(
      classifyChangedFiles([
        {
          filename: 'docs/developers/contributing-next.md',
          previous_filename: guide,
          status: 'renamed',
        },
      ]),
      'full',
      guide,
    );
  }
});

test('uses github_ci_only, not docs_only, for CODEOWNERS changes', () => {
  assert.equal(classifyChangedFiles(['.github/CODEOWNERS']), 'github_ci_only');
  assert.equal(
    classifyChangedFiles([
      { filename: '.github/CODEOWNERS', status: 'modified' },
    ]),
    'github_ci_only',
  );
});

test('keeps CODEOWNERS lookalikes and mixed changes on the full profile', () => {
  for (const files of [
    ['.github/codeowners'],
    ['.GITHUB/CODEOWNERS'],
    ['.github/CODEOWNERS.js'],
    ['.github/CODEOWNERS/src/index.ts'],
    ['.github/ISSUE_TEMPLATE/bug_report.yml'],
    ['.github/CODEOWNERS', 'packages/core/src/runtime.ts'],
    ['.github/CODEOWNERS', '.github/workflows/ci.yml'],
  ]) {
    assert.equal(classifyChangedFiles(files), 'full', files.join(', '));
  }
});

test('keeps cross-profile renames involving CODEOWNERS on the full profile', () => {
  for (const path of ['packages/core/src/runtime.ts', 'docs/old.md']) {
    for (const [filename, previous_filename] of [
      ['.github/CODEOWNERS', path],
      [path, '.github/CODEOWNERS'],
    ]) {
      assert.equal(
        classifyChangedFiles([
          { filename, previous_filename, status: 'renamed' },
        ]),
        'full',
      );
    }
  }
  assert.equal(
    classifyChangedFiles([
      { filename: '.github/CODEOWNERS', status: 'renamed' },
    ]),
    'full',
  );
});

test('routes yaml-dependent helper suites to ci_meta_only', () => {
  // web-shell-visuals-publish.test.mjs statically imports `yaml`, so it must
  // NEVER drop to the dependency-free github_ci_only lane; ci_meta_only runs
  // the full post-install HELPER_TESTS battery that executes it.
  assert.equal(
    classifyChangedFiles([
      '.github/scripts/web-shell-visuals-publish.test.mjs',
    ]),
    'ci_meta_only',
  );
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const step =
    /^ {6}- name: 'Run \.github\/scripts helper tests'\n((?: {8}.*\n|\n)*)/m.exec(
      ci,
    );
  assert.ok(step, 'Run .github/scripts helper tests step not found in ci.yml');
  const gate = /^ {8}if: "(.*)"$/m.exec(step[1]);
  assert.ok(gate, 'Run .github/scripts helper tests has no gate');
  assert.ok(
    gate[1].includes("steps.ci_profile.outputs.ci_profile == 'ci_meta_only'"),
    'ci_meta_only must run full HELPER_TESTS after dependency install',
  );
});

test('runs ESLint on github_ci_only, which whitelists lintable scripts', () => {
  // The whitelist's own contract: add a path only when a lane covers it.
  // Three members are `.mjs` under .github/scripts, which ESLint's scope
  // covers (`eslint .` plus lint-scope.js selecting every .[cm]?[jt]sx?).
  // `Run ESLint` used to be full-gated, so a PR editing only one of them
  // passed the required Lint & Static and reddened the next main push lint —
  // the class #16899/#16920 closed for Prettier (#16958 item 3).
  //
  // Read the gate from ci.yml rather than restating it: this suite runs in
  // the dependency-free lane, so it must not import `yaml`. Anchored to the
  // step's own block so a commented-out copy cannot satisfy it.
  const lintable = [...GITHUB_CI_ONLY_FILES].filter((file) =>
    /\.[cm]?[jt]sx?$/.test(file),
  );
  assert.ok(
    lintable.length > 0,
    'the whitelist no longer contains a lintable script; this pin is moot',
  );
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const step = /^ {6}- name: 'Run ESLint'\n((?: {8}.*\n|\n)*)/m.exec(ci);
  assert.ok(step, 'Run ESLint step not found in ci.yml');
  const gate = /^ {8}if: "(.*)"$/m.exec(step[1]);
  assert.ok(gate, 'Run ESLint has no gate');
  assert.ok(
    gate[1].includes("steps.ci_profile.outputs.ci_profile == 'github_ci_only'"),
    `Run ESLint must run on github_ci_only, which whitelists ${lintable.join(', ')}`,
  );
  assert.ok(
    gate[1].includes("steps.ci_profile.outputs.ci_profile == 'full'"),
    'widening the gate must not drop the full profile',
  );
});

test('falls back to full for case-mismatched GitHub CI helper paths', () => {
  assert.equal(
    classifyChangedFiles(['.GITHUB/SCRIPTS/PR-SAFETY-PRECHECK.MJS']),
    'full',
  );
});

test('classifies renamed files using both old and new paths', () => {
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'docs/new.md',
        previous_filename: 'packages/core/src/runtime.ts',
        status: 'renamed',
      },
    ]),
    'full',
  );
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'docs/new.md',
        previous_filename: 'docs/old.md',
        status: 'renamed',
      },
    ]),
    'docs_only',
  );
  assert.equal(
    classifyChangedFiles([
      {
        filename: '.qwen/skills/new/SKILL.md',
        previous_filename: 'packages/core/src/skills/bundled/old/SKILL.md',
        status: 'renamed',
      },
    ]),
    'full',
  );
});

test('falls back to full when changed files are unavailable', () => {
  assert.equal(classifyChangedFiles([]), 'full');
  assert.equal(classifyChangedFiles(['', null, undefined]), 'full');
});

test('falls back to full for source or mixed changes', () => {
  assert.equal(
    classifyChangedFiles(['README.md', 'packages/cli/src/index.ts']),
    'full',
  );
  assert.equal(
    classifyChangedFiles(['.qwen/skills/triage/SKILL.md', 'scripts/build.js']),
    'full',
  );
});

test('keeps docs mixed with helper files or Markdown off application tests', () => {
  assert.equal(
    classifyChangedFiles([
      'README.md',
      '.github/scripts/pr-safety-precheck.mjs',
    ]),
    'github_ci_only',
  );
  assert.equal(
    classifyChangedFiles(['.github/scripts/pr-safety-precheck.test.mjs']),
    'github_ci_only',
  );
  assert.equal(
    classifyChangedFiles([
      '.github/scripts/pr-safety-precheck.workflow.test.mjs',
    ]),
    'github_ci_only',
  );
  assert.equal(
    classifyChangedFiles(['docs/usage.md', 'packages/web-shell/README.md']),
    'github_ci_only',
  );
  assert.equal(
    classifyChangedFiles(['.github/CODEOWNERS', 'README.md']),
    'github_ci_only',
  );
});

test('uses java_only for changes confined to the Java packages', () => {
  assert.equal(
    classifyChangedFiles([
      'packages/managed-agent-server/server/src/main/java/A.java',
      'packages/managed-agent-server/pom.xml',
      'packages/sdk-java/qwencode/src/main/java/B.java',
    ]),
    'java_only',
  );
  // Java Markdown no suite reads needs no tests beside the Java change.
  assert.equal(
    classifyChangedFiles([
      'packages/managed-agent-server/docs/notes.md',
      'packages/managed-agent-server/pom.xml',
    ]),
    'java_only',
  );
  assert.equal(
    classifyChangedFiles([
      'docs/usage.md',
      '.github/CODEOWNERS',
      'packages/sdk-java/client/pom.xml',
    ]),
    'java_only',
  );
});

test('uses java_only for pure Java contracts and full for TS-read Java', () => {
  // #17776, #22406: pure Java files under contracts/ are NOT read by TS suites.
  for (const file of [
    'packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/model/ApiModels.java',
    'packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/event/ManagedEventEnvelope.java',
    'packages/managed-agent-server/contracts/pom.xml',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'java_only', file);
  }
  // Exact TS-read carve-outs stay full.
  for (const file of [
    'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public.yaml',
    'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json',
    'packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/workspace/WorkspaceToolProfiles.java',
    'packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/extensions/DefaultManagedExtensionPermissionPolicy.java',
    'packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ManagedLoopSkill.java',
    'packages/managed-agent-server/verification/src/test/resources/capability-parity/managed-surface.txt',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
  // Mixing Java with helper-tested .github files fails closed to full so
  // HELPER_TESTS still runs (java_only trims HELPER_TESTS).
  assert.equal(
    classifyChangedFiles([
      'packages/sdk-java/client/pom.xml',
      '.github/scripts/pr-safety-precheck.mjs',
    ]),
    'full',
  );
  assert.equal(
    classifyChangedFiles([
      'packages/managed-agent-server/pom.xml',
      'packages/cli/src/index.ts',
    ]),
    'full',
  );
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'packages/sdk-java/client/src/A.java',
        status: 'renamed',
        previous_filename: 'packages/cli/src/A.java',
      },
    ]),
    'full',
  );
});

test('routes non-core workflows, scripts, CI tests, and satellites to ci_meta_only', () => {
  // #22427, #22419, #22425, #22333, #22400, #22382
  for (const files of [
    [
      '.github/workflows/qwen-code-pr-review.yml',
      'scripts/tests/qwen-pr-review-workflow.test.js',
    ],
    [
      '.github/workflows/dsw-swe-verified-release.yml',
      '.github/scripts/dsw-swe-verified/make-manifest.mjs',
      '.github/workflows/.size-baseline',
    ],
    ['.github/workflows/qwen-triage.yml', '.github/workflows/.ci-budget'],
    ['.github/scripts/assign-pr-owner.mjs', 'docs/usage.md'],
    ['scripts/tests/ci-platform-lanes.test.js'],
    ['packages/managed-agent-server/README.md'],
    ['.qwen/skills/verify-pr/SKILL.md'],
    ['packages/sdk-python/src/qwen_code_sdk/client.py'],
    ['packages/mobile-shell/build.gradle.kts'],
    ['packages/desktop/src-tauri/src/main.rs'],
    ['packages/live-host/src/main/index.ts'],
    ['packages/cua-driver/python/pyproject.toml'],
    ['docs-site/src/app/page.tsx'],
    ['deploy/kubernetes/values.yaml'],
  ]) {
    assert.equal(classifyChangedFiles(files), 'ci_meta_only', files.join(', '));
  }
  // Cleaned false-positive path-string READMEs are test-free Markdown again.
  for (const readme of [
    'packages/sdk-python/README.md',
    'packages/sdk-typescript/README.md',
    'packages/sdk-java/client/QWEN.md',
    'packages/sdk-java/qwencode/RELEASE.md',
    'packages/cua-driver/docs/tool-output-format.md',
    'packages/cua-driver/scripts/README.md',
  ]) {
    assert.equal(classifyChangedFiles([readme]), 'github_ci_only', readme);
  }
});

test('keeps core CI, dist-requiring tests, and product-read .github files full', () => {
  for (const file of [
    '.github/workflows/ci.yml',
    '.github/workflows/e2e.yml',
    '.github/workflows/codeql.yml',
    '.github/workflows/build-and-publish-image.yml',
    '.github/workflows/qwen-autofix.yml',
    '.github/scripts/ci/build-cache-key.sh',
    '.github/scripts/ci/reap-isolated-home.sh',
    '.github/scripts/ci/run-in-isolated-netns.sh',
    '.github/scripts/ci/run-unit-test-lanes.sh',
    '.github/scripts/check-ci-budget.mjs',
    '.github/scripts/ci-flaky-rerun.mjs',
    '.github/scripts/ensure-tiered-review-cli.sh',
    'scripts/tests/bench-transcript-index.test.js',
    'scripts/tests/acp-serve-boundary-guard.test.js',
    'scripts/build.js',
    'packages/mobile-shell/gradle/wrapper/gradle-wrapper.jar',
    'packages/mobile-shell/gradle/wrapper/gradle-wrapper.jar.sha256',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'packages/mobile-shell/tmp.jar',
        previous_filename:
          'packages/mobile-shell/gradle/wrapper/gradle-wrapper.jar',
        status: 'renamed',
      },
    ]),
    'full',
  );
  // Mixing ci_meta_only with java_only or harness_only fails closed to full.
  assert.equal(
    classifyChangedFiles([
      '.github/workflows/qwen-code-pr-review.yml',
      'packages/sdk-java/client/pom.xml',
    ]),
    'full',
  );
  assert.equal(
    classifyChangedFiles([
      '.github/workflows/qwen-code-pr-review.yml',
      'packages/qwen/src/main.ts',
    ]),
    'full',
  );
});

test('uses harness_only for changes confined to packages/qwen and the Harness', () => {
  assert.equal(
    classifyChangedFiles([
      'packages/harness/core/src/index.ts',
      'packages/harness/cli/package.json',
      'packages/qwen/src/main.ts',
    ]),
    'harness_only',
  );
  assert.equal(
    classifyChangedFiles([
      'packages/harness/harness-source.json',
      'pnpm-lock.yaml',
      '.pnpmfile.mjs',
      'docs/usage.md',
      '.github/CODEOWNERS',
    ]),
    'harness_only',
  );
});

test('keeps lockfile changes without a Harness change on the full profile', () => {
  assert.equal(classifyChangedFiles(['pnpm-lock.yaml']), 'full');
  assert.equal(
    classifyChangedFiles(['pnpm-lock.yaml', '.pnpmfile.mjs', 'README.md']),
    'full',
  );
  assert.equal(
    classifyChangedFiles(['pnpm-lock.yaml', 'packages/sdk-java/pom.xml']),
    'full',
  );
});

test('keeps Harness changes mixed with other packages on the full profile', () => {
  for (const other of [
    'packages/cli/src/index.ts',
    'packages/sdk-java/client/pom.xml',
    'package.json',
    'packages/qwen-live/src/index.ts',
  ]) {
    assert.equal(
      classifyChangedFiles(['packages/qwen/src/main.ts', other]),
      'full',
      other,
    );
  }
  assert.equal(
    classifyChangedFiles([
      {
        filename: 'packages/qwen/src/a.ts',
        status: 'renamed',
        previous_filename: 'packages/cli/src/a.ts',
      },
    ]),
    'full',
  );
});

test('falls back to full for main CI workflow changes', () => {
  assert.equal(classifyChangedFiles(['.github/workflows/ci.yml']), 'full');
  assert.equal(classifyChangedFiles(['.github/workflows/codeql.yml']), 'full');
});

test('routes pure CI classifier and scope-selection scripts to ci_meta_only', () => {
  for (const file of [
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
    '.github/scripts/ci/resolve-affected-shard.mjs',
    '.github/scripts/ci/run-unit-test-lanes.test.mjs',
    '.github/scripts/ci/select-scripts-tests.mjs',
    '.github/scripts/ci/select-scripts-tests.test.mjs',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'ci_meta_only', file);
  }
  assert.equal(
    classifyChangedFiles([
      '.github/scripts/ci/classify-profile.mjs',
      '.github/scripts/ci/pr-test-scope.mjs',
      '.github/scripts/ci/pr-test-scope.test.mjs',
      'docs/design/2026-12-25-ci-speedup-and-scoped-testing.md',
    ]),
    'ci_meta_only',
  );
  // Mixing a classifier script with any product source still fails closed to full.
  assert.equal(
    classifyChangedFiles([
      '.github/scripts/ci/pr-test-scope.mjs',
      'packages/cli/src/ui/App.tsx',
    ]),
    'full',
  );
});

test('never downgrades review for runtime markdown assets and instruction files', () => {
  assert.equal(
    classifyChangedFiles(['packages/core/src/skills/bundled/foo/SKILL.md']),
    'full',
  );
  assert.equal(classifyChangedFiles(['AGENTS.md']), 'full');
  assert.equal(
    classifyChangedFiles(['.qwen/skills/example/SKILL.md']),
    'github_ci_only',
  );
});

test('reserved prose basenames classify docs_only only with inert extensions', () => {
  assert.equal(classifyChangedFiles(['README.md']), 'docs_only');
  assert.equal(classifyChangedFiles(['LICENSE']), 'docs_only');
  assert.equal(classifyChangedFiles(['SECURITY.txt']), 'docs_only');
  // Executable files named after reserved basenames must never downgrade a
  // review: the open-extension form classified all of these as docs.
  assert.equal(classifyChangedFiles(['README.js']), 'full');
  assert.equal(classifyChangedFiles(['SECURITY.ts']), 'full');
  assert.equal(classifyChangedFiles(['LICENSE.sh']), 'full');
});
