// Install and baseline-cache regression guards for web-shell-visuals.yml.
// Split from ci-runner-routing.test.mjs to keep the main routing suite under
// the diff-scoped test file size ratchet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { isChanged, planWork } from './web-shell-visuals-compose.mjs';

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
        '.github/scripts/web-shell-visuals-prepare-cache.sh',
      ),
      'editing the cache-prepare helper must re-run the workflow it serves',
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
    // GitHub paths evaluation is last-match-wins, so each `!` exclusion must
    // appear after the broad `packages/web-shell/client/**` inclusion.
    const paths = doc.on.pull_request.paths;
    const clientGlobIndex = paths.indexOf('packages/web-shell/client/**');
    assert.ok(clientGlobIndex >= 0, 'client/** inclusion must be present');
    for (const excluded of [
      '!packages/web-shell/client/**/*.test.ts',
      '!packages/web-shell/client/**/*.test.tsx',
      '!packages/web-shell/client/**/*.md',
    ]) {
      const excludedIndex = paths.indexOf(excluded);
      assert.ok(
        excludedIndex > clientGlobIndex,
        `${excluded} must appear after packages/web-shell/client/**`,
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

  it('reuses an exact baseline cache hit and saves produced baselines', () => {
    const clearDirs = steps.find(
      (step) => step.name === 'Clear stale capture dirs',
    );
    const stageVisuals = steps.find((step) => step.id === 'stage_visuals');
    const baseCacheKey = steps.find((step) => step.id === 'base_cache_key');
    const capture = steps.find(
      (step) => step.name === 'Capture before (base) screenshots',
    );
    const baseCachePrepare = steps.find(
      (step) => step.id === 'base_cache_prepare',
    );
    const compose = steps.find(
      (step) =>
        step.name === 'Compose before/after and keep only changed views',
    );
    const baseCacheRestore = steps.find((step) => step.id === 'base_cache');
    const baseInstall = steps.find((step) => step.id === 'base_install');
    const baseCacheSave = steps.find(
      (step) => step.name === 'Save before (base) screenshots cache',
    );
    assert.ok(
      steps.indexOf(stageVisuals) >= 0 &&
        steps.indexOf(stageVisuals) < steps.indexOf(baseCacheKey) &&
        steps.indexOf(baseCacheKey) < steps.indexOf(baseCacheRestore) &&
        steps.indexOf(baseCacheRestore) < steps.indexOf(baseInstall) &&
        steps.indexOf(baseInstall) < steps.indexOf(capture) &&
        steps.indexOf(capture) < steps.indexOf(baseCachePrepare) &&
        steps.indexOf(baseCachePrepare) < steps.indexOf(baseCacheSave),
      'staging must precede key/restore/install/capture/prepare/save in order',
    );
    assert.ok(
      String(baseCacheKey?.if || '').includes(
        "steps.stage_visuals.outcome == 'success'",
      ),
      'before cache key must require staging to succeed first',
    );
    assert.match(
      String(baseCacheRestore?.uses || ''),
      /^actions\/cache\/restore@/,
    );
    assert.equal(baseCacheRestore?.with?.['restore-keys'], undefined);
    // Keep the cache path workspace-relative so actions/cache computes the same
    // path-version hash across runner instances while isolating each runner's
    // workspace on shared hosts.
    const cachePath = '.web-shell-before/screenshots';
    assert.equal(baseCacheRestore?.with?.path, cachePath);
    assert.equal(baseCacheSave?.with?.path, cachePath);
    assert.equal(
      baseCacheRestore?.with?.key,
      '${{ steps.base_cache_key.outputs.key }}',
    );
    assert.equal(baseCacheSave?.with?.key, baseCacheRestore?.with?.key);
    assert.equal(
      capture?.env?.WEB_SHELL_VISUALS_OUTPUT_DIR,
      '${{ github.workspace }}/.web-shell-before',
    );
    assert.equal(compose?.env?.BEFORE_DIR, cachePath);
    assert.ok(
      String(clearDirs?.run || '').includes(
        '"${GITHUB_WORKSPACE:?}/.web-shell-before"',
      ),
      'stale capture cleanup must clear the workspace-local before directory',
    );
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
    assert.equal(
      baseCachePrepare?.env?.BASE_CAPTURE_OUTCOME,
      '${{ steps.base_capture.outcome }}',
    );
    assert.ok(
      String(baseCachePrepare?.if || '').includes(
        "steps.base_capture.outcome == 'success' || steps.base_capture.outcome == 'failure'",
      ),
      'cache prepare must run whenever base capture completed (even with unrelated spec failures)',
    );
    assert.ok(
      String(baseCachePrepare?.run || '').includes(cachePath),
      'cache prepare must inspect the exact cached screenshots directory',
    );
    assert.match(String(baseCacheSave?.uses || ''), /^actions\/cache\/save@/);
    assert.ok(
      String(baseCacheSave?.if || '').includes(
        "steps.base_cache_prepare.outputs.has_screenshots == 'true'",
      ),
      'before-screenshot cache must save only when screenshots were produced',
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

  // Runs the real helper against a scratch merge-base checkout holding the
  // given committed files and optional uncommitted stagedFiles (simulating
  // stage-web-shell-visuals.sh injecting/backporting e2e files into `base/`).
  const beforeKey = (files, stagedFiles = {}) => {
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
      for (const [name, body] of Object.entries(stagedFiles)) {
        const target = join(base, name);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, body);
      }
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

  it('invalidates on changes to visual sources and shared build inputs', () => {
    for (const file of [
      'packages/web-shell/client/App.tsx',
      'packages/core/src/index.ts',
      'packages/channels/base/src/index.ts',
      'packages/channels/github/src/index.ts',
      'packages/acp-bridge/src/index.ts',
      'packages/acp-protocol/src/child/methods.ts',
      'packages/sdk-protocol/src/index.ts',
      'packages/sdk-typescript/package.json',
      'tsconfig.json',
      'package.json',
      'pnpm-workspace.yaml',
    ]) {
      assert.notEqual(
        beforeKey({ [file]: 'a\n' }),
        beforeKey({ [file]: 'b\n' }),
        `${file} change must invalidate the before key`,
      );
    }
  });

  it('changes when staged uncommitted e2e files are injected or modified in base', () => {
    const committed = {
      'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts':
        'base\n',
    };
    const unmodified = beforeKey(committed);
    const modified = beforeKey(committed, {
      'packages/web-shell/client/e2e/visuals/mobile-session-list.spec.ts':
        'backported\n',
    });
    const injected = beforeKey(committed, {
      'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts':
        'injected\n',
    });
    assert.notEqual(
      injected,
      beforeKey(committed, {
        'packages/web-shell/client/e2e/visuals/exec-tool-code-view.spec.ts':
          'updated\n',
      }),
      'editing the same injected spec must invalidate the before key',
    );
    assert.notEqual(
      unmodified,
      modified,
      'backported e2e spec edits must invalidate the before key',
    );
    assert.notEqual(
      unmodified,
      injected,
      'injected e2e specs must invalidate the before key',
    );
    assert.notEqual(
      modified,
      injected,
      'distinct staged e2e states must produce distinct keys',
    );
  });
});

describe('web-shell-visuals-prepare-cache.sh baseline save gating', () => {
  const prepareScript = join(scriptsDir, 'web-shell-visuals-prepare-cache.sh');

  const runPrepare = (outcome, files = {}) => {
    const scratch = mkdtempSync(join(tmpdir(), 'web-shell-visuals-prep-'));
    try {
      const shotsDir = join(scratch, 'screenshots');
      const outputPath = join(scratch, 'github-output.txt');
      mkdirSync(shotsDir, { recursive: true });
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(shotsDir, name), body);
      }
      const run = spawnSync('bash', [prepareScript, shotsDir], {
        env: {
          ...process.env,
          BASE_CAPTURE_OUTCOME: outcome,
          GITHUB_OUTPUT: outputPath,
        },
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.stderr);
      const manifestPath = join(shotsDir, 'manifest.txt');
      return {
        stdout: run.stdout,
        output: existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '',
        entries: readdirSync(shotsDir).sort(),
        manifest: existsSync(manifestPath)
          ? readFileSync(manifestPath, 'utf8')
          : null,
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };

  it('allows saving with a manifest when capture failed one spec but produced screenshots', () => {
    const res = runPrepare('failure', {
      'chat-dark.png': 'png-bytes',
      'chat-light.png': 'png-bytes',
    });
    assert.equal(res.output.trim(), 'has_screenshots=true');
    assert.match(res.stdout, /::warning::/);
    assert.equal(res.manifest, 'chat-dark.png\nchat-light.png\n');
    // Unproduced views (e.g. a failed spec) must stay NEW in compose, never unchanged.
    const planned = planWork(
      ['chat-dark.png', 'bulk-delete-dark.png'],
      res.entries,
    );
    assert.deepEqual(planned, [
      { name: 'bulk-delete-dark.png', hasBefore: false },
      { name: 'chat-dark.png', hasBefore: true },
    ]);
    assert.equal(isChanged({ hasBefore: false, changedPct: 0 }), true);
  });

  it('skips saving with a warning when capture produced no screenshots', () => {
    const res = runPrepare('failure', { 'notes.txt': 'not a screenshot' });
    assert.equal(res.output.trim(), 'has_screenshots=false');
    assert.match(res.stdout, /::warning::/);
    assert.equal(res.manifest, null);
  });

  it('skips saving with a warning when capture did not complete', () => {
    const res = runPrepare('skipped', { 'chat-dark.png': 'stale' });
    assert.equal(res.output.trim(), 'has_screenshots=false');
    assert.match(res.stdout, /::warning::/);
    assert.equal(res.manifest, null);
  });
});
