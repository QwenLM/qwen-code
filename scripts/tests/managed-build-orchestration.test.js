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
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MANAGED_BUILD_STAMP_RELATIVE_PATH,
  MANAGED_BUILD_STAMPS_VERSION,
  runManagedBuild,
} from '../managed-build.js';
import { needsJsBuild, recordJsBuildStamp } from '../managed-local-dev.mjs';
import {
  createFakeCommandRunner,
  createFixtureRepo,
  writeText,
} from './managed-build-fixtures.js';

describe('runManagedBuild orchestration and modes', () => {
  let tmp;
  let m2Repo;
  let env;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'managed-build-orch-'));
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

  it('runs the full managed pipeline cold, builds server + server-local, and skips unchanged heavy stages on rerun', () => {
    const first = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: first.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });

    const summary = first.calls.map((c) => `${c.command} ${c.args.join(' ')}`);
    expect(summary).toEqual(
      expect.arrayContaining([
        'npm run generate:managed-agent-api --workspace=packages/web-shell',
        'npm run generate',
        'corepack pnpm -r --filter @qwen-code/browser-use run build',
        'corepack pnpm -r --filter @qwen-code/generated-ui run build',
        'corepack pnpm -r --filter @qwen-code/qwen-code-core run build',
        'corepack pnpm -r --filter @qwen-code/settings run build',
        'corepack pnpm -r --filter @qwen-code/channel-base --filter @qwen-code/acp-bridge run build',
        'corepack pnpm -r --filter @qwen-code/sdk-protocol run build',
        'corepack pnpm -r --filter @qwen-code/sdk run build',
        'corepack pnpm -r --filter @qwen-code/web-shell run build',
        'corepack pnpm -r --filter @qwen-code/web-templates run build',
        'corepack pnpm -r --filter @qwen-code/serve run build',
        'corepack pnpm -r --filter {./packages/cli} run build',
        'npm run bundle',
      ]),
    );
    const webShellCall = first.calls.find(
      (c) =>
        c.command === 'corepack' && c.args.includes('@qwen-code/web-shell'),
    );
    expect(webShellCall?.env?.QWEN_SKIP_NOTICE_GENERATION).toBe('1');
    const cliBuildCall = first.calls.find(
      (c) => c.command === 'corepack' && c.args.includes('{./packages/cli}'),
    );
    expect(cliBuildCall?.cwd).toBe(tmp);
    const javaProbeCall = first.calls.find((c) => c.command === '/fake/java');
    expect(javaProbeCall?.capture).toBe(true);
    const mvnVersionCall = first.calls.find(
      (c) => c.command === 'mvn' && c.args[0] === '-v',
    );
    expect(mvnVersionCall?.capture).toBe(true);
    const sdkInstallCall = first.calls.find(
      (c) => c.command === 'mvn' && c.args.includes('install'),
    );
    expect(sdkInstallCall?.args).toEqual(
      expect.arrayContaining([
        '-DskipTests',
        '-Dcheckstyle.skip=true',
        'clean',
        'install',
      ]),
    );
    const stamps = JSON.parse(
      readFileSync(path.join(tmp, MANAGED_BUILD_STAMP_RELATIVE_PATH), 'utf8'),
    );
    expect(stamps.version).toBe(MANAGED_BUILD_STAMPS_VERSION);
    const serverMvnCall = first.calls.find(
      (c) => c.command === 'mvn' && c.args.includes('package'),
    );
    expect(serverMvnCall?.args).toEqual(
      expect.arrayContaining([
        '-pl',
        'server,server-local',
        '-am',
        '-DskipTests',
        '-Dcheckstyle.skip=true',
        '-Dspotbugs.skip=true',
        'clean',
        'package',
      ]),
    );
    expect(serverMvnCall?.env?.SPRING_PROFILES_ACTIVE).toBeUndefined();
    const stagedLocalJarMtime = statSync(
      path.join(
        tmp,
        'packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
      ),
    ).mtimeMs;
    expect(stagedLocalJarMtime).toBeGreaterThan(
      new Date('2020-01-01T00:00:00Z').getTime(),
    );

    // Editing a core managed-runtime file not imported by sdk/web-shell and
    // editing Java unit/verification tests must not trigger frontend or Maven
    // production JAR rebuilds.
    writeText(
      tmp,
      'packages/core/src/managed-runtime/session.ts',
      'export const session = 2;\n',
    );
    writeText(
      tmp,
      'packages/managed-agent-server/server/src/test/java/AppTest.java',
      'class AppTest { int x = 2; }\n',
    );
    writeText(
      tmp,
      'packages/managed-agent-server/verification/src/test/java/It.java',
      'class It { int x = 2; }\n',
    );
    const second = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: second.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });
    const secondSummary = second.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(secondSummary).not.toContain(
      'npm run generate:managed-agent-api --workspace=packages/web-shell',
    );
    expect(secondSummary).not.toContain(
      'corepack pnpm -r --filter @qwen-code/sdk run build',
    );
    expect(secondSummary).not.toContain(
      'corepack pnpm -r --filter @qwen-code/web-shell run build',
    );
    expect(secondSummary).not.toContain(
      'corepack pnpm -r --filter @qwen-code/web-templates run build',
    );
    expect(
      second.calls.some(
        (c) => c.command === 'mvn' && c.args.includes('install'),
      ),
    ).toBe(false);
    expect(
      second.calls.some(
        (c) => c.command === 'mvn' && c.args.includes('package'),
      ),
    ).toBe(false);
    expect(secondSummary).toContain('npm run bundle');

    // Editing a shared contract under packages/core/src/managed-runtime/contracts
    // must invalidate the Java server JAR build.
    writeText(
      tmp,
      'packages/core/src/managed-runtime/contracts/v1.json',
      '{"version":2}\n',
    );
    const contractEdit = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-web', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: contractEdit.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });
    expect(
      contractEdit.calls.some(
        (c) => c.command === 'mvn' && c.args.includes('package'),
      ),
    ).toBe(true);

    // Editing a core file imported by web-shell must invalidate web-shell.
    writeText(
      tmp,
      'packages/core/src/managed-runtime/managed-permission-rules.ts',
      'export const parseManagedPermissionRules = () => ["updated"];\n',
    );
    const third = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: third.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });
    expect(
      third.calls.some(
        (c) =>
          c.command === 'corepack' && c.args.includes('@qwen-code/web-shell'),
      ),
    ).toBe(true);
  });

  it('rechecks an existing UI after a runtime-only bundle masks a Web Shell edit', () => {
    const { calls, runCommand } = createFakeCommandRunner(tmp, m2Repo);
    const build = (...flags) =>
      runManagedBuild(['--managed', '--no-java', ...flags], {
        root: tmp,
        env,
        runCommand,
        log: () => {},
      });
    const launcher = { repoRoot: tmp, cliEntry: path.join(tmp, 'dist/cli.js') };
    build();
    recordJsBuildStamp(launcher);
    expect(needsJsBuild(launcher).rebuild).toBe(false);
    writeText(tmp, 'packages/web-shell/client/app.ts', 'export const v = 2;');
    build('--no-web');
    expect(needsJsBuild(launcher).rebuild).toBe(true);
    calls.length = 0;
    build();
    expect(calls.flatMap((c) => c.args)).toContain('@qwen-code/web-shell');
    expect(needsJsBuild(launcher).rebuild).toBe(false);
  });

  it('builds minimal transcript only on cold --no-java --no-web and cascades cross-mode edits accurately', () => {
    const cold = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: cold.runCommand,
      resolveJava: () => {
        throw new Error('Java should not be probed with --no-java');
      },
      log: () => {},
    });

    const coldSummary = cold.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(coldSummary).toContain(
      'corepack pnpm --filter @qwen-code/web-shell exec vite build --config vite.lib.config.ts --mode transcript',
    );
    expect(coldSummary).not.toContain(
      'corepack pnpm -r --filter @qwen-code/web-shell run build',
    );
    expect(cold.calls.some((c) => c.command === 'mvn')).toBe(false);

    const hot = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: hot.runCommand,
      log: () => {},
    });
    const hotSummary = hot.calls.map((c) => `${c.command} ${c.args.join(' ')}`);
    expect(hotSummary.some((line) => line.includes('web-shell'))).toBe(false);
    expect(hotSummary.some((line) => line.includes('web-templates'))).toBe(
      false,
    );
    expect(hotSummary.some((line) => line.includes('qwen-code-core'))).toBe(
      false,
    );
    expect(hotSummary.some((line) => line.includes('@qwen-code/serve'))).toBe(
      false,
    );
    expect(hotSummary.some((line) => line.includes('{./packages/cli}'))).toBe(
      false,
    );
    expect(hotSummary).not.toContain('npm run bundle');

    // Editing only packages/serve must rebuild serve + cli + bundle
    // incrementally without rebuilding core, acp-bridge, sdk, or web-shell.
    writeText(
      tmp,
      'packages/serve/src/managed-local-serve.ts',
      'export const serve = 99;\n',
    );
    const serveOnlyEdit = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: serveOnlyEdit.runCommand,
      log: () => {},
    });
    const serveEditSummary = serveOnlyEdit.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(
      serveEditSummary.some((line) => line.includes('qwen-code-core')),
    ).toBe(false);
    expect(serveEditSummary.some((line) => line.includes('acp-bridge'))).toBe(
      false,
    );
    const serveBuildCall = serveOnlyEdit.calls.find(
      (c) => c.command === 'corepack' && c.args.includes('@qwen-code/serve'),
    );
    expect(serveBuildCall?.env?.QWEN_INCREMENTAL_BUILD).toBe('1');
    expect(
      serveEditSummary.some((line) => line.includes('{./packages/cli}')),
    ).toBe(true);
    expect(serveEditSummary).toContain('npm run bundle');

    // Cross-mode invalidation: if core changes and --managed-host updates
    // core/acp-bridge/sdk stamps without building serve/cli/bundle, a
    // subsequent --managed --no-java --no-web run must still rebuild serve,
    // cli, and bundle.
    writeText(
      tmp,
      'packages/core/src/managed-runtime/session.ts',
      'export const session = 77;\n',
    );
    const hostInterleaved = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed-host'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: hostInterleaved.runCommand,
      log: () => {},
    });
    expect(
      hostInterleaved.calls.some(
        (c) =>
          c.command === 'corepack' &&
          c.args.includes('@qwen-code/qwen-code-core'),
      ),
    ).toBe(true);
    const afterHost = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: afterHost.runCommand,
      log: () => {},
    });
    const afterHostSummary = afterHost.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(
      afterHostSummary.some((line) => line.includes('qwen-code-core')),
    ).toBe(false);
    expect(
      afterHostSummary.some((line) => line.includes('@qwen-code/serve')),
    ).toBe(true);
    expect(
      afterHostSummary.some((line) => line.includes('{./packages/cli}')),
    ).toBe(true);
    expect(afterHostSummary).toContain('npm run bundle');
  });

  it('builds only the minimal dependency chain for standalone --managed-host', () => {
    const hostRun = createFakeCommandRunner(tmp, m2Repo);
    const customEnv = { ...env, CUSTOM_MARKER: 'host-env' };
    runManagedBuild(['--managed-host'], {
      root: tmp,
      env: customEnv,
      platform: 'darwin',
      runCommand: hostRun.runCommand,
      log: () => {},
    });
    const summary = hostRun.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(summary).toContain('npm run generate');
    expect(summary).toContain(
      'corepack pnpm -r --filter @qwen-code/sdk-protocol run build',
    );
    expect(summary).toContain(
      'npm run build:managed-host --workspace=@qwen-code/web-shell',
    );
    const apiCall = hostRun.calls.find(
      (c) =>
        c.command === 'npm' && c.args.includes('generate:managed-agent-api'),
    );
    expect(apiCall?.env?.CUSTOM_MARKER).toBe('host-env');
    expect(summary).not.toContain('npm run bundle');
    expect(summary).not.toContain(
      'corepack pnpm -r --filter @qwen-code/serve run build',
    );
    expect(summary).not.toContain(
      'corepack pnpm -r --filter {./packages/cli} run build',
    );
    expect(hostRun.calls.some((c) => c.command === 'mvn')).toBe(false);
  });

  it('runs Maven verify without skip flags when --verify-java is passed', () => {
    const verifyRun = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-web', '--no-bundle', '--verify-java'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: verifyRun.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });
    const serverVerify = verifyRun.calls.find(
      (c) => c.command === 'mvn' && c.args.includes('verify'),
    );
    expect(serverVerify).toBeDefined();
    expect(serverVerify.args[serverVerify.args.indexOf('-pl') + 1]).toBe(
      'server,server-local',
    );
    expect(serverVerify.args).not.toContain('-DskipTests');
    expect(serverVerify.args).not.toContain('-Dcheckstyle.skip=true');
    expect(serverVerify.args).not.toContain('-Dspotbugs.skip=true');
    expect(serverVerify.args).toContain('clean');
    const sdkVerify = verifyRun.calls.find(
      (c) => c.command === 'mvn' && c.args.includes('install'),
    );
    expect(sdkVerify).toBeDefined();
    expect(sdkVerify.args).not.toContain('-DskipTests');
    expect(sdkVerify.args).not.toContain('-Dcheckstyle.skip=true');
    expect(sdkVerify.args).toContain('clean');
  });

  it('reuses existing transcript under --no-web and rebuilds web-templates when transcript.js changes', () => {
    writeText(tmp, 'packages/web-shell/dist/transcript.js', 'preexisting-v1');
    const first = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: first.runCommand,
      log: () => {},
    });
    const firstSummary = first.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(
      firstSummary.some((line) => line.includes('--mode transcript')),
    ).toBe(false);
    expect(
      firstSummary.some((line) => line.includes('@qwen-code/web-templates')),
    ).toBe(true);

    // Updating packages/web-shell/dist/transcript.js must refresh web-templates
    // even under --no-web.
    writeText(tmp, 'packages/web-shell/dist/transcript.js', 'updated-v2');
    const second = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--no-java', '--no-web', '--no-bundle'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: second.runCommand,
      log: () => {},
    });
    const secondSummary = second.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(
      secondSummary.some((line) => line.includes('--mode transcript')),
    ).toBe(false);
    expect(
      secondSummary.some((line) => line.includes('@qwen-code/web-templates')),
    ).toBe(true);

    // --force bypasses the reused transcript under --no-web.
    const forced = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(
      ['--managed', '--no-java', '--no-web', '--no-bundle', '--force'],
      {
        root: tmp,
        env,
        platform: 'darwin',
        runCommand: forced.runCommand,
        log: () => {},
      },
    );
    const forcedSummary = forced.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(
      forcedSummary.some((line) => line.includes('--mode transcript')),
    ).toBe(true);
  });

  it('verifies the managed-host bundle output and drives --managed --managed-host', () => {
    rmSync(path.join(tmp, 'packages', 'web-shell', 'dist-managed-host'), {
      recursive: true,
      force: true,
    });
    const base = createFakeCommandRunner(tmp, m2Repo);
    const skipHostOutput = (command, args, options) => {
      if (command === 'npm' && args.includes('build:managed-host')) {
        return { status: 0 };
      }
      return base.runCommand(command, args, options);
    };
    expect(() =>
      runManagedBuild(
        ['--managed', '--managed-host', '--no-java', '--no-bundle'],
        {
          root: tmp,
          env,
          platform: 'darwin',
          runCommand: skipHostOutput,
          log: () => {},
        },
      ),
    ).toThrow(/dist-managed-host[\\/]index\.js/);

    const combined = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(
      ['--managed', '--managed-host', '--no-java', '--no-bundle'],
      {
        root: tmp,
        env,
        platform: 'darwin',
        runCommand: combined.runCommand,
        log: () => {},
      },
    );
    const summary = combined.calls.map(
      (c) => `${c.command} ${c.args.join(' ')}`,
    );
    expect(summary).toContain(
      'npm run build:managed-host --workspace=@qwen-code/web-shell',
    );
    expect(summary).not.toContain('npm run bundle');
  });

  it('expands ~ in QWEN_MANAGED_MAVEN_REPO_LOCAL', () => {
    const fakeHome = path.join(tmp, 'tilde-home');
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      const expandedRepo = path.join(fakeHome, 'tilde-m2');
      const run = createFakeCommandRunner(tmp, expandedRepo);
      runManagedBuild(['--managed', '--no-web', '--no-bundle'], {
        root: tmp,
        env: { ...env, QWEN_MANAGED_MAVEN_REPO_LOCAL: '~/tilde-m2' },
        platform: 'darwin',
        runCommand: run.runCommand,
        resolveJava: () => '/fake/java',
        log: () => {},
      });
      const installCall = run.calls.find(
        (c) => c.command === 'mvn' && c.args.includes('install'),
      );
      expect(installCall?.args).toContain(`-Dmaven.repo.local=${expandedRepo}`);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
    }
  });

  it('re-runs every stage including Maven and clean builds under --force', () => {
    const settled = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed'], {
      root: tmp,
      env,
      platform: 'darwin',
      runCommand: settled.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });

    const forced = createFakeCommandRunner(tmp, m2Repo);
    runManagedBuild(['--managed', '--force'], {
      root: tmp,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
      platform: 'darwin',
      runCommand: forced.runCommand,
      resolveJava: () => '/fake/java',
      log: () => {},
    });
    const summary = forced.calls.map((c) => `${c.command} ${c.args.join(' ')}`);
    for (const expected of [
      'npm run generate:managed-agent-api --workspace=packages/web-shell',
      'corepack pnpm -r --filter @qwen-code/browser-use run build',
      'corepack pnpm -r --filter @qwen-code/generated-ui run build',
      'corepack pnpm -r --filter @qwen-code/qwen-code-core run build',
      'corepack pnpm -r --filter @qwen-code/settings run build',
      'corepack pnpm -r --filter @qwen-code/channel-base --filter @qwen-code/acp-bridge run build',
      'corepack pnpm -r --filter @qwen-code/sdk-protocol run build',
      'corepack pnpm -r --filter @qwen-code/sdk run build',
      'corepack pnpm -r --filter @qwen-code/web-shell run build',
      'corepack pnpm -r --filter @qwen-code/web-templates run build',
      'corepack pnpm -r --filter @qwen-code/serve run build',
      'corepack pnpm -r --filter {./packages/cli} run build',
      'npm run bundle',
    ]) {
      expect(summary).toContain(expected);
    }
    expect(
      forced.calls.some(
        (c) => c.command === 'mvn' && c.args.includes('install'),
      ),
    ).toBe(true);
    expect(
      forced.calls.some(
        (c) => c.command === 'mvn' && c.args.includes('package'),
      ),
    ).toBe(true);
    for (const pkg of [
      '@qwen-code/qwen-code-core',
      '@qwen-code/settings',
      '@qwen-code/acp-bridge',
      '@qwen-code/serve',
      '{./packages/cli}',
    ]) {
      const call = forced.calls.find(
        (c) => c.command === 'corepack' && c.args.includes(pkg),
      );
      expect(call?.env?.QWEN_INCREMENTAL_BUILD).toBeUndefined();
    }
    const fastWorkspaceCall = forced.calls.find(
      (c) =>
        c.command === 'corepack' &&
        c.args.includes('@qwen-code/network-policy'),
    );
    expect(fastWorkspaceCall?.env?.QWEN_INCREMENTAL_BUILD).toBeUndefined();
  });
});
