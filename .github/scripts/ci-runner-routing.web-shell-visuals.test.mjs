// Install and baseline-cache regression guards for web-shell-visuals.yml.
// Split from ci-runner-routing.test.mjs to keep the main routing suite under
// the diff-scoped test file size ratchet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const workflowsDir = join(scriptsDir, '..', 'workflows');

describe('web-shell-visuals.yml install and baseline-cache contract', () => {
  const doc = parse(
    readFileSync(join(workflowsDir, 'web-shell-visuals.yml'), 'utf8'),
  );
  const ciDoc = parse(readFileSync(join(workflowsDir, 'ci.yml'), 'utf8'));
  const steps = doc.jobs.capture.steps;

  it('registers this split suite in ci.yml HELPER_TESTS', () => {
    const suites = String(ciDoc.env.HELPER_TESTS).trim().split(/\s+/);
    assert.ok(
      suites.includes(
        '.github/scripts/ci-runner-routing.web-shell-visuals.test.mjs',
      ),
      'ci.yml HELPER_TESTS must run the split web-shell visuals suite',
    );
    assert.ok(
      doc.on.pull_request.paths.includes(
        '.github/scripts/ci-runner-routing.web-shell-visuals.test.mjs',
      ),
      'editing these guards must re-run the workflow they pin',
    );
  });

  it('keeps client unit-test and markdown edits out of the visual triggers', () => {
    // Pure unit-test or markdown edits inside packages/web-shell/client cannot
    // change rendered pixels and must not trigger the ~30-60m visual capture.
    for (const excluded of [
      '!packages/web-shell/client/**/*.test.ts',
      '!packages/web-shell/client/**/*.test.tsx',
      '!packages/web-shell/client/**/*.md',
    ]) {
      assert.ok(
        doc.on.pull_request.paths.includes(excluded),
        `${excluded} must be excluded from visual capture triggers`,
      );
    }
  });

  it('builds only the workspace dependencies the visuals runtime imports', () => {
    // Head and base pnpm installs skip the 40-package root prepare build and
    // compile only the workspace dependencies that Vite dev and the visual
    // specs import. `@qwen-code/sdk` belongs to that set even though Vite
    // aliases it to source: the specs' own Node process resolves
    // `@qwen-code/sdk/daemon` through the package exports, so without its dist
    // Playwright loads zero specs and both capture arms render nothing.
    const headInstall = steps.find(
      (step) => step.name === 'Install dependencies',
    );
    assert.equal(headInstall?.env?.QWEN_SKIP_PREPARE, '1');
    const headBuild = steps.find(
      (step) =>
        step.name === 'Build workspace dependencies for web-shell visuals',
    );
    const baseInstall = steps.find((step) => step.id === 'base_install');
    // Tokenised, not `includes`: `--filter @qwen-code/sdk` is a substring of
    // `--filter @qwen-code/sdk-protocol`, so a plain match would stay green
    // with the SDK missing.
    const filters = (text) =>
      [...String(text).matchAll(/--filter\s+(@[\w./-]+)/g)]
        .map((match) => match[1])
        .sort();
    const expected = [
      '@qwen-code/acp-bridge',
      '@qwen-code/channel-base',
      '@qwen-code/channel-github',
      '@qwen-code/qwen-code-core',
      '@qwen-code/sdk',
      '@qwen-code/sdk-protocol',
    ];
    // Both arms render the same before-specs, so both need the same packages.
    assert.deepEqual(
      filters(headBuild?.run),
      expected,
      'head visual dep build must filter exactly these packages',
    );
    assert.deepEqual(
      filters(baseInstall?.run),
      expected,
      'base visual dep build must filter exactly these packages',
    );
  });

  it('reuses an exact baseline cache hit and saves only a clean capture', () => {
    const capture = steps.find(
      (step) => step.name === 'Capture before (base) screenshots',
    );
    const baseCacheRestore = steps.find((step) => step.id === 'base_cache');
    const baseInstall = steps.find((step) => step.id === 'base_install');
    const baseCacheSave = steps.find(
      (step) => step.name === 'Save before (base) screenshots cache',
    );
    assert.match(
      String(baseCacheRestore?.uses || ''),
      /^actions\/cache\/restore@/,
    );
    assert.equal(baseCacheRestore?.with?.['restore-keys'], undefined);
    assert.ok(
      String(baseInstall?.if || '').includes(
        "steps.base_cache.outputs.cache-hit != 'true'",
      ),
      'base install must skip on exact before-screenshot cache hit',
    );
    assert.ok(
      String(baseInstall?.run || '').includes('QWEN_SKIP_PREPARE=1'),
      'base pnpm install must skip root prepare',
    );
    assert.ok(
      String(capture?.if || '').includes(
        "steps.base_cache.outputs.cache-hit != 'true'",
      ),
      'base capture must skip on exact before-screenshot cache hit',
    );
    assert.match(String(baseCacheSave?.uses || ''), /^actions\/cache\/save@/);
    assert.ok(
      String(baseCacheSave?.if || '').includes(
        "steps.base_capture.outcome == 'success'",
      ),
      'before-screenshot cache must only save after a clean base capture',
    );
  });

  it('keys the before cache on the spec allowlist the base capture runs', () => {
    // The key helper and the capture step each spell out the before-spec
    // allowlist. If only one of them changes, the key stops describing what was
    // actually rendered and a stale baseline is reused as the "before" panel.
    const capture = steps.find(
      (step) => step.name === 'Capture before (base) screenshots',
    );
    const specAllowlist = (text) =>
      [...String(text).matchAll(/[\w.-]+\.spec\.ts/g)]
        .map((match) => match[0])
        .sort();
    const keySpecs = specAllowlist(
      readFileSync(join(scriptsDir, 'web-shell-visuals-cache-key.sh'), 'utf8'),
    );
    assert.ok(keySpecs.length > 0, 'the key helper must list before-specs');
    assert.deepEqual(
      keySpecs,
      specAllowlist(capture?.run),
      'the cache key and the base capture must run the same before-specs',
    );
  });
});

describe('web-shell-visuals-cache-key.sh before-key invalidation', () => {
  const keyScript = join(scriptsDir, 'web-shell-visuals-cache-key.sh');

  // Runs the real helper against a scratch merge-base checkout holding only the
  // given files. Every other keyed path resolves to `missing` on both runs, so
  // the emitted key can differ only because one of them did.
  const beforeKey = (files) => {
    const scratch = mkdtempSync(join(tmpdir(), 'web-shell-visuals-key-'));
    try {
      const base = join(scratch, 'base');
      mkdirSync(base, { recursive: true });
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      const git = (...args) =>
        spawnSync('git', args, { cwd: base, env, encoding: 'utf8' });
      for (const [name, body] of Object.entries(files)) {
        const target = join(base, name);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, body);
      }
      assert.equal(git('init', '-q').status, 0);
      assert.equal(git('add', '-A').status, 0);
      assert.equal(
        git(
          '-c',
          'user.name=before-key-test',
          '-c',
          'user.email=before-key-test@example.invalid',
          'commit',
          '-q',
          '-m',
          'base',
        ).status,
        0,
      );
      const run = spawnSync('bash', [keyScript], {
        cwd: scratch,
        env,
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.stderr);
      assert.match(
        run.stdout.trim(),
        /^key=web-shell-visuals-before-v1-[0-9a-f]{32}$/,
      );
      return run.stdout.trim();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  it('is deterministic for one merge-base dependency state', () => {
    const lockfiles = {
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'package-lock.json': '{\n  "lockfileVersion": 3\n}\n',
    };
    assert.equal(beforeKey(lockfiles), beforeKey(lockfiles));
  });

  it('changes when only the pnpm lockfile changes', () => {
    assert.notEqual(
      beforeKey({ 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" }),
      beforeKey({
        'pnpm-lock.yaml': "lockfileVersion: '9.0'\n  bumped: true\n",
      }),
      'a pnpm-lock.yaml-only change must invalidate the before key',
    );
  });

  it('changes when only the npm fallback lockfile changes', () => {
    // A base that predates pnpm-lock.yaml installs with `npm ci`, so
    // package-lock.json is the resolution its rendered baseline depends on.
    assert.notEqual(
      beforeKey({ 'package-lock.json': '{\n  "lockfileVersion": 3\n}\n' }),
      beforeKey({ 'package-lock.json': '{\n  "lockfileVersion": 2\n}\n' }),
      'a package-lock.json-only change must invalidate the before key',
    );
  });

  it('changes when only a dependency patch changes', () => {
    // postinstall runs patch-package even with prepare skipped, and the
    // @pierre/trees patch changes what the file browser renders, so a baseline
    // captured before a patch edit must not be reused after it.
    const patch = 'patches/@pierre+trees+1.0.0-beta.6.patch';
    assert.notEqual(
      beforeKey({ [patch]: 'a\n' }),
      beforeKey({ [patch]: 'b\n' }),
      'a patches/-only change must invalidate the before key',
    );
  });
});
