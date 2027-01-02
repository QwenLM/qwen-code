/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, matchesGlob, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
  collectTestFiles,
  findPerTestTimeoutCaps,
  findSetConfigTimeoutOverrides,
  parseTestSource,
} from './vitest-timeout-guard.js';

import externalContextConfig from '../../integrations/external-context/vitest.config.js';
import externalContextMem0Config from '../../integrations/external-context-mem0/vitest.config.js';
import generatedUiConfig from '../../integrations/generated-ui/vitest.config.js';
import acpBridgeConfig from '../../packages/acp-bridge/vitest.config.js';
import acpProtocolConfig from '../../packages/acp-protocol/vitest.config.js';
import audioCaptureConfig from '../../packages/audio-capture/vitest.config.js';
import browserUseConfig from '../../packages/browser-use/vitest.config.js';
import aoneConfig from '../../packages/channels/aone/vitest.config.js';
import channelsBaseConfig from '../../packages/channels/base/vitest.config.js';
import dingtalkConfig from '../../packages/channels/dingtalk/vitest.config.js';
import dwsConfig from '../../packages/channels/dws/vitest.config.js';
import emailConfig from '../../packages/channels/email/vitest.config.js';
import feishuConfig from '../../packages/channels/feishu/vitest.config.js';
import genericWebhookConfig from '../../packages/channels/generic-webhook/vitest.config.js';
import githubConfig from '../../packages/channels/github/vitest.config.js';
import gitlabConfig from '../../packages/channels/gitlab/vitest.config.js';
import msteamsConfig from '../../packages/channels/msteams/vitest.config.js';
import qqbotConfig from '../../packages/channels/qqbot/vitest.config.js';
import telegramConfig from '../../packages/channels/telegram/vitest.config.js';
import wecomConfig from '../../packages/channels/wecom/vitest.config.js';
import weixinConfig from '../../packages/channels/weixin/vitest.config.js';
import chromeExtensionConfig from '../../packages/chrome-extension/vitest.config.js';
import cliConfig from '../../packages/cli/vitest.config.js';
import coreConfig from '../../packages/core/vitest.config.js';
import documentGenerationConfig from '../../packages/document-generation/vitest.config.js';
import networkPolicyConfig from '../../packages/network-policy/vitest.config.js';
import nodeReplConfig from '../../packages/node-repl/vitest.config.js';
import qwenConfig from '../../packages/qwen/vitest.config.js';
import sdkTypescriptConfig from '../../packages/sdk-typescript/vitest.config.js';
import serveConfig, {
  resolveServeWorkspaceAliases,
} from '../../packages/serve/vitest.config.js';
import settingsConfig from '../../packages/settings/vitest.config.js';
import vscodeCompanionConfig from '../../packages/vscode-ide-companion/vitest.config.js';
import webShellConfig from '../../packages/web-shell/vitest.config.js';
import webTemplatesConfig from '../../packages/web-templates/vitest.config.js';
import workerGatewayConfig from '../../packages/worker-gateway/vitest.config.js';
import { getTestCiWorkspacePackageJsonPaths } from '../workspaces.js';
import scriptsTestsConfig from './vitest.config.js';

// Every vitest project that `npm run test:ci` runs on the Windows/macOS
// platform lanes carries the off-Linux unhandled-error exemption: vitest's
// worker->main `onTaskUpdate` RPC has a fixed 60s budget, and under runner
// resource pressure a stall longer than that exits an all-green run red
// (the nightly failure class behind #10438 and its predecessors). This
// witness pins the flag in every guarded config so removing it from any
// one of them fails the scripts suite on every platform.
type ExemptionConfig = {
  root?: string;
  test?: {
    dangerouslyIgnoreUnhandledErrors?: boolean;
    outputFile?: { junit?: string };
    reporters?: (string | [string, unknown])[];
    testTimeout?: number;
    hookTimeout?: number;
    pool?: 'threads' | 'forks' | 'vmThreads';
    poolOptions?: { threads?: { maxThreads?: number } };
  };
};

/**
 * Workspace directories declared by `pnpm-workspace.yaml` and `package.json`,
 * expanded through their single `*` segment and minus the `!` exclusions. The
 * two files are kept in lockstep by the repo, so a mismatch is a config bug
 * and the union below is the workspace set a report can appear in.
 */
function declaredWorkspaceDirs(repoRoot: string): string[] {
  const pnpm = parse(
    readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  ) as { packages?: string[] };
  const pkg = JSON.parse(
    readFileSync(join(repoRoot, 'package.json'), 'utf8'),
  ) as { workspaces?: string[] };
  const patterns = new Set([
    ...(pnpm.packages ?? []),
    ...(pkg.workspaces ?? []),
  ]);
  const dirs = new Set<string>();
  const excluded = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      excluded.add(pattern.slice(1).replace(/\/$/, ''));
      continue;
    }
    if (!pattern.includes('*')) {
      dirs.add(pattern.replace(/\/$/, ''));
      continue;
    }
    const [head, tail] = pattern.split('*');
    const base = head.replace(/\/$/, '');
    for (const entry of readdirSync(join(repoRoot, base), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      dirs.add(`${base}/${entry.name}${tail}`.replace(/\/$/, ''));
    }
  }
  return [...dirs].filter((dir) => !excluded.has(dir)).sort();
}

const configs: Record<string, ExemptionConfig> = {
  'integrations/external-context': externalContextConfig,
  'integrations/external-context-mem0': externalContextMem0Config,
  'integrations/generated-ui': generatedUiConfig,
  'packages/acp-bridge': acpBridgeConfig,
  'packages/acp-protocol': acpProtocolConfig,
  'packages/audio-capture': audioCaptureConfig,
  'packages/browser-use': browserUseConfig,
  'packages/channels/aone': aoneConfig,
  'packages/channels/base': channelsBaseConfig,
  'packages/channels/dingtalk': dingtalkConfig,
  'packages/channels/dws': dwsConfig,
  'packages/channels/email': emailConfig,
  'packages/channels/feishu': feishuConfig,
  'packages/channels/generic-webhook': genericWebhookConfig,
  'packages/channels/github': githubConfig,
  'packages/channels/gitlab': gitlabConfig,
  'packages/channels/msteams': msteamsConfig,
  'packages/channels/qqbot': qqbotConfig,
  'packages/channels/telegram': telegramConfig,
  'packages/channels/wecom': wecomConfig,
  'packages/channels/weixin': weixinConfig,
  'packages/chrome-extension': chromeExtensionConfig,
  'packages/cli': cliConfig,
  'packages/core': coreConfig,
  'packages/document-generation': documentGenerationConfig,
  'packages/network-policy': networkPolicyConfig,
  'packages/node-repl': nodeReplConfig,
  'packages/qwen': qwenConfig,
  'packages/sdk-typescript': sdkTypescriptConfig,
  'packages/serve': serveConfig,
  'packages/settings': settingsConfig,
  'packages/vscode-ide-companion': vscodeCompanionConfig,
  'packages/web-shell': webShellConfig,
  'packages/web-templates': webTemplatesConfig,
  'packages/worker-gateway': workerGatewayConfig,
  'scripts/tests': scriptsTestsConfig,
};

describe('unhandled-error exemption on the platform lanes', () => {
  for (const [name, config] of Object.entries(configs)) {
    it(`keeps unhandled errors fatal only on Linux in ${name}`, () => {
      // toBe, not toBeFalsy: a deleted flag is `undefined` and must fail
      // this pin on every platform, including Linux where the value is false.
      expect(config.test?.dangerouslyIgnoreUnhandledErrors).toBe(
        process.platform !== 'linux',
      );
    });
  }
});

// The unit-test job's report steps collect every lane workspace's `junit.xml`
// (ci.yml) relative to the repo root, and `if-no-files-found: ignore` turns a
// wrong path into a silent no-op: the suite still runs, the artifact is just
// empty. Pin each reporter's output to the package root so a relocated output
// fails here, not silently in CI, and pin that every lane workspace reports at
// all: a suite without a junit reporter stays invisible to the badge however
// red it runs (on run 42994647525 the badge counted only the three workspaces
// that reported).
describe('JUnit report upload paths', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const junitConfigs = Object.entries(configs).filter(
    ([, config]) => config.test?.outputFile?.junit,
  );

  it.each(junitConfigs)(
    '%s writes its report at the package root',
    (name, config) => {
      expect(
        resolve(
          repoRoot,
          name,
          config.root ?? '.',
          config.test!.outputFile!.junit!,
        ),
      ).toBe(resolve(repoRoot, name, 'junit.xml'));
    },
  );

  it('every lane workspace beside scripts/tests emits a badge-visible report', async () => {
    // configModules is cross-checked below to cover every test:ci workspace,
    // so a new lane workspace cannot join without a report. scripts/tests is
    // the documented exception: its report would land outside both globs,
    // and extending the badge to the scripts suite is a separate decision.
    for (const [name, load] of Object.entries(configModules)) {
      if (name === 'scripts/tests') continue;
      const config = (await load()).default;
      const test = config.test ?? {};
      expect(name).toMatch(/^(packages|integrations)\//);
      const junit = test.outputFile?.junit;
      expect(junit, `${name} emits no JUnit report`).toBeTruthy();
      expect(
        resolve(repoRoot, name, config.root ?? '.', junit!),
        `${name} writes its report outside its own root`,
      ).toBe(resolve(repoRoot, name, 'junit.xml'));
      const reporters = test.reporters ?? ['default'];
      expect(
        reporters.some(
          (reporter) =>
            (Array.isArray(reporter) ? reporter[0] : reporter) === 'junit',
        ),
        `${name} does not enable the junit reporter`,
      ).toBe(true);
    }
  });

  it('matches every lane report with a positive glob at a bounded depth', () => {
    // The publisher (dorny/test-reporter) splits `path` on commas and globs
    // each segment on its own (`src/main.ts` -> `local-file-provider.ts`) with
    // `followSymbolicLinks` on by default. Two consequences, both blockers:
    // a `!` segment has no positive set to subtract from and matches nothing,
    // and `**` walks through pnpm's workspace link copies, counting one
    // report once per dependent. So the publisher lists each workspace depth
    // explicitly, and the coupling is pinned here in both directions.
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
    const ci = parse(
      readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'),
    ) as {
      jobs: Record<
        string,
        { steps: { name?: string; with?: { path?: string } }[] }
      >;
    };
    const publisher = ci.jobs['test']?.steps.find(
      (step) => step.name === 'Publish Test Report (for non-forks)',
    );
    const segments = String(publisher?.with?.path).split(',');
    expect(
      segments.filter((segment) => segment.startsWith('!')),
      'a negation segment matches nothing in this action',
    ).toEqual([]);
    expect(
      segments.filter((segment) => segment.includes('**')),
      'a `**` segment follows pnpm link copies',
    ).toEqual([]);

    // Expected reports come from the workspace declarations, not from the
    // pattern list: a workspace added at any depth joins this set and turns
    // the coverage assertion below red until the publisher learns its depth.
    const laneWorkspaces = Object.keys(configModules).filter(
      (name) => name !== 'scripts/tests',
    );
    // packages/harness/* rename test:ci to test:harness:ci, so the lane never
    // runs them and they write no report for the publisher to reach.
    const declared = declaredWorkspaceDirs(repoRoot).filter(
      (dir) => !dir.startsWith('packages/harness/'),
    );
    expect(
      laneWorkspaces.filter((name) => !declared.includes(name)),
      'lane workspace missing from pnpm-workspace.yaml/package.json',
    ).toEqual([]);
    const laneReports = laneWorkspaces.map((name) => `${name}/junit.xml`);
    const declaredReports = declared.map((dir) => `${dir}/junit.xml`);
    // The badge and raw XML upload share these patterns. Keep every
    // declared workspace in reach even before it enables test:ci.
    expect(
      declaredReports.filter(
        (path) => !segments.some((segment) => matchesGlob(path, segment)),
      ),
      'workspace report no publisher glob reaches',
    ).toEqual([]);
    expect(laneReports.length, 'lane workspace list is empty').toBeGreaterThan(
      0,
    );

    // The other direction: every segment must reach at least one lane report,
    // and none may reach a pnpm link copy (`packages/**` used to return 7
    // matches for 4 reports on exactly this shape).
    for (const segment of segments) {
      expect(
        declaredReports.some((path) => matchesGlob(path, segment)),
        `${segment} matches no workspace report`,
      ).toBe(true);
      expect(
        matchesGlob(
          'packages/cli/node_modules/@qwen-code/core/junit.xml',
          segment,
        ),
        `${segment} reaches a pnpm link copy`,
      ).toBe(false);
    }
  });
});

// Every workspace that `npm run test:ci --workspaces` runs lands on the same
// shared ECS pool, where the identical suite takes ~5x longer depending only on
// which host it draws (#10490). Five configs were given a raised ceiling there
// one at a time; the other fifteen were still on vitest's 5s default, so a
// contended host — not a defect — was enough to fail them. Three tests had
// already been hand-patched past 5s individually (auto-recall 12s,
// provider-extension-local 20s/30s, ChannelBase 8s). Those patches stay: a
// per-test timeout outranks the config-level field and stays load-bearing off
// the pool, where the ternary deliberately yields `undefined` (vitest's 5s
// default), so this pin guards the config-level ceiling only. It sweeps the
// whole map so a new workspace cannot quietly join the lane on the 5s default.
const configModules: Record<
  string,
  () => Promise<{ default: ExemptionConfig }>
> = {
  'integrations/external-context': () =>
    import('../../integrations/external-context/vitest.config.js'),
  'integrations/external-context-mem0': () =>
    import('../../integrations/external-context-mem0/vitest.config.js'),
  'integrations/test-failure-explorer': () =>
    import('../../integrations/test-failure-explorer/vitest.config.js'),
  'integrations/generated-ui': () =>
    import('../../integrations/generated-ui/vitest.config.js'),
  'packages/acp-bridge': () =>
    import('../../packages/acp-bridge/vitest.config.js'),
  'packages/acp-protocol': () =>
    import('../../packages/acp-protocol/vitest.config.js'),
  'packages/audio-capture': () =>
    import('../../packages/audio-capture/vitest.config.js'),
  'packages/browser-use': () =>
    import('../../packages/browser-use/vitest.config.js'),
  'packages/channels/aone': () =>
    import('../../packages/channels/aone/vitest.config.js'),
  'packages/channels/base': () =>
    import('../../packages/channels/base/vitest.config.js'),
  'packages/channels/dingtalk': () =>
    import('../../packages/channels/dingtalk/vitest.config.js'),
  'packages/channels/dws': () =>
    import('../../packages/channels/dws/vitest.config.js'),
  'packages/channels/email': () =>
    import('../../packages/channels/email/vitest.config.js'),
  'packages/channels/feishu': () =>
    import('../../packages/channels/feishu/vitest.config.js'),
  'packages/channels/generic-webhook': () =>
    import('../../packages/channels/generic-webhook/vitest.config.js'),
  'packages/channels/github': () =>
    import('../../packages/channels/github/vitest.config.js'),
  'packages/channels/gitlab': () =>
    import('../../packages/channels/gitlab/vitest.config.js'),
  'packages/channels/msteams': () =>
    import('../../packages/channels/msteams/vitest.config.js'),
  'packages/channels/qqbot': () =>
    import('../../packages/channels/qqbot/vitest.config.js'),
  'packages/channels/telegram': () =>
    import('../../packages/channels/telegram/vitest.config.js'),
  'packages/channels/wecom': () =>
    import('../../packages/channels/wecom/vitest.config.js'),
  'packages/channels/weixin': () =>
    import('../../packages/channels/weixin/vitest.config.js'),
  'packages/chrome-extension': () =>
    import('../../packages/chrome-extension/vitest.config.js'),
  'packages/cli': () => import('../../packages/cli/vitest.config.js'),
  'packages/core': () => import('../../packages/core/vitest.config.js'),
  'packages/document-generation': () =>
    import('../../packages/document-generation/vitest.config.js'),
  'packages/network-policy': () =>
    import('../../packages/network-policy/vitest.config.js'),
  'packages/node-repl': () =>
    import('../../packages/node-repl/vitest.config.js'),
  'packages/qwen': () => import('../../packages/qwen/vitest.config.js'),
  // qwen-live's ceiling is unconditional (its config carries a flat 60s), so
  // it passes the on-pool floor from any runner name and stays out of the
  // off-pool sample below.
  'packages/qwen-live': () =>
    import('../../packages/qwen-live/vitest.config.js'),
  'packages/sdk-typescript': () =>
    import('../../packages/sdk-typescript/vitest.config.js'),
  'packages/serve': () => import('../../packages/serve/vitest.config.js'),
  'packages/settings': () => import('../../packages/settings/vitest.config.js'),
  'packages/vscode-ide-companion': () =>
    import('../../packages/vscode-ide-companion/vitest.config.js'),
  'packages/web-shell': () =>
    import('../../packages/web-shell/vitest.config.js'),
  'packages/web-templates': () =>
    import('../../packages/web-templates/vitest.config.js'),
  'packages/worker-gateway': () =>
    import('../../packages/worker-gateway/vitest.config.js'),
  'scripts/tests': () => import('./vitest.config.js'),
};

describe('shared-pool test timeout', () => {
  // 60s is the ceiling the five already-raised configs settled on. Assert a
  // floor rather than equality so the configs that legitimately sit higher
  // (scripts/tests at 90s, sdk-typescript at E2E_TIMEOUT_MINUTES x 60s) pass
  // without pinning their own numbers here.
  const POOL_FLOOR_MS = 60_000;
  // Names that share only the documented `ecs-qwen-` prefix: a gate narrowed
  // past `ecs-qwen-` (e.g. to a Linux-only prefix or the first stub itself)
  // fails here. Real pool runners include Linux (`ecs-qwen-runner-64c-23`) and
  // Windows (`ecs-qwen-runner-win-hk-6`, labeled `ecs-win`), both of which
  // intentionally inherit the shared-ECS ceilings.
  const POOL_RUNNER_NAMES = [
    'ecs-qwen-parity',
    'ecs-qwen-hk1-01',
    'ecs-qwen-runner-win-hk-6',
  ] as const;

  for (const [name, load] of Object.entries(configModules)) {
    it(`raises the ceiling on the shared pool in ${name}`, async () => {
      for (const runnerName of POOL_RUNNER_NAMES) {
        // The configs read RUNNER_NAME at import time and the static imports
        // at the top of this file already resolved the off-pool branch, so
        // stub first and re-import. scripts/tests and sdk-typescript derive
        // their ceiling from ambient env knobs rather than a literal, so pin
        // those too — the test must read the configs' logic, not whatever
        // the surrounding environment happens to carry. `?? 90_000` makes
        // '' read as 0, so stub a real number at the documented default.
        vi.stubEnv('RUNNER_NAME', runnerName);
        vi.stubEnv('QWEN_SCRIPTS_TEST_TIMEOUT_MS', '90000');
        vi.stubEnv('E2E_TIMEOUT_MINUTES', '3');
        vi.resetModules();
        try {
          const mod = await load();
          expect(
            mod.default.test?.testTimeout,
            `${name} (${runnerName})`,
          ).toBeGreaterThanOrEqual(POOL_FLOOR_MS);
        } finally {
          vi.unstubAllEnvs();
        }
      }
    });
  }

  // The gated ternaries: off the pool these must fall back to vitest's own
  // default, so a hang on a developer machine still fails in 5s. One list,
  // iterated by both off-pool arms below — a newly gated workspace gets
  // registered in two places (the map and here), not three.
  const OFF_POOL_DEFAULT = [
    'integrations/external-context',
    'integrations/external-context-mem0',
    'integrations/test-failure-explorer',
    'integrations/generated-ui',
    'packages/acp-bridge',
    'packages/acp-protocol',
    'packages/audio-capture',
    'packages/browser-use',
    'packages/channels/aone',
    'packages/channels/base',
    'packages/channels/dingtalk',
    'packages/channels/dws',
    'packages/channels/email',
    'packages/channels/feishu',
    'packages/channels/generic-webhook',
    'packages/network-policy',
    'packages/channels/github',
    'packages/channels/gitlab',
    'packages/channels/msteams',
    'packages/channels/qqbot',
    'packages/channels/telegram',
    'packages/channels/wecom',
    'packages/channels/weixin',
    'packages/chrome-extension',
    'packages/document-generation',
    'packages/qwen',
    'packages/settings',
    'packages/web-shell',
    'packages/web-templates',
    'packages/worker-gateway',
  ] as const;

  // cli and core gate the same way but pin 15s off the pool instead of the
  // default. Naming the value is what stops either ternary being flattened to
  // the pool number: the floor above passes on 60_000, so without this a real
  // hang off CI would surface at 60s instead of 15s and nothing would go red.
  // vscode-ide-companion pins the same 15s and is already asserted in both
  // branches by `bundle-guard timeout ceiling` below.
  const OFF_POOL_PINNED: Readonly<Record<string, number>> = {
    'packages/cli': 15_000,
    'packages/core': 15_000,
    'packages/serve': 15_000,
  };

  async function expectOffPoolCeilings() {
    for (const name of OFF_POOL_DEFAULT) {
      const mod = await configModules[name]!();
      expect(mod.default.test?.testTimeout, name).toBeUndefined();
    }
    for (const [name, ms] of Object.entries(OFF_POOL_PINNED)) {
      const mod = await configModules[name]!();
      expect(mod.default.test?.testTimeout, name).toBe(ms);
    }
  }

  it('leaves the off-pool default alone', async () => {
    // The point of the ternary is that only the pool lane moves. Off it these
    // configs must stay on vitest's own default, so a hang on a developer
    // machine still fails in 5s rather than 60s. Sample every gated ternary:
    // a flat `testTimeout: 60_000` in any of them must fail here. The rest of
    // the map stays out on purpose: cli/core pin a lower off-pool value and
    // `expectOffPoolCeilings` asserts it, node-repl/sdk-typescript/scripts/tests
    // carry flat ceilings, and qwen-live's ceiling is unconditional.
    vi.stubEnv('RUNNER_NAME', 'ubuntu-latest-runner');
    // cli also keys its ceiling on RUNNER_OS === 'macOS'; drop the ambient
    // value so this arm reads the off-macOS figure even on a macOS runner.
    vi.stubEnv('RUNNER_OS', undefined);
    vi.resetModules();
    try {
      await expectOffPoolCeilings();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves the default alone when RUNNER_NAME is unset', async () => {
    // Developer machines run with RUNNER_NAME unset, and no CI lane produces
    // that state naturally (GitHub Actions sets it; lanes like
    // qwen-autofix.yml pass `${{ runner.name }}` explicitly), so this arm
    // creates it. In vitest 3.2.7 stubbing `undefined` deletes the variable
    // even when the ambient environment sets it, and unstubAllEnvs below
    // restores the ambient value. A ternary refactored to treat a missing
    // variable as pool (`?? true`, or `=== undefined || startsWith(...)`)
    // passes the on-pool floor and the foreign-string off-pool sample above;
    // it must fail here, on the state the configs actually see off CI.
    vi.stubEnv('RUNNER_NAME', undefined);
    vi.stubEnv('RUNNER_OS', undefined);
    vi.resetModules();
    try {
      await expectOffPoolCeilings();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['cli', ['macOS']],
    ['serve', ['macOS', 'Windows']],
  ])(
    'keys the %s hook and test ceilings on the %s runners, not the host platform',
    async (workspace, raised) => {
      // These give the contended nightly hosts the pool's hook AND test
      // ceilings (the test ceiling moved here from a runtime vi.setConfig so it
      // cannot outrank the autofix gate's --testTimeout; R4-1). Sample the
      // runner signal against the host platform in both directions so this
      // reads the config's logic on any host: dropping, inverting or flattening
      // either arm fails here, and so does keying it on process.platform, which
      // cannot tell a 3-core nightly runner from an idle laptop. The ECS arm
      // stays pinned by `autofix gate load clamps`.
      const originalPlatform = process.platform;
      const setPlatform = (platform: NodeJS.Platform) =>
        Object.defineProperty(process, 'platform', {
          configurable: true,
          enumerable: true,
          value: platform,
        });
      vi.stubEnv('RUNNER_NAME', undefined);
      try {
        for (const [runnerOs, platform] of [
          ['macOS', 'linux'],
          ['Windows', 'linux'],
          ['Linux', 'darwin'],
          [undefined, 'darwin'],
          [undefined, 'win32'],
        ] as const) {
          vi.stubEnv('RUNNER_OS', runnerOs);
          setPlatform(platform);
          vi.resetModules();
          const config = await configModules[`packages/${workspace}`]!();
          const label = `RUNNER_OS=${runnerOs} platform=${platform}`;
          const slow = raised.includes(runnerOs ?? '');
          expect(config.default.test?.hookTimeout, label).toBe(
            slow ? 60_000 : undefined,
          );
          expect(config.default.test?.testTimeout, label).toBe(
            slow ? 60_000 : 15_000,
          );
        }
      } finally {
        setPlatform(originalPlatform);
        vi.unstubAllEnvs();
      }
    },
  );

  it('registers every guarded config in exactly one off-pool arm', () => {
    // OFF_POOL_DEFAULT and OFF_POOL_PINNED are hand-maintained: dropping a
    // name from either removes its off-pool assertion and nothing else goes
    // red — a ternary flattened to `testTimeout: 60_000` still passes the
    // on-pool floor above. Pin the partition instead: every configModules
    // entry must sit in exactly one arm and every arm entry must exist in
    // the map, so a dropped or double-registered name fails here first.
    const FLAT_CEILING_CONFIGS = [
      // No gated ternary, hence no off-pool branch to sample: node-repl,
      // sdk-typescript and scripts/tests carry flat literals, qwen-live's
      // ceiling is unconditional.
      'packages/node-repl',
      'packages/qwen-live',
      'packages/sdk-typescript',
      'scripts/tests',
    ];
    // Pins 15s off the pool and is asserted in both branches by
    // `bundle-guard timeout ceiling` below.
    const ASSERTED_ELSEWHERE = ['packages/vscode-ide-companion'];
    const arms = [
      ...OFF_POOL_DEFAULT,
      ...Object.keys(OFF_POOL_PINNED),
      ...FLAT_CEILING_CONFIGS,
      ...ASSERTED_ELSEWHERE,
    ];
    expect(new Set(arms).size, 'one off-pool arm per workspace').toBe(
      arms.length,
    );
    expect(
      [...arms].sort(),
      'every configModules entry in exactly one off-pool arm',
    ).toEqual(Object.keys(configModules).sort());
  });

  it('covers every workspace that runs on the shared pool', () => {
    // configModules is hand-maintained, while `npm run test:ci --workspaces`
    // runs whatever the root glob resolves. Without this cross-check a
    // follow-up adding a workspace with a test:ci script and a bare vitest
    // config joins the pool lane on vitest's 5s default — the #10490 flake
    // class this pin exists to kill — with every test above still green.
    // One-directional on purpose: the root glob carries negations,
    // packages/channels/plugin-example is a workspace without test:ci, and
    // scripts/tests is in the map without being a workspace. The selection
    // itself lives in scripts/workspaces.js so it cannot drift from the
    // release-workflow pins that gate on the same set.
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
    const missing = getTestCiWorkspacePackageJsonPaths(repoRoot)
      .map((packageJsonPath) =>
        packageJsonPath.slice(0, -'/package.json'.length),
      )
      .filter((name) => !(name in configModules));
    expect(
      missing,
      'runs test:ci but has no entry in configModules above',
    ).toEqual([]);
  });
});

describe('autofix gate load clamps', () => {
  // The gate launches vitest through an `env -i` allowlist that drops
  // RUNNER_NAME, so these configs' ECS branches deactivate in there and the
  // gate passes the same numbers on the command line instead — where they
  // outrank the config. That makes the shell array the effective ceiling
  // for every gate round, so it has to track the configs: raising an ECS
  // ceiling here to shelter a heavier test would otherwise leave the gate
  // enforcing the old one and rejecting a fix that is green in normal CI.
  it('carries the same values as the ECS branch of the configs they stand in for', async () => {
    vi.stubEnv('RUNNER_NAME', 'ecs-qwen-parity');
    vi.resetModules();
    // Re-imported under the stub: the configs read the env at import time,
    // and the static imports above already resolved the non-ECS branch.
    const [core, cli, acpBridge, webShell] = await Promise.all([
      import('../../packages/core/vitest.config.js'),
      import('../../packages/cli/vitest.config.js'),
      import('../../packages/acp-bridge/vitest.config.js'),
      import('../../packages/web-shell/vitest.config.js'),
    ]);
    vi.unstubAllEnvs();

    const script = readFileSync(
      fileURLToPath(
        new URL(
          '../../.github/scripts/run-autofix-review-verification.sh',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    const body = script.match(/^VITEST_LOAD_CLAMPS=\(\n([\s\S]*?)\n\)$/m)?.[1];
    expect(
      body,
      'VITEST_LOAD_CLAMPS not found in the gate script',
    ).toBeTruthy();
    const clamps = Object.fromEntries(
      body!
        .split('\n')
        .map((line) => line.trim().replace(/^--/, ''))
        .filter(Boolean)
        .map((flag) => flag.split('=') as [string, string]),
    );

    // 60_000 / 60_000 / '25%' on the ECS branch of core and cli;
    // acp-bridge and web-shell set the two timeouts but define no maxWorkers.
    for (const config of [
      core.default,
      cli.default,
      acpBridge.default,
      webShell.default,
    ]) {
      expect(String(config.test?.testTimeout)).toBe(clamps['testTimeout']);
      expect(String(config.test?.hookTimeout)).toBe(clamps['hookTimeout']);
    }
    for (const config of [core.default, cli.default]) {
      expect(config.test?.maxWorkers).toBe(clamps['maxWorkers']);
    }
    // Nothing in the gate or its report path consumes coverage, and
    // collecting it was the bulk of the 60-minute overruns.
    expect(clamps['coverage.enabled']).toBe('false');
  });

  it('pins the numeric thread cap that shields vitest-1.x legs from --maxWorkers', () => {
    // The clamps pass --maxWorkers=25% to every vitest the gate launches.
    // vitest 1.x coerces that value with Number('25%') -> NaN, and its
    // tinypool then builds new Array(NaN): RangeError, zero tests
    // collected, exit 1. The pool builder reads a numeric
    // poolOptions.threads.maxThreads before ctx.config.maxWorkers, so
    // that cap is the shield keeping a 1.x workspace's legs alive under
    // the clamps — pin it here so removing it fails the suite instead of
    // crashing every gate leg for the workspace.
    type ImporterDeps = Record<string, { version?: string }> | undefined;
    const lock = parse(
      readFileSync(
        fileURLToPath(new URL('../../pnpm-lock.yaml', import.meta.url)),
        'utf8',
      ),
    ) as {
      importers: Record<
        string,
        { dependencies?: ImporterDeps; devDependencies?: ImporterDeps }
      >;
    };
    // Each importer records the vitest it resolves (with a peer suffix
    // after the version), so a workspace pinning 1.x shows up directly.
    const vitestVersion = (importer: string) =>
      lock.importers[importer]?.devDependencies?.['vitest']?.version ??
      lock.importers[importer]?.dependencies?.['vitest']?.version ??
      '';
    // The shield only matters beside a 2.x+ root; if the root itself were
    // 1.x the premise of this test would be gone, so pin it.
    expect(Number(vitestVersion('.').split('.')[0])).toBeGreaterThanOrEqual(2);
    const legacyWorkspaces = Object.keys(lock.importers).filter(
      (path) =>
        (path.startsWith('packages/') || path.startsWith('integrations/')) &&
        vitestVersion(path) !== '' &&
        Number(vitestVersion(path).split('.')[0]) < 2,
    );
    for (const workspace of legacyWorkspaces) {
      if (!(workspace in configs)) {
        throw new Error(
          `${workspace} pins vitest 1.x; add its config to the registry above so the shield is pinned`,
        );
      }
      const config = configs[workspace];
      // forks reads poolOptions.forks, which these configs do not set —
      // only the threads pool carries the shield.
      expect(config.test?.pool ?? 'threads', workspace).toBe('threads');
      expect(
        typeof config.test?.poolOptions?.threads?.maxThreads,
        workspace,
      ).toBe('number');
    }
  });
});

describe('bundle-guard timeout ceiling', () => {
  it('keeps the bundle-guard timeout ceiling and worker cap in packages/vscode-ide-companion', async () => {
    // The config reads RUNNER_NAME at import time, so re-import it under
    // each stub to pin both branches, not only the ambient one; the unset
    // arm also catches a ternary that treats a missing variable as pool.
    // maxWorkers is the default for runs carrying no VITEST_MAX_THREADS —
    // CI lanes export it and vitest resolves it before config.maxWorkers —
    // and must stay undefined off the pool so a flat '25%' cannot cap
    // developer machines.
    for (const [runnerName, expectedTimeout, expectedWorkers] of [
      ['ecs-qwen-parity', 60_000, '25%'],
      ['ubuntu-latest-runner', 15_000, undefined],
      [undefined, 15_000, undefined],
    ] as const) {
      vi.stubEnv('RUNNER_NAME', runnerName);
      vi.resetModules();
      const mod = await import(
        '../../packages/vscode-ide-companion/vitest.config.js'
      );
      expect(mod.default.test?.testTimeout, `RUNNER_NAME=${runnerName}`).toBe(
        expectedTimeout,
      );
      expect(mod.default.test?.maxWorkers, `RUNNER_NAME=${runnerName}`).toBe(
        expectedWorkers,
      );
      vi.unstubAllEnvs();
    }
  });
});

describe('scripts suite timeout', () => {
  it('gives the scripts suite room for a contended host, and a knob', async () => {
    // 30s was the quiet-host figure. Release run 33725742855 lost its Quality
    // Checks (Scripts) job to two files at once — qwen-autofix-workflow, whose
    // heaviest case measures ~14s idle, and acp-serve-boundary-guard — neither
    // slow, both past 30s under contention. A per-file `vi.setConfig` cannot
    // fix it: these cases register their timeout at collection.
    // The `''` arm is the one that matters and the one this pin used to
    // discard: it stubbed the empty string and then immediately called
    // `vi.unstubAllEnvs()`, so the assertion that followed measured the unset
    // path twice and never saw an empty value at all. `''` is not a hypothetical
    // spelling — `${{ cond && 'x' || '' }}` renders exactly that whenever the
    // condition is false, so a workflow wiring this knob that way would ship 0
    // here, and vitest reads 0 as no timeout at all.
    for (const [stub, expected] of [
      [undefined, 90_000],
      ['', 90_000],
      ['abc', 90_000],
      ['0', 90_000],
      ['5000', 5_000],
    ] as const) {
      vi.stubEnv('QWEN_SCRIPTS_TEST_TIMEOUT_MS', stub);
      vi.resetModules();
      const mod = await import('./vitest.config.js');
      expect(
        mod.default.test?.testTimeout,
        `stub=${stub === undefined ? '<unset>' : JSON.stringify(stub)}`,
      ).toBe(expected);
      vi.unstubAllEnvs();
    }
  });

  it('keeps the floor the config sets unlowered by any file in the suite', () => {
    // Release run 33957952281 lost Quality Checks (Scripts) to two files that
    // still carried quiet-host figures of their own: install-script.test.js
    // capped itself at 30s with vi.setConfig, so a packaging case that costs
    // 3s idle timed out at exactly 30000ms, and qwen-autofix-workflow.test.js
    // bounded a subprocess at 30s, where the kill truncated the stub's
    // recording and the timeout surfaced as a content mismatch. The config
    // above owns testTimeout; a per-file override of it can only lower it.
    const tests = fileURLToPath(new URL('.', import.meta.url));
    for (const filePath of collectTestFiles(tests)) {
      const sf = parseTestSource(readFileSync(filePath, 'utf8'), filePath);
      expect(
        findSetConfigTimeoutOverrides(sf, filePath),
        `${filePath} overrides the suite testTimeout via setConfig`,
      ).toEqual([]);
      expect(
        findPerTestTimeoutCaps(sf, 90_000, filePath),
        `${filePath} clamps a test below the 90s suite testTimeout`,
      ).toEqual([]);
    }
    expect(
      readFileSync(join(tests, 'qwen-autofix-fixtures.js'), 'utf8'),
      'the deferred-findings harness bounds its subprocess with its own figure',
    ).toContain('QWEN_SCRIPTS_TEST_TIMEOUT_MS');
  });
});

describe('autofix-gate per-file ceiling floor', () => {
  // The autofix verification gate launches every changed workspace with
  // --testTimeout=60000 through an env -i allowlist that drops RUNNER_NAME,
  // so a runtime vi.setConfig keyed on the slow-host helper resolves to its
  // fast arm and OUTRANKS the flag — the suite then gets 15s inside the gate
  // instead of the 60s it provisions (R4-1). The suites this PR tunes must
  // therefore own no runtime testTimeout: the config layer holds the ceiling
  // (cli keys it on the macOS runner) and the describe ceilings leave their
  // fast arm undefined so it inherits whatever the lane grants. Scoped to
  // these files on purpose — the other runtime-setConfig suites are the
  // gate's documented residual, closed in a separate slice.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const guarded = [
    'packages/cli/src/ui/auth/SubscriptionDialog.test.tsx',
    'packages/serve/src/server/session-pr-refresh.test.ts',
    'packages/serve/src/managed-runtime-terminal.test.ts',
    'packages/core/src/hooks/file-changed-watcher.test.ts',
  ];
  it('keeps the tuned suites from overriding the granted testTimeout', () => {
    for (const file of guarded) {
      const src = readFileSync(join(root, file), 'utf8');
      expect(
        findSetConfigTimeoutOverrides(src, file),
        `${file} overrides the testTimeout the lane grants`,
      ).toEqual([]);
      // A describe-level `{ timeout }` outranks --testTimeout exactly like a
      // runtime setConfig (vitest resolves options.timeout ?? config.testTimeout),
      // so the floor must cover that spelling too (R5-1). Check every ceiling
      // constant's FAST arm — the one in force inside the gate, where env -i
      // drops RUNNER_NAME/RUNNER_OS and the worker clamp keeps loadavg under
      // the slow-host threshold: it must inherit (undefined) or equal the
      // 60000 the gate grants. Below it the suite is cut before the gate's own
      // budget (R4-1); above it the file outranks the grant and a hang runs to
      // the file's figure instead of the lane's (R10-1).
      const ceilings = [
        ...src.matchAll(/const\s+(\w*CEILING\w*)\s*=\s*([^;]+);/g),
      ];
      // Without this the entry is decorative: a file that renames its ceiling
      // constant matches nothing, and the loop below asserts nothing at all.
      expect(
        ceilings.length,
        `${file} declares no *CEILING* constant for this guard to read`,
      ).toBeGreaterThan(0);
      for (const [, name, expr] of ceilings) {
        let fast = expr.trim();
        const q = fast.indexOf('?');
        if (q >= 0) fast = fast.slice(fast.indexOf(':', q) + 1).trim();
        if (fast === 'undefined') continue;
        const n = Number(fast.replace(/_/g, ''));
        expect(
          Number.isFinite(n),
          `${file}: ${name} fast arm "${fast}" is not a plain literal`,
        ).toBe(true);
        expect(
          n,
          `${file}: ${name} fast arm ${n} must equal the gate's 60000 grant, or inherit it (undefined)`,
        ).toBe(60_000);
      }
    }
  });
});

describe('serve built-workspace alias fast path', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const findAlias = (
    aliases: ReturnType<typeof resolveServeWorkspaceAliases>,
    specifier: string,
  ): string | undefined => {
    for (const entry of aliases) {
      if (typeof entry.find === 'string') {
        if (entry.find === specifier) return entry.replacement;
      } else if (entry.find.test(specifier)) {
        // Regex entries concatenate `${ROOT}/$1`, which mixes `\` and `/` on
        // win32 while every expectation below is a resolve() value.
        return normalize(specifier.replace(entry.find, entry.replacement));
      }
    }
    return undefined;
  };

  it('defaults to source aliases even when CI=true without QWEN_CI_USE_BUILT_CORE=1', () => {
    const aliases = resolveServeWorkspaceAliases({
      env: { CI: 'true' },
      existsSync: () => true,
    });
    expect(findAlias(aliases, '@qwen-code/qwen-code-core')).toBe(
      resolve(repoRoot, 'packages/core/index.ts'),
    );
    expect(findAlias(aliases, '@qwen-code/qwen-code-core/omni')).toBe(
      resolve(repoRoot, 'packages/core/src/omni/index.ts'),
    );
    expect(findAlias(aliases, '@qwen-code/qwen-code-core/storage')).toBe(
      resolve(repoRoot, 'packages/core/src/config/storage.ts'),
    );
    expect(findAlias(aliases, '@qwen-code/acp-bridge/spawnChannel')).toBe(
      resolve(repoRoot, 'packages/acp-bridge/src/channel/spawnChannel.ts'),
    );
    expect(findAlias(aliases, '@qwen-code/settings/config/settings.js')).toBe(
      resolve(repoRoot, 'packages/settings/src/config/settings.js'),
    );
  });

  it('resolves built dist JS targets when QWEN_CI_USE_BUILT_CORE=1 and dist exists', () => {
    const aliases = resolveServeWorkspaceAliases({
      env: { QWEN_CI_USE_BUILT_CORE: '1' },
      existsSync: () => true,
    });
    const corePkg = JSON.parse(
      readFileSync(join(repoRoot, 'packages/core/package.json'), 'utf8'),
    ) as { exports: Record<string, string | { import?: string }> };

    expect(findAlias(aliases, '@qwen-code/qwen-code-core')).toBe(
      resolve(repoRoot, 'packages/core/dist/index.js'),
    );
    for (const [subpath, entry] of Object.entries(corePkg.exports)) {
      if (
        subpath === '.' ||
        subpath === './package.json' ||
        subpath === './board' ||
        subpath.includes('*')
      )
        continue;
      const target = typeof entry === 'string' ? entry : entry.import;
      if (!target) continue;
      const specifier = `@qwen-code/qwen-code-core/${subpath.slice(2)}`;
      expect(findAlias(aliases, specifier), specifier).toBe(
        resolve(repoRoot, 'packages/core', target),
      );
    }
    expect(
      findAlias(aliases, '@qwen-code/qwen-code-core/atomicFileWrite'),
    ).toBe(
      findAlias(aliases, '@qwen-code/qwen-code-core/utils/atomicFileWrite.js'),
    );
    expect(findAlias(aliases, '@qwen-code/qwen-code-core/noFollowOpen')).toBe(
      findAlias(aliases, '@qwen-code/qwen-code-core/utils/no-follow-open.js'),
    );
    expect(findAlias(aliases, '@qwen-code/acp-bridge/spawnChannel')).toBe(
      resolve(repoRoot, 'packages/acp-bridge/dist/channel/spawnChannel.js'),
    );
    expect(findAlias(aliases, '@qwen-code/settings/config/settings.js')).toBe(
      resolve(repoRoot, 'packages/settings/dist/config/settings.js'),
    );
    expect(findAlias(aliases, '@qwen-code/acp-protocol/child/methods.js')).toBe(
      resolve(repoRoot, 'packages/acp-protocol/dist/child/methods.js'),
    );
    expect(findAlias(aliases, '@qwen-code/network-policy')).toBe(
      resolve(repoRoot, 'packages/network-policy/dist/index.js'),
    );
    const inline = (
      serveConfig as { test?: { server?: { deps?: { inline?: unknown[] } } } }
    ).test?.server?.deps?.inline;
    expect(
      inline?.some(
        (pattern) =>
          pattern instanceof RegExp &&
          pattern.test('@qwen-code/qwen-code-core/config/storage.js'),
      ),
    ).toBe(true);
  });

  it('falls back to source aliases when QWEN_CI_USE_BUILT_CORE=1 but dist is absent', () => {
    const aliases = resolveServeWorkspaceAliases({
      env: { QWEN_CI_USE_BUILT_CORE: '1' },
      existsSync: () => false,
    });
    expect(findAlias(aliases, '@qwen-code/qwen-code-core')).toBe(
      resolve(repoRoot, 'packages/core/index.ts'),
    );
    expect(findAlias(aliases, '@qwen-code/acp-bridge/spawnChannel')).toBe(
      resolve(repoRoot, 'packages/acp-bridge/src/channel/spawnChannel.ts'),
    );
  });
});

describe('scripts suite core source aliases', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const aliases =
    (
      scriptsTestsConfig as {
        resolve?: {
          alias?: Array<{ find: string | RegExp; replacement: string }>;
        };
      }
    ).resolve?.alias ?? [];

  const findAlias = (specifier: string): string | undefined => {
    for (const entry of aliases) {
      if (typeof entry.find === 'string') {
        if (entry.find === specifier) return entry.replacement;
      } else if (entry.find.test(specifier)) {
        return normalize(specifier.replace(entry.find, entry.replacement));
      }
    }
    return undefined;
  };

  it('resolves every core export and subpath from TypeScript source without packages/core/dist', () => {
    const corePkg = JSON.parse(
      readFileSync(join(repoRoot, 'packages/core/package.json'), 'utf8'),
    ) as { exports: Record<string, string | { import?: string }> };
    for (const [subpath, entry] of Object.entries(corePkg.exports)) {
      if (
        subpath === '.' ||
        subpath === './package.json' ||
        subpath.includes('*')
      ) {
        continue;
      }
      const target = typeof entry === 'string' ? entry : entry.import;
      if (!target || !target.startsWith('./dist/') || !target.endsWith('.js')) {
        continue;
      }
      const specifier = `@qwen-code/qwen-code-core/${subpath.slice(2)}`;
      const expected = resolve(
        repoRoot,
        'packages/core',
        target.slice('./dist/'.length).replace(/\.js$/, '.ts'),
      );
      expect(findAlias(specifier), specifier).toBe(expected);
    }

    expect(
      findAlias(
        '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js',
      ),
    ).toBe(
      resolve(
        repoRoot,
        'packages/core/src/managed-runtime/managed-shell-environment.js',
      ),
    );
    expect(findAlias('@qwen-code/qwen-code-core/omni/sub.js')).toBe(
      resolve(repoRoot, 'packages/core/src/omni/sub.js'),
    );
    expect(findAlias('@qwen-code/qwen-code-core')).toBe(
      resolve(repoRoot, 'packages/core/index.ts'),
    );
    expect(findAlias('@qwen-code/qwen-code-core/package.json')).toBeUndefined();
    expect(
      findAlias('@qwen-code/qwen-code-core/dist/index.js'),
    ).toBeUndefined();
    expect(findAlias('@qwen-code/qwen-code-core/src/index.ts')).toBeUndefined();
  });

  it('loads hosted-harness-contract.ts when packages/core/dist is absent', async () => {
    const mod = await import(
      '../../packages/serve/src/hosted-harness-contract.js'
    );
    expect(mod.HOSTED_HARNESS_CAPABILITY_DIGEST_ENV).toBe(
      'QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST',
    );
  });
});
