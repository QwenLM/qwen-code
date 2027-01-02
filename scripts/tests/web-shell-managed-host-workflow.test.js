/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The managed-host mount entry is unpublished: it is absent from the package
// `exports` and `files`, and no consumer in the repo imports it. Its only
// protection against rot is this lane. It previously rode `npm run build`,
// which charged every local build and every fresh-clone `prepare` for a full
// non-externalized bundle; moving it here is only a fix if BOTH halves hold —
// the lane really runs the mode, and the default build really stopped doing so.
// These assertions pin that split, because either half silently regressing
// leaves the entry unprotected or the tax back in place with every suite green.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const workflowSource = readFileSync(
  path.join(repoRoot, '.github/workflows/web-shell-managed-host.yml'),
  'utf8',
);
const workflow = parse(workflowSource);
// `on:` parses as the boolean true in YAML 1.1.
const triggers = workflow[true] ?? workflow['on'];
const job = workflow.jobs.build;
const pkg = JSON.parse(
  readFileSync(path.join(repoRoot, 'packages/web-shell/package.json'), 'utf8'),
);
const stepNamed = (name) =>
  job.steps.find((candidate) => candidate.name === name);

describe('managed host build lane', () => {
  it('runs on pull requests, post-merge pushes and manual dispatch', () => {
    expect(Object.keys(triggers).sort()).toEqual([
      'pull_request',
      'push',
      'workflow_dispatch',
    ]);
    expect(triggers.push.branches).toEqual(['main']);
    expect(triggers.pull_request.branches).toContain('main');
  });

  it('triggers on the entry, its build wiring and itself', () => {
    // A path filter that misses the config or the entry would report "skipped"
    // on the very changes that can break the mode — agreement without a run.
    // The set is exact rather than `arrayContaining`: this lane builds core,
    // acp-bridge and the SDK from source and reads `WEB_SHELL_BUILD_TARGET`
    // from `vite.config.ts`, so a filter that omits any of them reports
    // "skipped" on the change that breaks it. An exact set also means an entry
    // cannot be dropped from the workflow with this suite still green.
    const expectedPaths = [
      '!**/*.md',
      '!**/*.spec.*',
      '!**/*.test.*',
      '!**/__snapshots__/**',
      '!**/__tests__/**',
      '.github/workflows/web-shell-managed-host.yml',
      'packages/acp-bridge/package.json',
      'packages/acp-bridge/src/**',
      'packages/acp-protocol/package.json',
      'packages/acp-protocol/src/**',
      'packages/channels/base/package.json',
      'packages/channels/base/src/**',
      'packages/core/package.json',
      'packages/core/src/**',
      'packages/sdk-protocol/package.json',
      'packages/sdk-protocol/src/**',
      'packages/sdk-typescript/package.json',
      'packages/sdk-typescript/src/**',
      'packages/web-shell/client/**',
      'packages/web-shell/package.json',
      'packages/web-shell/pierre-build.ts',
      'packages/web-shell/vite.config.ts',
      'packages/web-shell/vite.lib.config.ts',
      'pnpm-lock.yaml',
    ];
    for (const trigger of [triggers.pull_request, triggers.push]) {
      expect(trigger.paths).toHaveLength(expectedPaths.length);
      expect([...trigger.paths].sort()).toEqual(expectedPaths);
    }
  });

  it('builds PR code with a read-only token and no secrets on either arm', () => {
    // A job-level `permissions:` block replaces the workflow default, so the
    // job's effective scope is the one the untrusted build actually runs with.
    expect(job.permissions ?? workflow.permissions).toEqual({
      contents: 'read',
    });
    expect(workflowSource).not.toContain('pull_request_target');
    // Match any expression that reads the context: `${{ toJSON(secrets) }}` is
    // as much a read as `secrets.TOKEN`. The conflict check below is the
    // control — the workflow's own `${{ github.* }}` expressions, which a guard
    // broadened to every expression would red on instead of passing silently.
    const secretRef = /\$\{\{(?:'[^']*'|[^'}]|\}(?!\}))*\bsecrets\b/i;
    expect("${{ format('{0}', secrets.X) }}").toMatch(secretRef);
    expect("${{ format('{{{0}}}', secrets.X) }}").toMatch(secretRef);
    expect('${{ github.ref }} # no secrets').not.toMatch(secretRef);
    expect(workflowSource).not.toMatch(secretRef);
    expect(workflowSource).toMatch(/\$\{\{\s*github\./);
    // Both self-hosted arms keep this credential-free boundary. The split is
    // capacity, not trust: the disposable pool is sized for untrusted forks,
    // so trusted repo triggers and trusted PRs take the persistent x64 fleet.
    // The per-event routing matrix lives in
    // .github/scripts/ci-runner-routing.test.mjs; pin the shape here.
    expect(job['runs-on']).toBe(
      '${{ (github.repository == \'QwenLM/qwen-code\' && vars.MAINTAINER_ECS_RUNNER_DISABLED != \'true\') && ((github.event_name != \'pull_request\' || github.event.pull_request.head.repo.full_name == github.repository || contains(fromJSON(\'["OWNER","MEMBER","COLLABORATOR"]\'), github.event.pull_request.author_association)) && fromJSON(\'["self-hosted", "linux", "x64", "ecs-qwen"]\') || fromJSON(\'["self-hosted", "ecs-qwen-ephemeral"]\')) || fromJSON(\'["ubuntu-latest"]\') }}',
    );
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    const checkout = job.steps.find((step) =>
      String(step.uses ?? '').startsWith('actions/checkout@'),
    );
    expect(checkout.with['persist-credentials']).toBe(false);
  });

  it('bounds the job and never cancels a post-merge witness', () => {
    // The ceiling follows the arm the selector picks: 90 prices the
    // disposable pool's cold install, and the warm persistent fleet keeps the
    // hosted 20. The trust terms are spelled exactly as runs-on spells them.
    expect(job['timeout-minutes']).toBe(
      "${{ (github.repository == 'QwenLM/qwen-code' && github.event_name == 'pull_request' && vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true' && !(github.event.pull_request.head.repo.full_name == github.repository || contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.pull_request.author_association))) && 90 || 20 }}",
    );
    // Key pushes by commit SHA so queued post-merge runs cannot displace each
    // other: GitHub keeps only one pending run per concurrency group regardless
    // of cancel-in-progress.
    expect(workflow.concurrency.group).toBe(
      "${{ github.workflow }}-${{ github.event.pull_request.number || (github.event_name == 'push' && github.sha) || github.ref }}",
    );
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });

  it('prepares the disposable pool without changing hosted setup', () => {
    const hostedNode = stepNamed('Set up Node.js 22.x');
    expect(hostedNode.if).toBe("${{ runner.environment == 'github-hosted' }}");
    const poolNode = stepNamed('Use pre-installed Node.js (self-hosted)');
    expect(poolNode.uses).toBe('./.github/actions/self-hosted-node');
    expect(poolNode.if).toBe("${{ runner.environment == 'self-hosted' }}");
    const diskFloor = stepNamed('Disk floor gate (self-hosted)');
    expect(diskFloor.if).toBe("${{ runner.environment == 'self-hosted' }}");
    expect(diskFloor.env).toEqual({
      DISK_FLOOR_MIN_FREE_KB: '8388608',
      DISK_FLOOR_MAX_USED_PCT: '85',
    });
    // The invocation and its position are what make the gate act: a gutted
    // `run:` that keeps the name and both overrides, or a gate moved below
    // the install it exists to protect, must red here as it does in the
    // sibling capture suite.
    expect(diskFloor.run).toBe(
      'bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"',
    );
    const names = job.steps.map((step) => step.name);
    expect(names.indexOf('Disk floor gate (self-hosted)')).toBeLessThan(
      names.indexOf('Install dependencies'),
    );
  });

  it('builds the managed-host mode without the monorepo prepare build', () => {
    expect(stepNamed('Build the managed host entry').run).toBe(
      'npm run build:managed-host --workspace=@qwen-code/web-shell',
    );
    // #22985: this lane invokes npm directly (bypassing pnpm's nodeOptions) on
    // 8 GiB ephemeral fork containers where V8's default heap is ~2 GiB, right
    // at the managed-host bundle's peak. Keep an explicit >=4096 MB cap via
    // cross-env so both CI and local invocations stay off the 2 GiB wall.
    const managedHostScript = pkg.scripts['build:managed-host'];
    expect(managedHostScript).toMatch(
      /^cross-env NODE_OPTIONS="--max-old-space-size=\d+" vite build --config vite\.lib\.config\.ts --mode managed-host$/,
    );
    const heapCap = Number(
      managedHostScript.match(/--max-old-space-size=(\d+)/)?.[1],
    );
    expect(heapCap).toBeGreaterThanOrEqual(4096);
    expect(pkg.devDependencies['cross-env']).toBeDefined();
    // `prepare` would rebuild every workspace; the three targeted steps below
    // build only the dists this entry actually resolves through.
    expect(stepNamed('Install dependencies').env.QWEN_SKIP_PREPARE).toBe('1');
  });

  it('builds every workspace dist the entry imports', () => {
    // The client imports `@qwen-code/sdk/daemon`, whose `exports` points into
    // that package's `dist/`, and the SDK in turn resolves core and acp-bridge
    // through their own `dist/`. All three are load-bearing: dropping any one
    // reds the lane on an unresolved import, so pin each rather than just the
    // last. `tsconfig.reference.json` references only ../core, so `tsc --build`
    // never produces acp-bridge — hence its own step and this fixed order.
    expect(stepNamed('Build core for the managed host entry').run).toBe(
      'corepack pnpm --filter @qwen-code/qwen-code-core build',
    );
    expect(stepNamed('Build acp-bridge for the SDK reference build').run).toBe(
      'corepack pnpm --filter @qwen-code/acp-bridge build',
    );
    expect(
      stepNamed('Build sdk-protocol for the SDK reference build').run,
    ).toBe('corepack pnpm --filter @qwen-code/sdk-protocol build');
    expect(stepNamed('Build the SDK for the managed host entry').run).toBe(
      'corepack pnpm --filter @qwen-code/sdk build',
    );
    const buildOrder = job.steps
      .map((step) => step.name)
      .filter((name) => String(name).startsWith('Build '));
    expect(buildOrder).toEqual([
      'Build core for the managed host entry',
      'Build acp-bridge for the SDK reference build',
      'Build sdk-protocol for the SDK reference build',
      'Build the SDK for the managed host entry',
      'Build the managed host entry',
    ]);
  });

  it('asserts an emitted bundle rather than trusting a green exit code', () => {
    const verify = stepNamed('Verify the host entry emitted a usable bundle');
    expect(verify.run).toContain('dist-managed-host/index.js');
    expect(verify.run).toContain('test -s');
    expect(verify.run).toContain('renderManagedAgentWebShell');
    // The CSS half must key on the injection preamble. A JSX prop name such as
    // `data-managed-empty` survives minification as an object key even when the
    // plugin's per-entry guard stops matching and no stylesheet is injected,
    // so grepping it would pass on an unstyled bundle.
    expect(verify.run).toContain('__qwenWebShellCss');
    expect(verify.run).toContain(
      'grep -qF \'data-qwen-web-shell-entry="managed-host"\'',
    );
    // The portal wrapper ships in its own chunk, and every occurrence in the
    // entry sits inside the injected stylesheet, so the check must search the
    // whole output for the quoted JSX prop a CSS scope cannot produce.
    expect(verify.run).toContain(
      `grep -rqF 'data-web-shell-portal-root":' 'packages/web-shell/dist-managed-host'`,
    );
    expect(verify.run).not.toContain("grep -q 'data-managed-empty'");
    for (const marker of [
      'DaemonSessionProvider',
      'DaemonWorkspaceProvider',
      'useDaemonWorkspace must be used within',
      'The daemon is unavailable. Automatic refresh is paused.',
      '__qwenWebShellDaemonWorkspaceProviderCopies',
      'DaemonUnavailableError',
      'web-shell:mcp-status:v1:',
      'web-shell:tasks-status:v1:',
    ]) {
      expect(verify.run).toContain(`'${marker}'`);
    }
    expect(verify.run).toContain(
      `if grep -rqF "$marker" 'packages/web-shell/dist-managed-host'; then`,
    );
    expect(verify.run).toContain(
      `echo "::error::Managed host bundle leaked daemon runtime marker: $marker"`,
    );
    expect(verify.run).toContain('exit 1');
  });

  it('keeps the output outside the directory the app build empties', () => {
    const verify = stepNamed(
      'Verify the host output stays outside the app build directory',
    );
    expect(verify.run).toContain(
      "configFile: 'vite.lib.config.ts', mode: 'managed-host'",
    );
    expect(verify.run).toContain(
      "resolve(root, build.outDir) !== resolve('dist-managed-host')",
    );
  });
});

describe('managed host stays out of the default build and the package', () => {
  it('does not charge the default build for the host bundle', () => {
    expect(pkg.scripts.build).not.toContain('managed-host');
    // `build` runs the chain through the heap-capped `build:steps` delegate,
    // which invokes scripts/build-steps.mjs; the default passes it replaces
    // must survive there.
    expect(pkg.scripts.build).toContain('npm run build:steps');
    expect(pkg.scripts['build:steps']).toBe('node scripts/build-steps.mjs');
    const buildStepsScript = readFileSync(
      path.join(repoRoot, 'packages/web-shell/scripts/build-steps.mjs'),
      'utf8',
    );
    expect(buildStepsScript).toContain("'--mode'");
    expect(buildStepsScript).toContain("'transcript'");
    expect(buildStepsScript).toContain('tsconfig.lib.json');
  });

  it('keeps the entry unpublished so the lane is its only gate', () => {
    const targets = Object.values(pkg.exports).flatMap((entry) =>
      typeof entry === 'string' ? [entry] : Object.values(entry),
    );
    expect(targets.some((target) => target.includes('managed-host'))).toBe(
      false,
    );
    expect(pkg.files).toContain('!dist/types/managed-host.d.ts');
  });
});
