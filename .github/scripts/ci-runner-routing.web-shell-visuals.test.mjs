// Install and baseline-cache regression guards for web-shell-visuals.yml.
// Split from ci-runner-routing.test.mjs to keep the main routing suite under
// the diff-scoped test file size ratchet.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const workflowsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'workflows',
);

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
    // compile only the five workspace dependencies needed by Vite dev and the
    // visual specs.
    const headInstall = steps.find(
      (step) => step.name === 'Install dependencies',
    );
    assert.equal(headInstall?.env?.QWEN_SKIP_PREPARE, '1');
    const headBuild = steps.find(
      (step) =>
        step.name === 'Build workspace dependencies for web-shell visuals',
    );
    for (const pkg of [
      '@qwen-code/qwen-code-core',
      '@qwen-code/acp-bridge',
      '@qwen-code/sdk-protocol',
      '@qwen-code/channel-base',
      '@qwen-code/channel-github',
    ]) {
      assert.ok(
        String(headBuild?.run || '').includes(`--filter ${pkg}`),
        `head visual dep build must include ${pkg}`,
      );
    }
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
});
