import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

import {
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

test('keeps Markdown that tests read by path on the full profile', () => {
  for (const file of TEST_READ_MARKDOWN) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
  assert.equal(
    classifyChangedFiles(['AGENTS.md', '.qwen/skills/example/SKILL.md']),
    'full',
  );
});

// Matches a test that names a Markdown file by its path, by its last two
// segments (joined with `/` or as separate quoted arguments, which covers
// path.join(root, 'packages', 'x', 'README.md')), or by a relative literal
// resolved against the test file.
test('lists every lightweight Markdown a test names in TEST_READ_MARKDOWN', () => {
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
  const lightweight = new Set(
    tracked.filter(
      (file) =>
        /\.md$/i.test(file) &&
        // Explicit GITHUB_CI_ONLY_FILES Markdown is covered by the dep-free
        // helper lane that runs on github_ci_only, not treated as test-free.
        !GITHUB_CI_ONLY_FILES.has(file) &&
        classifyChangedFiles([file]) === 'github_ci_only',
    ),
  );
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const separator = String.raw`(?:/|['"\x60]\s*,\s*['"\x60])`;
  const matchers = [...lightweight].map((file) => {
    const tail = file.split('/').slice(-2).map(escape).join(separator);
    return [
      file,
      posix.basename(file),
      new RegExp(String.raw`(?<![\w.-])${tail}(?![\w/-])`),
    ];
  });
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
    if (!/\.md/i.test(source)) continue;
    for (const [file, basename, pattern] of matchers) {
      if (source.includes(basename) && pattern.test(source)) {
        named.add(`${file} <- ${testFile}`);
      }
    }
    for (const [, relative] of source.matchAll(
      /['"\x60]((?:\.\.?\/)+[^'"\x60\s]*\.md)['"\x60]/gi,
    )) {
      const file = posix.normalize(
        posix.join(posix.dirname(testFile), relative),
      );
      if (lightweight.has(file)) named.add(`${file} <- ${testFile}`);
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

test('keeps yaml-dependent helper suites on the full profile', () => {
  // web-shell-visuals-publish.test.mjs statically imports `yaml`, so the
  // dependency-free github_ci_only lane can never execute it; downgrading a
  // PR that only edits that suite would green-light it without running it.
  assert.equal(
    classifyChangedFiles([
      '.github/scripts/web-shell-visuals-publish.test.mjs',
    ]),
    'full',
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

test('keeps Java files that TypeScript suites read on the full profile', () => {
  for (const file of [
    'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public.yaml',
    'packages/managed-agent-server/verification/src/test/resources/capability-parity/managed-surface.txt',
  ]) {
    assert.equal(classifyChangedFiles([file]), 'full', file);
  }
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

test('falls back to full for classifier changes', () => {
  assert.equal(
    classifyChangedFiles(['.github/scripts/ci/classify-profile.mjs']),
    'full',
  );
  assert.equal(
    classifyChangedFiles(['.github/scripts/ci/classify-profile.test.mjs']),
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
