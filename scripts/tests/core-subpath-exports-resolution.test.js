/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Resolution guards for the core subpath scheme.
//
// cli sources import individual core modules through subpath specifiers
// (e.g. `@qwen-code/qwen-code-core/storage`). Typecheck resolves them via
// tsconfig `paths`, unit tests via the vitest alias list, and the bundle via
// esbuild's paths reading — none of which consults `exports`. Two failure
// modes stay invisible to all of those gates:
//
// 1. The built-but-unbundled CLI (`npm start`, `npm run build-and-start`)
//    resolves subpaths through `packages/core/package.json` `exports` alone,
//    so a specifier with no exports entry — or an entry whose import target
//    is typo'd or redirected — crashes or misloads at module load. The
//    plain-Node guard below resolves every specifier in a real child `node`
//    process (no vitest aliases, no tsconfig paths), pins the resolved URL
//    to the expected dist target, and asserts that target exists.
// 2. The bundle chain reads `packages/cli/tsconfig.json` `paths`; a subpath
//    without a named entry falls through the wildcard to a nonexistent file
//    and then back to the `exports` map, bundling a `packages/core/dist/**`
//    copy while every package-root import loads `packages/core/src/**` —
//    two instances of barrel-exported, stateful modules in one process, the
//    module-identity failure #10908's Known risks name. The esbuild guard
//    below bundles every core subpath statically imported from
//    packages/cli/src — plus the subpaths the bundle reaches through
//    @qwen-code/acp-bridge and @qwen-code/sdk — under the tsconfig each
//    route's importing file discovers, and asserts every input lands under
//    packages/core/src, never packages/core/dist.
//
// The pinned-target check makes a built core `dist` a prerequisite of the
// plain-Node guard (`import.meta.resolve` alone deliberately does not need
// one). This lane's vitest config does not wire
// `scripts/vitest-global-setup.js` (that guard is a globalSetup only in the
// packages/core and packages/cli configs, and its DIST_PREREQUISITES has no
// key covering this lane), so a missing dist surfaces as the existence
// assertion below naming the absent file — run `npm run build` from the
// repository root to produce it (#9149).

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

// Every core subpath specifier statically imported from packages/cli/src
// (storage, atomicFileWrite, debugLogger, noFollowOpen, envVarResolver,
// toolWriteOrigin, memoryScopes, conversationsRuntimeMarker), plus the
// subpaths `npm start` reaches through @qwen-code/acp-bridge
// (subSessionConstants, goalWire, transcriptRecords, telemetryConstants).
// Values are the dist
// targets pinned by the exports map in packages/core/package.json. Probes
// run from packages/cli; acp-bridge is a `file:` dependency there, so
// acp-bridge-routed specifiers resolve identically from that cwd.
const expectedDistTargets = {
  '@qwen-code/qwen-code-core/omniPolicyCollection':
    'packages/core/dist/src/omni/policy/model-call-collection.js',
  '@qwen-code/qwen-code-core/storage':
    'packages/core/dist/src/config/storage.js',
  '@qwen-code/qwen-code-core/atomicFileWrite':
    'packages/core/dist/src/utils/atomicFileWrite.js',
  '@qwen-code/qwen-code-core/debugLogger':
    'packages/core/dist/src/utils/debugLogger.js',
  '@qwen-code/qwen-code-core/noFollowOpen':
    'packages/core/dist/src/utils/no-follow-open.js',
  '@qwen-code/qwen-code-core/envVarResolver':
    'packages/core/dist/src/utils/envVarResolver.js',
  '@qwen-code/qwen-code-core/toolWriteOrigin':
    'packages/core/dist/src/services/tool-write-origin.js',
  '@qwen-code/qwen-code-core/memoryScopes':
    'packages/core/dist/src/memory/scopes.js',
  '@qwen-code/qwen-code-core/conversationsRuntimeMarker':
    'packages/core/dist/src/utils/conversations-runtime-marker.js',
  '@qwen-code/qwen-code-core/subSessionConstants':
    'packages/core/dist/src/tools/sub-session-constants.js',
  '@qwen-code/qwen-code-core/goalWire':
    'packages/core/dist/src/goals/goal-wire.js',
  '@qwen-code/qwen-code-core/transcriptRecords':
    'packages/core/dist/src/utils/transcript-records.js',
  '@qwen-code/qwen-code-core/telemetryConstants':
    'packages/core/dist/src/telemetry/constants.js',
  '@qwen-code/qwen-code-core/userPromptSubmitContext':
    'packages/core/dist/src/hooks/user-prompt-submit-context.js',
};

function probe(specifier) {
  const script = `
    try {
      console.log('OK ' + import.meta.resolve(${JSON.stringify(specifier)}));
    } catch (error) {
      console.log('FAIL ' + (error.code ?? error.name));
    }
  `;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: join(root, 'packages', 'cli'),
    encoding: 'utf8',
  }).trim();
}

describe('core subpath specifiers resolve under plain Node', () => {
  it.each(Object.entries(expectedDistTargets))(
    '%s resolves to its pinned exports target',
    (specifier, expectedTarget) => {
      const output = probe(specifier);
      expect(output).toMatch(/^OK /);
      const url = output.slice('OK '.length);
      expect(url).toBe(pathToFileURL(join(root, expectedTarget)).href);
      expect(existsSync(fileURLToPath(url))).toBe(true);
    },
  );
});

// The core subpath specifiers the cli bundle resolves under
// packages/cli/tsconfig.json `paths` — everything statically imported from
// packages/cli/src, plus goalWire, which the bundle reaches through
// @qwen-code/acp-bridge's transcript-replay — each mapped to the core source
// file the matching named `paths` entry must resolve it to.
const expectedSrcTargets = {
  '@qwen-code/qwen-code-core/omniPolicyCollection':
    'packages/core/src/omni/policy/model-call-collection.ts',
  '@qwen-code/qwen-code-core/storage': 'packages/core/src/config/storage.ts',
  '@qwen-code/qwen-code-core/atomicFileWrite':
    'packages/core/src/utils/atomicFileWrite.ts',
  '@qwen-code/qwen-code-core/debugLogger':
    'packages/core/src/utils/debugLogger.ts',
  '@qwen-code/qwen-code-core/noFollowOpen':
    'packages/core/src/utils/no-follow-open.ts',
  '@qwen-code/qwen-code-core/envVarResolver':
    'packages/core/src/utils/envVarResolver.ts',
  '@qwen-code/qwen-code-core/toolWriteOrigin':
    'packages/core/src/services/tool-write-origin.ts',
  '@qwen-code/qwen-code-core/memoryScopes':
    'packages/core/src/memory/scopes.ts',
  '@qwen-code/qwen-code-core/conversationsRuntimeMarker':
    'packages/core/src/utils/conversations-runtime-marker.ts',
  '@qwen-code/qwen-code-core/goalWire': 'packages/core/src/goals/goal-wire.ts',
  '@qwen-code/qwen-code-core/userPromptSubmitContext':
    'packages/core/src/hooks/user-prompt-submit-context.ts',
};

describe('core subpath specifiers bundle from the core src tree', () => {
  it('resolves every bundled core subpath under packages/core/src', () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(expectedSrcTargets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', 'cli'),
        sourcefile: 'core-subpath-bundle-probe.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      loader: { '.wasm': 'binary' },
      tsconfig: join(root, 'packages', 'cli', 'tsconfig.json'),
    });
    // esbuild emits metafile input keys with the platform path separator
    // (backslash on Windows); normalize to forward slashes so the target
    // literals above and the leak filter below compare identically on every
    // runner.
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(expectedSrcTargets)) {
      expect(inputs).toContain(target);
    }
  });
});

// The core subpath specifiers the bundle reaches through @qwen-code/acp-bridge
// — goalWire, transcriptRecords and telemetryConstants from
// transcript-replay.ts,
// subSessionConstants from bridgeOptions.ts, noFollowOpen from
// sessionArtifacts.ts — each mapped to the core source file the matching
// named `paths` entry in packages/acp-bridge/tsconfig.json must resolve it
// to. esbuild.config.js's mainBuild passes no `tsconfig` option, so the
// shipped bundle resolves these by discovering packages/acp-bridge/tsconfig.json
// per importing file, not the cli tsconfig pinned above — a guard arm that
// only probes the cli route is blind to mutations of these entries.
const expectedAcpBridgeSrcTargets = {
  '@qwen-code/qwen-code-core/goalWire': 'packages/core/src/goals/goal-wire.ts',
  '@qwen-code/qwen-code-core/transcriptRecords':
    'packages/core/src/utils/transcript-records.ts',
  '@qwen-code/qwen-code-core/subSessionConstants':
    'packages/core/src/tools/sub-session-constants.ts',
  '@qwen-code/qwen-code-core/telemetryConstants':
    'packages/core/src/telemetry/constants.ts',
  '@qwen-code/qwen-code-core/noFollowOpen':
    'packages/core/src/utils/no-follow-open.ts',
};

describe('acp-bridge-routed core subpaths bundle from the core src tree', () => {
  it('resolves every acp-bridge-routed subpath under packages/core/src', () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(expectedAcpBridgeSrcTargets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', 'acp-bridge', 'src'),
        sourcefile: 'core-subpath-bundle-probe-acp-bridge.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      // Deliberately no `tsconfig` option: mainBuild carries none, so esbuild
      // discovers packages/acp-bridge/tsconfig.json per importing file — the
      // resolution route the shipped bundle actually uses for these imports.
    });
    // Same backslash normalization as the cli-routed arm above.
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(expectedAcpBridgeSrcTargets)) {
      expect(inputs).toContain(target);
    }
  });
});

// The core subpath specifiers the bundle reaches through @qwen-code/sdk —
// transcriptRecords from daemon/ui/chat-record-transcript.ts, pulled in via
// the `@qwen-code/sdk/*` mapping of the cli and serve tsconfigs (cli sources
// such as acp-integration/session/acp-display-translation-rows.ts and serve's
// support/ui/utils/export/export-transcript-document.ts import
// `@qwen-code/sdk/daemon/transcript`). mainBuild passes no `tsconfig`
// option, so the shipped bundle resolves these by discovering
// packages/sdk-typescript/tsconfig.json per importing file — a guard arm
// that only probes the cli and acp-bridge routes is blind to mutations of
// the named entry there.
const expectedSdkSrcTargets = {
  '@qwen-code/qwen-code-core/transcriptRecords':
    'packages/core/src/utils/transcript-records.ts',
};

describe('sdk-routed core subpaths bundle from the core src tree', () => {
  it('resolves every sdk-routed subpath under packages/core/src', () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(expectedSdkSrcTargets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', 'sdk-typescript', 'src'),
        sourcefile: 'core-subpath-bundle-probe-sdk.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      // Deliberately no `tsconfig` option: mainBuild carries none, so esbuild
      // discovers packages/sdk-typescript/tsconfig.json per importing file —
      // the resolution route the shipped bundle actually uses for these
      // imports.
    });
    // Same backslash normalization as the cli-routed arm above.
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(expectedSdkSrcTargets)) {
      expect(inputs).toContain(target);
    }
  });
});

// The core subpath specifiers checked from packages/serve: the deep paths its
// modules import, and the named subpaths of the cli route above, whose `paths`
// entries packages/serve/tsconfig.json copies. mainBuild passes no `tsconfig`
// option, so the shipped bundle resolves serve's imports by discovering
// packages/serve/tsconfig.json per importing file.
const expectedServeSrcTargets = {
  ...expectedSrcTargets,
  '@qwen-code/qwen-code-core/agents/session-agents/contract.js':
    'packages/core/src/agents/session-agents/contract.ts',
  '@qwen-code/qwen-code-core/config/config-constants.js':
    'packages/core/src/config/config-constants.ts',
  '@qwen-code/qwen-code-core/config/config.js':
    'packages/core/src/config/config.ts',
  '@qwen-code/qwen-code-core/config/storage.js':
    'packages/core/src/config/storage.ts',
  '@qwen-code/qwen-code-core/core/ask-user-question-restore.js':
    'packages/core/src/core/ask-user-question-restore.ts',
  '@qwen-code/qwen-code-core/core/contentGenerator.js':
    'packages/core/src/core/contentGenerator.ts',
  '@qwen-code/qwen-code-core/core/deepseek-reasoning.js':
    'packages/core/src/core/deepseek-reasoning.ts',
  '@qwen-code/qwen-code-core/core/kimi-reasoning.js':
    'packages/core/src/core/kimi-reasoning.ts',
  '@qwen-code/qwen-code-core/core/modalityDefaults.js':
    'packages/core/src/core/modalityDefaults.ts',
  '@qwen-code/qwen-code-core/core/openaiContentGenerator/provider/openrouter.js':
    'packages/core/src/core/openaiContentGenerator/provider/openrouter.ts',
  '@qwen-code/qwen-code-core/core/reasoning-overrides.js':
    'packages/core/src/core/reasoning-overrides.ts',
  '@qwen-code/qwen-code-core/core/request-model.js':
    'packages/core/src/core/request-model.ts',
  '@qwen-code/qwen-code-core/extension/claude-converter.js':
    'packages/core/src/extension/claude-converter.ts',
  '@qwen-code/qwen-code-core/extension/extension-store.js':
    'packages/core/src/extension/extension-store.ts',
  '@qwen-code/qwen-code-core/goals/goal-card.js':
    'packages/core/src/goals/goal-card.ts',
  '@qwen-code/qwen-code-core/goals/goal-reducer.js':
    'packages/core/src/goals/goal-reducer.ts',
  '@qwen-code/qwen-code-core/hooks/types.js':
    'packages/core/src/hooks/types.ts',
  '@qwen-code/qwen-code-core/memory/import-budget.js':
    'packages/core/src/memory/import-budget.ts',
  '@qwen-code/qwen-code-core/memory/import-model.js':
    'packages/core/src/memory/import-model.ts',
  '@qwen-code/qwen-code-core/memory/import-paths.js':
    'packages/core/src/memory/import-paths.ts',
  '@qwen-code/qwen-code-core/memory/indexer.js':
    'packages/core/src/memory/indexer.ts',
  '@qwen-code/qwen-code-core/memory/paths.js':
    'packages/core/src/memory/paths.ts',
  '@qwen-code/qwen-code-core/memory/recall.js':
    'packages/core/src/memory/recall.ts',
  '@qwen-code/qwen-code-core/memory/structured-scan.js':
    'packages/core/src/memory/structured-scan.ts',
  '@qwen-code/qwen-code-core/memory/trusted-memory-filesystem.js':
    'packages/core/src/memory/trusted-memory-filesystem.ts',
  '@qwen-code/qwen-code-core/models/constants.js':
    'packages/core/src/models/constants.ts',
  '@qwen-code/qwen-code-core/models/model-preferences.js':
    'packages/core/src/models/model-preferences.ts',
  '@qwen-code/qwen-code-core/models/modelConfigResolver.js':
    'packages/core/src/models/modelConfigResolver.ts',
  '@qwen-code/qwen-code-core/models/modelRegistry.js':
    'packages/core/src/models/modelRegistry.ts',
  '@qwen-code/qwen-code-core/models/types.js':
    'packages/core/src/models/types.ts',
  '@qwen-code/qwen-code-core/permissions/rule-parser.js':
    'packages/core/src/permissions/rule-parser.ts',
  '@qwen-code/qwen-code-core/providers/model-config-serialization.js':
    'packages/core/src/providers/model-config-serialization.ts',
  '@qwen-code/qwen-code-core/qwen/oauth-config.js':
    'packages/core/src/qwen/oauth-config.ts',
  '@qwen-code/qwen-code-core/qwen/subscription-errors.js':
    'packages/core/src/qwen/subscription-errors.ts',
  '@qwen-code/qwen-code-core/qwen/subscription-models.js':
    'packages/core/src/qwen/subscription-models.ts',
  '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js':
    'packages/core/src/qwen/subscription-oauth-client.ts',
  '@qwen-code/qwen-code-core/qwen/subscription-request.js':
    'packages/core/src/qwen/subscription-request.ts',
  '@qwen-code/qwen-code-core/qwen/subscription-session.js':
    'packages/core/src/qwen/subscription-session.ts',
  '@qwen-code/qwen-code-core/services/cronTasksFile.js':
    'packages/core/src/services/cronTasksFile.ts',
  '@qwen-code/qwen-code-core/services/fileHistoryService.js':
    'packages/core/src/services/fileHistoryService.ts',
  '@qwen-code/qwen-code-core/services/project-dir-cleanup.js':
    'packages/core/src/services/project-dir-cleanup.ts',
  '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js':
    'packages/core/src/services/visionBridge/vision-bridge-service.ts',
  '@qwen-code/qwen-code-core/skills/types.js':
    'packages/core/src/skills/types.ts',
  '@qwen-code/qwen-code-core/subagents/builtin-agents.js':
    'packages/core/src/subagents/builtin-agents.ts',
  '@qwen-code/qwen-code-core/telemetry/tool-lifecycle.js':
    'packages/core/src/telemetry/tool-lifecycle.ts',
  '@qwen-code/qwen-code-core/tools/tool-names.js':
    'packages/core/src/tools/tool-names.ts',
  '@qwen-code/qwen-code-core/tools/tool-result-boundary-diagnostics.js':
    'packages/core/src/tools/tool-result-boundary-diagnostics.ts',
  '@qwen-code/qwen-code-core/tools/tools.js':
    'packages/core/src/tools/tools.ts',
  '@qwen-code/qwen-code-core/utils/auth-type.js':
    'packages/core/src/utils/auth-type.ts',
  '@qwen-code/qwen-code-core/utils/debugLogger.js':
    'packages/core/src/utils/debugLogger.ts',
  '@qwen-code/qwen-code-core/utils/envVarResolver.js':
    'packages/core/src/utils/envVarResolver.ts',
  '@qwen-code/qwen-code-core/utils/gitUtils.js':
    'packages/core/src/utils/gitUtils.ts',
  '@qwen-code/qwen-code-core/utils/input-history.js':
    'packages/core/src/utils/input-history.ts',
  '@qwen-code/qwen-code-core/utils/internalPromptIds.js':
    'packages/core/src/utils/internalPromptIds.ts',
  '@qwen-code/qwen-code-core/utils/modelId.js':
    'packages/core/src/utils/modelId.ts',
  '@qwen-code/qwen-code-core/utils/partUtils.js':
    'packages/core/src/utils/partUtils.ts',
  '@qwen-code/qwen-code-core/utils/retryContext.js':
    'packages/core/src/utils/retryContext.ts',
  '@qwen-code/qwen-code-core/utils/schemaValidator.js':
    'packages/core/src/utils/schemaValidator.ts',
  '@qwen-code/qwen-code-core/utils/terminalSafe.js':
    'packages/core/src/utils/terminalSafe.ts',
};

// The same check from packages/settings, whose tsconfig copies the same
// entries.
const expectedSettingsSrcTargets = {
  ...expectedSrcTargets,
  '@qwen-code/qwen-code-core/config/approval-mode.js':
    'packages/core/src/config/approval-mode.ts',
  '@qwen-code/qwen-code-core/config/clearContextDefaults.js':
    'packages/core/src/config/clearContextDefaults.ts',
  '@qwen-code/qwen-code-core/config/config-constants.js':
    'packages/core/src/config/config-constants.ts',
  '@qwen-code/qwen-code-core/config/goal-limits.js':
    'packages/core/src/config/goal-limits.ts',
  '@qwen-code/qwen-code-core/config/storage.js':
    'packages/core/src/config/storage.ts',
  '@qwen-code/qwen-code-core/config/subagent-limits.js':
    'packages/core/src/config/subagent-limits.ts',
  '@qwen-code/qwen-code-core/core/reasoning-effort.js':
    'packages/core/src/core/reasoning-effort.ts',
  '@qwen-code/qwen-code-core/hooks/stopHookCap.js':
    'packages/core/src/hooks/stopHookCap.ts',
  '@qwen-code/qwen-code-core/ide/ideContext.js':
    'packages/core/src/ide/ideContext.ts',
  '@qwen-code/qwen-code-core/memory/extract-cadence.js':
    'packages/core/src/memory/extract-cadence.ts',
  '@qwen-code/qwen-code-core/output/types.js':
    'packages/core/src/output/types.ts',
  '@qwen-code/qwen-code-core/telemetry/constants.js':
    'packages/core/src/telemetry/constants.ts',
  '@qwen-code/qwen-code-core/tools/web-search-constants.js':
    'packages/core/src/tools/web-search-constants.ts',
  '@qwen-code/qwen-code-core/utils/atomicFileWrite.js':
    'packages/core/src/utils/atomicFileWrite.ts',
  '@qwen-code/qwen-code-core/utils/auth-type.js':
    'packages/core/src/utils/auth-type.ts',
  '@qwen-code/qwen-code-core/utils/bundlePaths.js':
    'packages/core/src/utils/bundlePaths.ts',
  '@qwen-code/qwen-code-core/utils/debugLogger.js':
    'packages/core/src/utils/debugLogger.ts',
  '@qwen-code/qwen-code-core/utils/errors.js':
    'packages/core/src/utils/errors.ts',
  '@qwen-code/qwen-code-core/utils/gitUtils.js':
    'packages/core/src/utils/gitUtils.ts',
  '@qwen-code/qwen-code-core/utils/openaiLogger.js':
    'packages/core/src/utils/openaiLogger.ts',
  '@qwen-code/qwen-code-core/utils/output-language-table.js':
    'packages/core/src/utils/output-language-table.ts',
  '@qwen-code/qwen-code-core/utils/paths.js':
    'packages/core/src/utils/paths.ts',
  '@qwen-code/qwen-code-core/utils/qwenIgnoreParser.js':
    'packages/core/src/utils/qwenIgnoreParser.ts',
  '@qwen-code/qwen-code-core/utils/runtime-info.js':
    'packages/core/src/utils/runtime-info.ts',
  '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js':
    'packages/core/src/utils/runtimeModelPrefix.ts',
  '@qwen-code/qwen-code-core/utils/sanitize-child-env.js':
    'packages/core/src/utils/sanitize-child-env.ts',
  '@qwen-code/qwen-code-core/utils/worktree-root.js':
    'packages/core/src/utils/worktree-root.ts',
};

describe.each([
  ['serve', expectedServeSrcTargets],
  ['settings', expectedSettingsSrcTargets],
])('%s-routed core subpaths bundle from the core src tree', (pkg, targets) => {
  it(`resolves every ${pkg}-routed subpath under packages/core/src`, () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(targets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', pkg, 'src'),
        sourcefile: `core-subpath-bundle-probe-${pkg}.ts`,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      loader: { '.wasm': 'binary' },
      // Deliberately no `tsconfig` option, as in the acp-bridge arm above.
    });
    // Same backslash normalization as the cli-routed arm above.
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(targets)) {
      expect(inputs).toContain(target);
    }
  });
});

// packages/cli/tsconfig.json and packages/serve/tsconfig.json both map the
// settings package to its source. Without that entry esbuild resolves it
// through the package's `exports` to packages/settings/dist, and the bundle
// holds a second copy of the settings layer.
describe.each(['cli', 'serve'])(
  '%s-routed settings modules bundle from the settings src tree',
  (pkg) => {
    it('resolves the settings layer under packages/settings/src', () => {
      const result = buildSync({
        absWorkingDir: root,
        stdin: {
          contents: "import '@qwen-code/settings/config/settings.js';",
          resolveDir: join(root, 'packages', pkg, 'src'),
          sourcefile: `settings-bundle-probe-${pkg}.ts`,
          loader: 'ts',
        },
        bundle: true,
        write: false,
        metafile: true,
        platform: 'node',
        format: 'esm',
        logLevel: 'silent',
        loader: { '.wasm': 'binary' },
      });
      const inputs = Object.keys(result.metafile.inputs).map((input) =>
        input.replace(/\\/g, '/'),
      );
      expect(
        inputs.filter((input) => input.includes('packages/settings/dist/')),
      ).toEqual([]);
      expect(inputs).toContain('packages/settings/src/config/settings.ts');
    });
  },
);
