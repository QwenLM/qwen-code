/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GENERATED_API_RELATIVE_PATH,
  MANAGED_BUILD_STAMP_RELATIVE_PATH,
  MANAGED_BUILD_STAMPS_VERSION,
  runManagedBuild,
} from '../managed-build.js';
import {
  createFakeCommandRunner,
  createFixtureRepo,
  FAKE_JAR_BYTES,
  writeText,
} from './managed-build-fixtures.js';

describe('runManagedBuild caching and failure recovery', () => {
  let tmp;
  let m2Repo;
  let env;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'managed-build-cache-'));
    m2Repo = path.join(tmp, 'm2-repo');
    mkdirSync(m2Repo, { recursive: true });
    createFixtureRepo(tmp);
    env = {
      ...process.env,
      QWEN_MANAGED_MAVEN_REPO_LOCAL: m2Repo,
      SPRING_PROFILES_ACTIVE: 'should-be-scrubbed',
    };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('invalidates web-shell on transitive core runtime edits and recovers cleanly after failed partial emits', () => {
    const base = createFakeCommandRunner(tmp, m2Repo);
    const runWithTransitiveCore = (runner) => (command, args, options) => {
      const res = runner.runCommand(command, args, options);
      if (
        command === 'corepack' &&
        args.includes('@qwen-code/qwen-code-core')
      ) {
        writeText(
          tmp,
          'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
          "import { AuthType } from '../utils/auth-type.js';\nexport const parseManagedPermissionRules = () => [AuthType];\n",
        );
        writeText(
          tmp,
          'packages/core/dist/src/utils/auth-type.js',
          readFileSync(
            path.join(tmp, 'packages/core/src/utils/auth-type.ts'),
            'utf8',
          ),
        );
      }
      return res;
    };
    writeText(
      tmp,
      'packages/core/src/utils/auth-type.ts',
      'export const AuthType = "v1";\n',
    );
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: runWithTransitiveCore(base),
      log: () => {},
    });

    // Editing transitive-only auth-type.ts must invalidate web-shell.
    writeText(
      tmp,
      'packages/core/src/utils/auth-type.ts',
      'export const AuthType = "v2";\n',
    );
    const transitive = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: runWithTransitiveCore(transitive),
      log: () => {},
    });
    expect(
      transitive.calls.some(
        (c) =>
          c.command === 'corepack' && c.args.includes('@qwen-code/web-shell'),
      ),
    ).toBe(true);

    // Failed build that already emitted broken output into core/dist: after
    // reverting the source back to v2, the next run must rebuild core cleanly
    // (without QWEN_INCREMENTAL_BUILD=1) instead of skipping it.
    writeText(
      tmp,
      'packages/core/src/utils/auth-type.ts',
      'export const AuthType = "broken";\n',
    );
    const failing = createFakeCommandRunner(tmp, m2Repo);
    expect(() =>
      runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
        root: tmp,
        env,
        platform: 'darwin',
        runCommand: (command, args, options) => {
          if (
            command === 'corepack' &&
            args.includes('@qwen-code/qwen-code-core')
          ) {
            writeText(
              tmp,
              'packages/core/dist/src/utils/auth-type.js',
              'BROKEN_PARTIAL_EMIT',
            );
            throw new Error('tsc failed after partial emit');
          }
          return runWithTransitiveCore(failing)(command, args, options);
        },
        log: () => {},
      }),
    ).toThrow(/tsc failed after partial emit/);

    // Revert source to v2 and rerun: core must rebuild cleanly.
    writeText(
      tmp,
      'packages/core/src/utils/auth-type.ts',
      'export const AuthType = "v2";\n',
    );
    const recovery = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: runWithTransitiveCore(recovery),
      log: () => {},
    });
    const coreRecoveryCall = recovery.calls.find(
      (c) =>
        c.command === 'corepack' &&
        c.args.includes('@qwen-code/qwen-code-core'),
    );
    expect(coreRecoveryCall).toBeDefined();
    expect(coreRecoveryCall.env?.QWEN_INCREMENTAL_BUILD).toBeUndefined();
    expect(
      readFileSync(
        path.join(tmp, 'packages/core/dist/src/utils/auth-type.js'),
        'utf8',
      ),
    ).toContain('"v2"');

    // External modification inside core/dist must also trigger a clean rebuild.
    writeText(
      tmp,
      'packages/core/dist/src/utils/auth-type.js',
      'EXTERNALLY_CORRUPTED',
    );
    const repaired = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: runWithTransitiveCore(repaired),
      log: () => {},
    });
    const coreRepairCall = repaired.calls.find(
      (c) =>
        c.command === 'corepack' &&
        c.args.includes('@qwen-code/qwen-code-core'),
    );
    expect(coreRepairCall).toBeDefined();
    expect(coreRepairCall.env?.QWEN_INCREMENTAL_BUILD).toBeUndefined();
  });

  it('invalidates all cached stages and rebundles when global build inputs change', () => {
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });
    const settledSummary = settled.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(settledSummary).toContain(
      'npm run generate:managed-agent-api --workspace=packages/web-shell',
    );

    // Rewriting root package.json must invalidate core and force a rebundle.
    writeText(
      tmp,
      'package.json',
      JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.1' }),
    );
    const afterManifest = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: afterManifest.runCommand,
      log: () => {},
    });
    const afterManifestSummary = afterManifest.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(afterManifestSummary).toContain(
      'corepack pnpm -r --filter @qwen-code/qwen-code-core run build',
    );
    expect(afterManifestSummary).toContain('npm run bundle');
    expect(afterManifestSummary).toContain(
      'npm run generate:managed-agent-api --workspace=packages/web-shell',
    );

    // A stale stamps file version invalidates every cached stage.
    writeText(
      tmp,
      MANAGED_BUILD_STAMP_RELATIVE_PATH,
      JSON.stringify({
        version: MANAGED_BUILD_STAMPS_VERSION - 1,
        core: { digest: 'stale' },
      }),
    );
    const afterStaleVersion = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: afterStaleVersion.runCommand,
      log: () => {},
    });
    expect(
      afterStaleVersion.calls.some(
        (c) =>
          c.command === 'corepack' &&
          c.args.includes('@qwen-code/qwen-code-core'),
      ),
    ).toBe(true);
  });

  it('rebuilds web-shell when packages/channels changes', () => {
    writeText(
      tmp,
      'packages/channels/base/src/sanitize.ts',
      'export const x = 1;\n',
    );
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });
    writeText(
      tmp,
      'packages/channels/base/src/sanitize.ts',
      'export const x = 2;\n',
    );
    const edited = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: edited.runCommand,
      log: () => {},
    });
    expect(
      edited.calls.some(
        (c) =>
          c.command === 'corepack' && c.args.includes('@qwen-code/web-shell'),
      ),
    ).toBe(true);
  });

  it('rebuilds the SDK and web-shell when channels/base dist changes', () => {
    writeText(
      tmp,
      'packages/channels/base/dist/metadata-only-tool-frame.js',
      'export const x = 1;\n',
    );
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });
    writeText(
      tmp,
      'packages/channels/base/dist/metadata-only-tool-frame.js',
      'export const x = 2;\n',
    );
    const edited = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: edited.runCommand,
      log: () => {},
    });
    expect(
      edited.calls.some(
        (c) => c.command === 'corepack' && c.args.includes('@qwen-code/sdk'),
      ),
    ).toBe(true);
    expect(
      edited.calls.some(
        (c) =>
          c.command === 'corepack' && c.args.includes('@qwen-code/web-shell'),
      ),
    ).toBe(true);
  });

  it('rebuilds channel-base outputs when their dist directory is removed', () => {
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });
    rmSync(path.join(tmp, 'packages/channels/base/dist'), {
      recursive: true,
      force: true,
    });
    const repaired = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: repaired.runCommand,
      log: () => {},
    });
    expect(
      repaired.calls.some(
        (c) =>
          c.command === 'corepack' && c.args.includes('@qwen-code/acp-bridge'),
      ),
    ).toBe(true);
    expect(
      readFileSync(
        path.join(
          tmp,
          'packages/channels/base/dist/metadata-only-tool-frame.js',
        ),
        'utf8',
      ),
    ).toContain('isMetadataOnlyToolFrame');
  });

  it('tracks OpenAPI generator, shared sdk-protocol types, docs/users, and --no-web web-shell payload', () => {
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });

    // Editing the OpenAPI generator script must rerun generate:managed-agent-api.
    writeText(
      tmp,
      'packages/web-shell/scripts/generate-managed-agent-api.mjs',
      '// changed\n',
    );
    const genEdit = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: genEdit.runCommand,
      log: () => {},
    });
    expect(
      genEdit.calls.some(
        (c) =>
          c.command === 'npm' && c.args.includes('generate:managed-agent-api'),
      ),
    ).toBe(true);

    // Editing packages/sdk-typescript/src/daemon/types.ts must rebuild sdk-protocol.
    writeText(
      tmp,
      'packages/sdk-typescript/src/daemon/types.ts',
      'export type DaemonType = "v2";\n',
    );
    const typesEdit = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: typesEdit.runCommand,
      log: () => {},
    });
    expect(
      typesEdit.calls.some(
        (c) =>
          c.command === 'corepack' &&
          c.args.includes('@qwen-code/sdk-protocol'),
      ),
    ).toBe(true);

    // Settle the bundle after the --no-bundle step so the docs/users edit
    // below is the only changed input.
    const docsSettle = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: docsSettle.runCommand,
      log: () => {},
    });

    // Editing docs/users must force a bundle.
    writeText(tmp, 'docs/users/getting-started.md', '# Updated docs\n');
    const docsEdit = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: docsEdit.runCommand,
      log: () => {},
    });
    expect(
      docsEdit.calls.some(
        (c) => c.command === 'npm' && c.args.includes('bundle'),
      ),
    ).toBe(true);

    // A web-shell payload appearing after a cold --no-web build must rebundle.
    writeText(tmp, 'packages/web-shell/dist/index.html', '<html/>');
    writeText(tmp, 'packages/web-shell/dist/assets/app.js', 'app');
    const payloadRun = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: payloadRun.runCommand,
      log: () => {},
    });
    expect(
      payloadRun.calls.some(
        (c) => c.command === 'npm' && c.args.includes('bundle'),
      ),
    ).toBe(true);
  });

  it('invalidates the SDK and Web Shell when only a core implementation imported by sdk-protocol changes', () => {
    writeText(
      tmp,
      'packages/sdk-typescript/src/daemon/shellResult.ts',
      "export * from '@qwen-code/sdk-protocol/shellResult';\n",
    );
    const { calls, runCommand } = createFakeCommandRunner(tmp, m2Repo);
    const build = () =>
      runManagedBuild(['--managed', '--no-java'], {
        root: tmp,
        env,
        runCommand,
        log: () => {},
      });
    build();
    calls.length = 0;
    writeText(
      tmp,
      'packages/core/src/utils/shell-result.ts',
      'export const isShellResultDisplay = () => true;\n',
    );
    build();
    expect(calls.flatMap((c) => c.args)).toEqual(
      expect.arrayContaining([
        '@qwen-code/sdk-protocol',
        '@qwen-code/sdk',
        '@qwen-code/web-shell',
      ]),
    );
  });

  it('rebuilds sdk and web-shell when inline workspace outputs change', () => {
    writeText(
      tmp,
      'packages/acp-protocol/src/child/meta-keys.ts',
      'export const META_VALUES = ["initial"];\n',
    );
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });

    writeText(
      tmp,
      'packages/acp-protocol/src/child/meta-keys.ts',
      'export const META_VALUES = ["changed"];\n',
    );
    const afterAcpProtocol = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: afterAcpProtocol.runCommand,
      log: () => {},
    });
    const summary = afterAcpProtocol.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(summary).toContain(
      'corepack pnpm -r --filter @qwen-code/sdk run build',
    );
    expect(summary).toContain(
      'corepack pnpm -r --filter @qwen-code/web-shell run build',
    );

    writeText(
      tmp,
      'packages/network-policy/dist/index.js',
      'export const POLICY = 2;\n',
    );
    const afterNetworkPolicy = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: afterNetworkPolicy.runCommand,
      log: () => {},
    });
    const policySummary = afterNetworkPolicy.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(policySummary).toContain(
      'corepack pnpm -r --filter @qwen-code/sdk run build',
    );
    expect(policySummary).toContain(
      'corepack pnpm -r --filter @qwen-code/web-shell run build',
    );
  });

  it('checks the selected Maven repository for missing or replaced SDK JARs', () => {
    const jar =
      'com/alibaba/qwencode-sdk/0.1.0-alpha/qwencode-sdk-0.1.0-alpha.jar';
    const build = (repo) => {
      const { calls, runCommand } = createFakeCommandRunner(tmp, repo);
      runManagedBuild(['--managed', '--no-web', '--no-bundle'], {
        root: tmp,
        env,
        runCommand,
        resolveJava: () => '/fake/java',
        log: () => {},
      });
      const stamps = JSON.parse(
        readFileSync(path.join(tmp, MANAGED_BUILD_STAMP_RELATIVE_PATH), 'utf8'),
      );
      expect(stamps.sdkJava.repoDir).toBe(repo);
      return calls.filter((c) => c.command === 'mvn' && !c.capture);
    };

    env.MAVEN_ARGS = '-o -Dmaven.repo.local=m2-repo';
    const override = path.join(tmp, 'other-repo');
    env.QWEN_MANAGED_MAVEN_REPO_LOCAL = override;
    const first = build(override);
    expect(first).toHaveLength(2);
    for (const call of first) {
      expect(call.args).toContain(`-Dmaven.repo.local=${override}`);
    }

    delete env.QWEN_MANAGED_MAVEN_REPO_LOCAL;
    writeText(override, jar, 'different SDK');
    const sdkJar = path.join(m2Repo, jar);
    const withoutOverride = build(m2Repo);
    expect(withoutOverride).toHaveLength(2);
    for (const call of withoutOverride) {
      expect(call.args).toContain(`-Dmaven.repo.local=${m2Repo}`);
    }
    expect(build(m2Repo)).toHaveLength(0);
    rmSync(sdkJar);
    expect(build(m2Repo)).toHaveLength(2);
    writeFileSync(sdkJar, 'other-checkout-sdk');
    expect(build(m2Repo)).toHaveLength(2);
    expect(readFileSync(sdkJar)).toEqual(FAKE_JAR_BYTES);
    expect(build(m2Repo)).toHaveLength(0);
  });

  it('drops failed stage stamps so partial failures never persist', () => {
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });

    writeText(
      tmp,
      'packages/core/src/managed-runtime/session.ts',
      'export const session = 3;\n',
    );
    const coreFailRunner = createFakeCommandRunner(tmp, m2Repo);
    expect(() =>
      runManagedBuild(['--managed', '--no-java'], {
        root: tmp,
        env,
        platform: 'darwin',
        runCommand: (command, args, options) => {
          if (
            command === 'corepack' &&
            args.includes('@qwen-code/qwen-code-core')
          ) {
            throw new Error('core build failed');
          }
          return coreFailRunner.runCommand(command, args, options);
        },
        log: () => {},
      }),
    ).toThrow(/core build failed/);
    let stamps = JSON.parse(
      readFileSync(path.join(tmp, MANAGED_BUILD_STAMP_RELATIVE_PATH), 'utf8'),
    );
    expect(stamps.core).toBeUndefined();

    writeText(
      tmp,
      'packages/managed-agent-server/server/src/main/java/App.java',
      'class App { int v = 2; }\n',
    );
    const javaFailRunner = createFakeCommandRunner(tmp, m2Repo);
    expect(() =>
      runManagedBuild(['--managed', '--no-web', '--no-bundle'], {
        root: tmp,
        env,
        platform: 'darwin',
        runCommand: (command, args, options) => {
          if (command === 'mvn' && args.includes('package')) {
            throw new Error('mvn package failed');
          }
          return javaFailRunner.runCommand(command, args, options);
        },
        resolveJava: () => '/fake/java',
        log: () => {},
      }),
    ).toThrow(/mvn package failed/);
    stamps = JSON.parse(
      readFileSync(path.join(tmp, MANAGED_BUILD_STAMP_RELATIVE_PATH), 'utf8'),
    );
    expect(stamps.managedAgentServer).toBeUndefined();
  });

  it('re-runs OpenAPI sync and bundle when generated client or dist/cli.js is corrupted externally', () => {
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      log: () => {},
    });

    writeText(tmp, GENERATED_API_RELATIVE_PATH, '// tampered\n');
    const apiTamper = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: apiTamper.runCommand,
      log: () => {},
    });
    expect(
      apiTamper.calls.some(
        (c) =>
          c.command === 'npm' && c.args.includes('generate:managed-agent-api'),
      ),
    ).toBe(true);

    writeText(tmp, 'dist/cli.js', '// tampered bundle\n');
    const bundleTamper = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: bundleTamper.runCommand,
      log: () => {},
    });
    expect(
      bundleTamper.calls.some(
        (c) => c.command === 'npm' && c.args.includes('bundle'),
      ),
    ).toBe(true);
  });
});
