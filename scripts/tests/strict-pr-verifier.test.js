/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildPackageEnv,
  classifyChangedFiles,
  isNonExecutableDocFile,
  parseVitestSummary,
  verifyCheckout,
} from '../strict-pr-verifier.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo({ linkNodeModules = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'strict-pr-verifier-test-'));
  tempDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  if (linkNodeModules) {
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
  }
  return dir;
}

function commitFiles(dir, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', ...Object.keys(files)]);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

describe('strict-pr-verifier', () => {
  it('classifies doc files strictly and treats bundled skills as executable', () => {
    expect(isNonExecutableDocFile('docs/users/features/autofix-pr.md')).toBe(
      true,
    );
    expect(isNonExecutableDocFile('README.md')).toBe(true);
    expect(
      isNonExecutableDocFile(
        'packages/core/src/skills/bundled/autofix-pr/SKILL.md',
      ),
    ).toBe(false);
    expect(isNonExecutableDocFile('.github/workflows/ci.yml')).toBe(false);
    expect(isNonExecutableDocFile('scripts/strict-pr-verifier.mjs')).toBe(
      false,
    );
  });

  it('probes modules moved to the serve package like their CLI originals', () => {
    const classify = (relPath) => classifyChangedFiles(REPO_ROOT, [relPath]);
    expect(
      classify('packages/serve/src/support/commands/autofix-pr/state.ts'),
    ).toMatchObject({ touchesAutofixCli: true, touchesServeRuntime: false });
    expect(
      classify('packages/serve/src/support/serve/stat-cache-utils.ts'),
    ).toMatchObject({ touchesAutofixCli: false, touchesServeRuntime: true });
    expect(
      classify('packages/serve/src/support/serve/ssh-workspace-store.ts'),
    ).toMatchObject({ touchesServeRuntime: false });
    expect(
      classify(
        'packages/serve/src/support/commands/autofix-pr/state.lock-race.test.ts',
      ),
    ).toMatchObject({ touchesAutofixCli: true });
    expect(
      classify(
        'packages/serve/src/support/commands/autofix-pr/bot-report-comments.ts',
      ),
    ).toMatchObject({ touchesAutofixCli: false });
    expect(classify('packages/serve/src/support/utils/host.ts')).toMatchObject({
      touchesAutofixCli: false,
      touchesServeRuntime: false,
    });
  });

  it.each([
    'commands/autofix-pr/fix',
    'commands/autofix-pr/refusal',
    'commands/autofix-pr/schedule',
    'commands/channel/channel-cwd',
    'commands/channel/channel-registry',
    'commands/channel/config-utils',
    'commands/channel/daemon-worker',
    'commands/channel/loop-runtime',
    'commands/channel/memory-intent-classifier',
    'commands/channel/observed-contact-store',
    'commands/channel/proxy',
    'commands/channel/runtime',
    'config/config',
    'services/web-shell-brand',
  ])(
    'selects the retained CLI test when only the moved %s module changes',
    (name) => {
      const source = `packages/serve/src/support/${name}.ts`;
      const { byPackage } = classifyChangedFiles(REPO_ROOT, [source]);
      expect(byPackage.has('packages/serve')).toBe(false);
      expect(byPackage.get('packages/cli')).toMatchObject({
        prodFiles: new Set([source]),
        collocatedTests: new Set([`packages/cli/src/${name}.test.ts`]),
      });
    },
  );

  it('gives the CLI and serve the same heap', () => {
    const heap = (pkgRel) =>
      buildPackageEnv(pkgRel, { HOME: '/scratch' }, {}).NODE_OPTIONS;
    expect(heap('packages/cli')).toBe('--max-old-space-size=6144');
    expect(heap('packages/serve')).toBe(heap('packages/cli'));
  });

  it('compares changed serve tests against the base of a module tested in the CLI', () => {
    const source = 'packages/serve/src/support/commands/autofix-pr/fix.ts';
    const test =
      'packages/serve/src/support/commands/autofix-pr/status.test.ts';
    const { byPackage } = classifyChangedFiles(REPO_ROOT, [source, test]);
    expect(byPackage.get('packages/cli')).toMatchObject({
      prodFiles: new Set([source]),
      abOnlyFiles: new Set(),
    });
    expect(byPackage.get('packages/serve')).toMatchObject({
      prodFiles: new Set(),
      abOnlyFiles: new Set([source]),
      changedTests: new Set([test]),
    });
  });

  it('compares a module tested in the CLI with the serve files changed alongside it', () => {
    const dir = 'packages/serve/src/support/commands/autofix-pr';
    const { byPackage } = classifyChangedFiles(REPO_ROOT, [
      `${dir}/fix.ts`,
      `${dir}/state.ts`,
    ]);
    expect(byPackage.get('packages/cli')).toMatchObject({
      prodFiles: new Set([`${dir}/fix.ts`]),
      abOnlyFiles: new Set([`${dir}/state.ts`]),
    });
    expect(byPackage.get('packages/serve')).toMatchObject({
      prodFiles: new Set([`${dir}/state.ts`]),
      abOnlyFiles: new Set([`${dir}/fix.ts`]),
    });
  });

  it('strips ANSI escapes before parsing vitest summary lines', () => {
    const out =
      '\x1B[2m Test Files \x1B[22m \x1B[1m\x1B[32m2 passed\x1B[39m\x1B[22m\n' +
      '\x1B[2m      Tests \x1B[22m \x1B[1m\x1B[32m14 passed\x1B[39m\x1B[22m | \x1B[33m1 skipped\x1B[39m (15)\n';
    expect(parseVitestSummary(out)).toMatchObject({
      passed: 14,
      failed: 0,
      skipped: 1,
    });
  });

  it('returns blocked on HEAD mismatch, dirty tracked tree, or missing node_modules', async () => {
    const dir = makeTempRepo({ linkNodeModules: false });
    const head = commitFiles(
      dir,
      {
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
        }),
        'packages/demo/src/a.ts': 'export const ok = true;\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'feat']);
    const head2 = commitFiles(
      dir,
      { 'packages/demo/src/a.ts': 'export const ok = false;\n' },
      'change',
    );

    const mismatch = await verifyCheckout({
      prKey: 'github.com/o/r#1',
      headSha: head,
      checkout: dir,
    });
    expect(mismatch.status).toBe('blocked');
    expect(mismatch.evidence).toContain('does not match');

    const noDeps = await verifyCheckout({
      prKey: 'github.com/o/r#1',
      headSha: head2,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(noDeps.status).toBe('blocked');
    expect(noDeps.evidence).toContain('node_modules');

    writeFileSync(
      join(dir, 'packages/demo/src/a.ts'),
      'export const ok = 1;\n',
    );
    const dirty = await verifyCheckout({
      prKey: 'github.com/o/r#1',
      headSha: head2,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(dirty.status).toBe('blocked');
    expect(dirty.evidence).toContain('uncommitted');
  });

  it('returns not_applicable for bilingual docs-only changes and fails when Chinese pair is missing', async () => {
    const dir = makeTempRepo({ linkNodeModules: false });
    commitFiles(dir, { 'README.md': '# Base\n' }, 'base');
    git(dir, ['checkout', '-b', 'docs-pr']);
    const missingPairHead = commitFiles(
      dir,
      { 'docs/design/demo.md': '# Demo\n' },
      'docs missing zh',
    );
    const failed = await verifyCheckout({
      prKey: 'github.com/o/r#2',
      headSha: missingPairHead,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(failed.status).toBe('failed');
    expect(failed.evidence).toContain('demo.zh-CN.md');

    const completeHead = commitFiles(
      dir,
      { 'docs/design/demo.zh-CN.md': '# 示例\n' },
      'add zh pair',
    );
    const ok = await verifyCheckout({
      prKey: 'github.com/o/r#2',
      headSha: completeHead,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(ok).toMatchObject({
      status: 'not_applicable',
      noExecutableChange: true,
    });
  });

  it('runs real targeted Vitest, zero-mutation A/B, and mutation verification without dirtying checkout', async () => {
    const dir = makeTempRepo({ linkNodeModules: true });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
        }),
        'packages/demo/vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  return false;\n}\n',
        'packages/demo/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { isAllowed } from './guard.js';\nit('rejects false', () => { expect(isAllowed(false)).toBe(false); });\n",
      },
      'base',
    );

    git(dir, ['checkout', '-b', 'feat-guard']);
    const goodHead = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  if (flag === true) {\n    return true;\n  }\n  return false;\n}\n',
        'packages/demo/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { isAllowed } from './guard.js';\nit('allows only strict true', () => {\n  expect(isAllowed(true)).toBe(true);\n  expect(isAllowed(false)).toBe(false);\n});\n",
      },
      'implement strict guard',
    );

    const passed = await verifyCheckout({
      prKey: 'github.com/o/r#10',
      headSha: goodHead,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(passed.status).toBe('passed');
    expect(passed.ab).toContain('base FAIL vs head PASS');
    expect(passed.mutation).toContain('killed');
    expect(git(dir, ['status', '--porcelain'])).toBe('');

    // Weak test that passes identically on base must be flagged inconclusive, never passed.
    git(dir, ['checkout', '-b', 'weak-test', 'main']);
    const weakHead = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  if (flag === true) {\n    return true;\n  }\n  return false;\n}\n',
      },
      'prod change without witnessing test',
    );
    const inconclusive = await verifyCheckout({
      prKey: 'github.com/o/r#11',
      headSha: weakHead,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(inconclusive.status).toBe('inconclusive');
    expect(inconclusive.evidence).toContain('A/B did not diverge');

    // Failing test must return failed so pipeline routes back for repair.
    git(dir, ['checkout', '-b', 'broken-pr', 'main']);
    const brokenHead = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  if (flag === false) {\n    return true;\n  }\n  return false;\n}\n',
      },
      'break guard',
    );
    const failed = await verifyCheckout({
      prKey: 'github.com/o/r#12',
      headSha: brokenHead,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(failed.status).toBe('failed');
    expect(failed.evidence).toContain('Targeted tests failed');

    // A/B diverges on the new export, but an added branch guard has no test catching its mutation.
    git(dir, ['checkout', '-b', 'survived-mutant', 'main']);
    const survivedHead = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean, extra = false): boolean {\n  if (extra === true) {\n    return true;\n  }\n  return flag;\n}\n',
        'packages/demo/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { isAllowed } from './guard.js';\nit('checks only flag', () => {\n  expect(isAllowed(true)).toBe(true);\n});\n",
      },
      'untested extra guard',
    );
    const survived = await verifyCheckout({
      prKey: 'github.com/o/r#13',
      headSha: survivedHead,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(survived.status).toBe('inconclusive');
    expect(survived.evidence).toContain('mutation survived');
  });

  it.each([
    {
      name: 'uses changed consumer tests for A/B without duplicating the producer mutation',
      consumerTestBody: 'expect(allowed(true)).toBe(true);',
      status: 'passed',
    },
    {
      name: 'does not count a base run with passing assertions and an unhandled error as A/B divergence',
      consumerTestBody: `expect(allowed(false)).toBe(false);
        if (!allowed(true)) void Promise.reject(new Error('fixture worker error'));`,
      status: 'blocked',
    },
    {
      name: 'does not count a Vitest hook timeout as A/B divergence',
      consumerTestBody: 'expect(allowed(false)).toBe(false);',
      consumerHook: `afterEach(() => {
        if (!allowed(true)) return new Promise(() => {});
      }, 50);`,
      status: 'blocked',
    },
  ])('$name', async ({ consumerTestBody, consumerHook = '', status }) => {
    const dir = makeTempRepo();
    const config = "export default { test: { environment: 'node' } };\n";
    const producer = 'packages/producer/src/guard.ts';
    const consumerTest = 'packages/consumer/src/guard.test.ts';
    const consumerImports =
      "import { afterEach, expect, it } from 'vitest';\nimport { allowed } from '../../producer/src/guard.js';\n";
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/producer/package.json': '{"type":"module"}',
        'packages/producer/vitest.config.ts': config,
        'packages/consumer/package.json': '{"type":"module"}',
        'packages/consumer/vitest.config.ts': config,
        [producer]:
          'export function allowed(flag: boolean) {\n  return false;\n}\n',
        'packages/producer/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { allowed } from './guard.js';\nit('rejects false', () => expect(allowed(false)).toBe(false));\n",
        [consumerTest]:
          consumerImports +
          "it('rejects false', () => expect(allowed(false)).toBe(false));\n",
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'cross-package']);
    const head = commitFiles(
      dir,
      {
        [producer]:
          'export function allowed(flag: boolean) {\n  return flag === true;\n}\n',
        [consumerTest]:
          consumerImports +
          `${consumerHook}\nit('checks guard', () => { ${consumerTestBody} });\n`,
      },
      'change producer behavior and assert it in the consumer',
    );

    const result = await verifyCheckout({
      prKey: 'github.com/o/r#30',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });

    expect(result.status, result.evidence).toBe(status);
    if (status === 'passed') {
      expect(result.ab).toContain('base FAIL vs head PASS');
      expect(result.ab).toContain(
        '1 prod files substituted in packages/consumer',
      );
      expect(result.mutation).toContain('killed 1/1');
    } else {
      expect(result.evidence).toContain(
        'A/B base overlay did not complete in packages/consumer',
      );
    }
    expect(git(dir, ['status', '--porcelain'])).toBe('');
  });

  it.each([
    ['with', '{"type":"module","scripts":{"build":"node build.js"}}', 'passed'],
    ['without', '{"type":"module"}', 'inconclusive'],
  ])(
    'keeps the original no-owner path %s a build',
    async (_label, pkgJson, status) => {
      const dir = makeTempRepo();
      commitFiles(
        dir,
        {
          '.gitignore': 'node_modules\n',
          'packages/producer/package.json': pkgJson,
          'packages/producer/build.js':
            "import { flag } from './src/guard.js';\nif (typeof flag !== 'boolean') throw new Error('not a boolean');\n",
          'packages/producer/src/guard.js': 'export const flag = false;\n',
          'packages/consumer/package.json': '{"type":"module"}',
          'packages/consumer/vitest.config.ts': 'export default {};\n',
        },
        'base',
      );
      git(dir, ['checkout', '-b', 'no-owner-suite']);
      const head = commitFiles(
        dir,
        {
          'packages/producer/src/guard.js': 'export const flag = true;\n',
          'packages/consumer/src/unrelated.test.ts':
            "import { expect, it } from 'vitest';\nit('tests only the consumer', () => expect('ready').toHaveLength(5));\n",
        },
        'change producer and an unrelated consumer test',
      );

      const result = await verifyCheckout({
        prKey: 'github.com/o/r#31',
        headSha: head,
        checkout: dir,
        baseRefName: 'main',
      });
      expect(result.status, result.evidence).toBe(status);
      if (status === 'passed')
        expect(result.ab).toContain('verified via build');
    },
  );

  it.each([
    ['witnesses the change', 'expect(flag).toBe(true);', 'passed'],
    [
      'passes unchanged on base',
      'expect(typeof flag).toBe("boolean");',
      'inconclusive',
    ],
  ])(
    'still compares a related consumer when no owner suite ran and a build succeeded: %s',
    async (_label, assertion, status) => {
      const dir = makeTempRepo();
      commitFiles(
        dir,
        {
          '.gitignore': 'node_modules\n',
          'packages/producer/package.json':
            '{"type":"module","scripts":{"build":"node build.js"}}',
          'packages/producer/build.js':
            "import { flag } from './src/guard.js';\nif (typeof flag !== 'boolean') throw new Error('not a boolean');\n",
          'packages/producer/src/guard.js': 'export const flag = false;\n',
          'packages/consumer/package.json': '{"type":"module"}',
          'packages/consumer/vitest.config.ts': 'export default {};\n',
        },
        'base',
      );
      git(dir, ['checkout', '-b', 'related-consumer']);
      const head = commitFiles(
        dir,
        {
          'packages/producer/src/guard.js': 'export const flag = true;\n',
          'packages/consumer/src/guard.test.ts':
            "import { expect, it } from 'vitest';\nimport { flag } from '../../producer/src/guard.js';\n" +
            `it('checks flag', () => { ${assertion} });\n`,
        },
        'change the producer and assert it from the consumer',
      );

      const result = await verifyCheckout({
        prKey: 'github.com/o/r#32',
        headSha: head,
        checkout: dir,
        baseRefName: 'main',
      });
      expect(result.status, result.evidence).toBe(status);
      if (status === 'passed') {
        expect(result.ab).toContain('base FAIL vs head PASS');
        expect(result.ab).toContain(
          '1 prod files substituted in packages/consumer',
        );
        expect(result.mutation).toContain('witnessed by a consumer suite');
      } else {
        expect(result.evidence).toContain('A/B did not diverge');
      }
      expect(git(dir, ['status', '--porcelain'])).toBe('');
    },
  );

  it.each([
    ['keeps co-changed package APIs on the same base revision', false],
    [
      'rotates mutation candidates across packages within the shared budget',
      true,
    ],
    ['does not count a timed-out mutation as killed', true, 'timeout'],
    ['blocks when an existing base blob cannot be read', false, 'missing-blob'],
  ])('%s', async (_name, changeBehavior, fault) => {
    const dir = makeTempRepo();
    const producer = 'packages/a/src/guard.ts';
    const dependency = 'packages/b/src/flag.ts';
    const guard = (name, extra = '') =>
      `import { ${name} } from '../../b/src/flag.js';\nexport const ready = () => ${name}();\n${extra}`;
    const flag = (name, value) =>
      `export function ${name}() {\n  return ${value};\n}\n`;
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/a/package.json': '{"type":"module"}',
        'packages/b/package.json': '{"type":"module"}',
        'packages/a/vitest.config.ts': 'export default {};\n',
        'packages/b/vitest.config.ts': 'export default {};\n',
        [producer]: guard('oldFlag'),
        [dependency]: flag('oldFlag', true),
        'packages/a/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { ready } from './guard.js';\nit('reads flag', () => expect(typeof ready()).toBe('boolean'));\n",
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'co-changed-packages']);
    const head = commitFiles(
      dir,
      {
        [producer]: guard(
          'newFlag',
          'export function unused() {\n  if (Date.now() >= 2) return true;\n  return false;\n}\n',
        ),
        [dependency]: flag('newFlag', !changeBehavior),
        ...(changeBehavior
          ? {
              'packages/b/src/flag.test.ts':
                fault === 'timeout'
                  ? "import { afterEach, expect, it } from 'vitest';\nimport { newFlag } from './flag.js';\nit('returns a boolean', () => expect(typeof newFlag()).toBe('boolean'));\nafterEach(() => { if (newFlag()) return new Promise(() => {}); }, 50.5);\n"
                  : "import { expect, it } from 'vitest';\nimport { newFlag } from './flag.js';\nit('rejects the flag', () => expect(newFlag()).toBe(false));\n",
            }
          : {}),
      },
      'rename both sides and optionally change the flag',
    );

    if (fault === 'missing-blob') {
      const blob = git(dir, ['rev-parse', `main:${dependency}`]);
      rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    }
    const result = await verifyCheckout({
      prKey: 'github.com/o/r#32',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    if (fault === 'missing-blob') {
      expect(result.status, result.evidence).toBe('blocked');
      expect(result.evidence).toContain(
        `Unable to read base source ${dependency}`,
      );
    } else if (fault === 'timeout') {
      expect(result.status, result.evidence).toBe('blocked');
      expect(result.evidence).toContain(
        'Mutation overlay did not complete in packages/b',
      );
    } else if (changeBehavior) {
      expect(result.status, result.evidence).toBe('passed');
      expect(result.mutation).toContain('killed 1/2 (flag.ts:2');
    } else {
      expect(result.status, result.evidence).toBe('inconclusive');
      expect(result.evidence).toContain('A/B did not diverge');
    }
  });

  it('blocks when no base ref is available instead of guessing HEAD~1', async () => {
    const dir = makeTempRepo({ linkNodeModules: false });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/src/a.ts': 'export const a = 1;\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(
      dir,
      {
        'docs/notes.md': '# docs-only tip\n',
      },
      'docs tip',
    );
    git(dir, ['branch', '-D', 'main']);
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#20',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('blocked');
    expect(res.evidence).toContain('Unable to resolve merge-base');
  });

  it('blocks when a non-ignored untracked file is present', async () => {
    const dir = makeTempRepo({ linkNodeModules: false });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'README.md': '# Base\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(dir, { 'README.md': '# Changed\n' }, 'docs');
    writeFileSync(join(dir, 'untracked-helper.js'), 'export const x = 1;\n');
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#21',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('blocked');
    expect(res.evidence).toContain('untracked');
  });

  it('fails closed when changed production files are never loaded by tests', async () => {
    const dir = makeTempRepo({ linkNodeModules: true });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
        }),
        'packages/demo/vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  return false;\n}\n',
        'packages/demo/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nit('does not load the changed module', () => { expect(1).toBe(1); });\n",
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  if (flag === true) {\n    return true;\n  }\n  return false;\n}\n',
      },
      'change unloaded production file',
    );
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#22',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('inconclusive');
    expect(res.evidence).toContain('did not load any changed production file');
  });

  it('fails closed when a new production file has no executable mutant', async () => {
    const dir = makeTempRepo({ linkNodeModules: true });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
        }),
        'packages/demo/vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
        'packages/demo/src/seed.ts': 'export const seed = 1;\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(
      dir,
      {
        'packages/demo/src/fresh.ts': "export const fresh = 'new';\n",
        'packages/demo/src/fresh.test.ts':
          "import { expect, it } from 'vitest';\nimport { fresh } from './fresh.js';\nit('imports fresh', () => { expect(fresh).toBe('new'); });\n",
      },
      'add new module',
    );
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#23',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('inconclusive');
    expect(res.evidence).toContain('No executable guard/branch mutant');
  });

  it('passes a new production module with load-bearing A/B and mutation proof', async () => {
    const dir = makeTempRepo({ linkNodeModules: true });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
        }),
        'packages/demo/vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
        'packages/demo/src/seed.ts': 'export const seed = 1;\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(
      dir,
      {
        'packages/demo/src/fresh.ts':
          'export function isFresh(flag: boolean): boolean {\n  if (flag === true) {\n    return true;\n  }\n  return false;\n}\n',
        'packages/demo/src/fresh.test.ts':
          "import { expect, it } from 'vitest';\nimport { isFresh } from './fresh.js';\nit('checks fresh', () => { expect(isFresh(true)).toBe(true); expect(isFresh(false)).toBe(false); });\n",
      },
      'add load-bearing new module',
    );
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#25',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('passed');
    expect(res.ab).toContain('base FAIL vs head PASS');
    expect(res.mutation).toContain('killed');
  });

  it('fails closed when a modified production file only adds a rule-less export', async () => {
    const dir = makeTempRepo({ linkNodeModules: true });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
        }),
        'packages/demo/vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
        'packages/demo/src/guard.ts': 'export const existing = 1;\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export const existing = 1;\nexport const brandNew = 42;\n',
        'packages/demo/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { brandNew } from './guard.js';\nit('reads new export', () => { expect(brandNew).toBe(42); });\n",
      },
      'add rule-less export',
    );
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#26',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('inconclusive');
    expect(res.evidence).toContain('No executable guard/branch mutant');
  });

  it('allows verifier build output to leave untracked files', async () => {
    const dir = makeTempRepo({ linkNodeModules: true });
    commitFiles(
      dir,
      {
        '.gitignore': 'node_modules\n',
        'packages/demo/package.json': JSON.stringify({
          name: '@demo/pkg',
          type: 'module',
          scripts: { build: 'node build.js' },
        }),
        'packages/demo/build.js':
          "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('build', { recursive: true });\nwriteFileSync('build/out.js', '// built\\n');\n",
        'packages/demo/vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  return false;\n}\n',
      },
      'base',
    );
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(
      dir,
      {
        'packages/demo/src/guard.ts':
          'export function isAllowed(flag: boolean): boolean {\n  if (flag === true) {\n    return true;\n  }\n  return false;\n}\n',
        'packages/demo/src/guard.test.ts':
          "import { expect, it } from 'vitest';\nimport { isAllowed } from './guard.js';\nit('checks allowed', () => { expect(isAllowed(true)).toBe(true); expect(isAllowed(false)).toBe(false); });\n",
      },
      'change guard',
    );
    const res = await verifyCheckout({
      prKey: 'github.com/o/r#27',
      headSha: head,
      checkout: dir,
      baseRefName: 'main',
    });
    expect(res.status).toBe('passed');
    expect(res.mutation).toContain('killed');
  });

  it('blocks when git inspection fails instead of treating the output as clean', async () => {
    const dir = makeTempRepo({ linkNodeModules: false });
    commitFiles(dir, { 'README.md': '# Base\n' }, 'base');
    git(dir, ['checkout', '-b', 'pr']);
    const head = commitFiles(dir, { 'README.md': '# Docs\n' }, 'docs');
    const bin = mkdtempSync(join(tmpdir(), 'strict-pr-verifier-bin-'));
    tempDirs.push(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shim = join(bin, 'git');
    const writeShim = (pattern) =>
      writeFileSync(
        shim,
        `#!/bin/sh\nfor a in "$@"; do\n  case "$a" in\n    ${pattern}) exit 1;;\n  esac\ndone\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
    const oldPath = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${oldPath}`;
      writeShim('status');
      const statusFailed = await verifyCheckout({
        prKey: 'github.com/o/r#24',
        headSha: head,
        checkout: dir,
        baseRefName: 'main',
      });
      expect(statusFailed.status).toBe('blocked');
      expect(statusFailed.evidence).toContain('worktree status');
      writeShim('*..*');
      const diffFailed = await verifyCheckout({
        prKey: 'github.com/o/r#24',
        headSha: head,
        checkout: dir,
        baseRefName: 'main',
      });
      expect(diffFailed.status).toBe('blocked');
      expect(diffFailed.evidence).toContain('changed files');
      writeShim('--diff-filter=U');
      const unmergedFailed = await verifyCheckout({
        prKey: 'github.com/o/r#24',
        headSha: head,
        checkout: dir,
        baseRefName: 'main',
      });
      expect(unmergedFailed.status).toBe('blocked');
      expect(unmergedFailed.evidence).toContain('unresolved merge conflicts');
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('isolates PR build and test stages from the operator home and xdg dirs', async () => {
    const operatorHome = mkdtempSync(join(tmpdir(), 'strict-operator-home-'));
    tempDirs.push(operatorHome);
    const operatorXdg = join(operatorHome, 'xdg-config');
    const operatorQwen = join(operatorHome, '.qwen');
    mkdirSync(operatorXdg, { recursive: true });
    writeFileSync(join(operatorHome, 'operator-secret.txt'), 'secret');
    const previous = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      QWEN_HOME: process.env.QWEN_HOME,
    };
    process.env.HOME = operatorHome;
    process.env.XDG_CONFIG_HOME = operatorXdg;
    process.env.QWEN_HOME = operatorQwen;
    try {
      const dir = makeTempRepo({ linkNodeModules: true });
      commitFiles(
        dir,
        {
          '.gitignore': 'node_modules\n',
          'packages/demo/package.json': JSON.stringify({
            name: '@demo/pkg',
            type: 'module',
            scripts: { build: 'node build.js' },
          }),
          'packages/demo/build.js':
            `const forbidden = [${JSON.stringify(operatorHome)}, ${JSON.stringify(operatorXdg)}, ${JSON.stringify(operatorQwen)}];\n` +
            'if (!process.env.HOME || forbidden.includes(process.env.HOME) || forbidden.includes(process.env.XDG_CONFIG_HOME) || forbidden.includes(process.env.QWEN_HOME)) process.exit(1);\n',
          'packages/demo/vitest.config.ts':
            "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
          'packages/demo/src/guard.ts':
            'export function isAllowed(flag: boolean): boolean {\n  return false;\n}\n',
        },
        'base',
      );
      git(dir, ['checkout', '-b', 'pr']);
      const head = commitFiles(
        dir,
        {
          'packages/demo/src/guard.ts':
            'export function isAllowed(flag: boolean): boolean {\n  if (flag === true) {\n    return true;\n  }\n  return false;\n}\n',
          'packages/demo/src/guard.test.ts':
            `import { expect, it } from 'vitest';\nimport { existsSync } from 'node:fs';\nimport { join } from 'node:path';\nimport { isAllowed } from './guard.js';\n` +
            `it('checks isolated env', () => {\n  expect(isAllowed(true)).toBe(true);\n  expect(isAllowed(false)).toBe(false);\n` +
            `  expect(process.env.HOME).toBeTruthy();\n  expect(process.env.HOME).not.toBe(${JSON.stringify(operatorHome)});\n` +
            `  expect(process.env.XDG_CONFIG_HOME).not.toBe(${JSON.stringify(operatorXdg)});\n` +
            `  expect(process.env.QWEN_HOME).not.toBe(${JSON.stringify(operatorQwen)});\n` +
            `  expect(existsSync(join(process.env.HOME, 'operator-secret.txt'))).toBe(false);\n});\n`,
        },
        'isolate env',
      );
      const res = await verifyCheckout({
        prKey: 'github.com/o/r#28',
        headSha: head,
        checkout: dir,
        baseRefName: 'main',
      });
      expect(res.status).toBe('passed');
      expect(res.mutation).toContain('killed');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
