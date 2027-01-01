/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_BUILD_INPUT_PATHS,
  OPENAPI_SPEC_RELATIVE_PATH,
} from '../managed-build.js';
import {
  collectCliSourceWatchPaths,
  collectJavaCandidateHomes,
  needsJsBuild,
  needsServerBuild,
  readConfiguredManagedJavaHome,
  readMavenProjectVersion,
  recordJsBuildStamp,
  resolveEnvVarsInString,
  resolveJava21Home,
  resolveMavenLocalRepository,
  runManagedLocalDev,
  stageManagedRuntime,
} from '../managed-local-dev.mjs';
import { readMavenProjectVersion as sharedReadMavenProjectVersion } from '../managed-maven.js';

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../managed-local-dev.mjs',
);

it('preserves Windows path separators in Maven repository arguments', () => {
  const repo = String.raw`C:\work\repo`;
  for (const value of [repo, `"${repo}"`]) {
    expect(
      resolveMavenLocalRepository({
        env: { MAVEN_ARGS: `-Dmaven.repo.local=${value}` },
      }),
    ).toBe(path.resolve(repo));
  }
});

describe.skipIf(process.platform === 'win32')(
  'managed-local-dev hardening regressions',
  () => {
    let root;

    beforeEach(() => {
      root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'managed-local-dev-harden-')),
      );
    });

    function createWebShell(repoRoot) {
      const dir = path.join(repoRoot, 'dist', 'web-shell');
      fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), '<html/>');
    }

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    function createFakeJdk(parentDir, name, major = '21') {
      const home = path.join(parentDir, name);
      const javaBin = path.join(home, 'bin', 'java');
      fs.mkdirSync(path.dirname(javaBin), { recursive: true });
      fs.writeFileSync(
        javaBin,
        `#!/bin/sh\nprintf '%s\\n' '    java.specification.version = ${major}' >&2\n`,
        { mode: 0o755 },
      );
      return { home, javaBin };
    }

    function makeEnv(overrides = {}) {
      return {
        PATH: path.join(root, 'empty-path'),
        QWEN_HOME: path.join(root, 'qwen-home'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
          root,
          'system',
          'settings.json',
        ),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
          root,
          'system',
          'system-defaults.json',
        ),
        ...overrides,
      };
    }

    it('refuses to overwrite directories with foreign manifests, extra user files, repo/home ancestors, or symlinks to unrelated dirs', () => {
      const serverJar = path.join(root, 'server-exec.jar');
      fs.writeFileSync(
        serverJar,
        Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('jar')]),
      );
      const target = `${process.platform}-${process.arch}`;
      const repoRoot = path.join(root, 'workspace', 'qwen-code');
      const homeDir = path.join(root, 'users', 'dev');
      fs.mkdirSync(repoRoot, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });

      // 1. Foreign manifest.json (Verify F1 / R1-1 residual)
      const foreignDir = path.join(root, 'foreign-manifest');
      fs.mkdirSync(foreignDir, { recursive: true });
      fs.writeFileSync(
        path.join(foreignDir, 'manifest.json'),
        JSON.stringify({ name: 'some-other-tool', version: '1.0.0' }),
      );
      fs.writeFileSync(path.join(foreignDir, 'important.txt'), 'keep-me');
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: foreignDir,
          version: '0.30.0',
          target,
          repoRoot,
          homeDir,
        }),
      ).toThrow(/Refusing to overwrite existing non-runtime directory/);
      expect(
        fs.readFileSync(path.join(foreignDir, 'important.txt'), 'utf8'),
      ).toBe('keep-me');

      // 2. Even valid schemaVersion: 1 manifest + server.jar with an extra user file must be refused
      const mixedDir = path.join(root, 'mixed-dir');
      fs.mkdirSync(mixedDir, { recursive: true });
      fs.writeFileSync(
        path.join(mixedDir, 'manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          cliVersion: '0.29.9',
          target,
          javaMajor: 21,
          javaSource: 'system',
          serverSha256: '0'.repeat(64),
        }),
      );
      fs.writeFileSync(path.join(mixedDir, 'server.jar'), 'old');
      fs.writeFileSync(path.join(mixedDir, 'settings.json'), '{"keep":true}');
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: mixedDir,
          version: '0.30.0',
          target,
          repoRoot,
          homeDir,
        }),
      ).toThrow(/Refusing to overwrite existing non-runtime directory/);
      expect(
        fs.readFileSync(path.join(mixedDir, 'settings.json'), 'utf8'),
      ).toBe('{"keep":true}');

      // 3. Ancestor of repoRoot (e.g. `--runtime-dir ..`) or homeDir must be refused
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: path.dirname(repoRoot),
          version: '0.30.0',
          target,
          repoRoot,
          homeDir,
        }),
      ).toThrow(/protected or ancestor directory/);
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: path.dirname(homeDir),
          version: '0.30.0',
          target,
          repoRoot,
          homeDir,
        }),
      ).toThrow(/protected or ancestor directory/);

      // 4. Symlink pointing to an unrelated directory or broken symlink must be refused
      const linkToForeign = path.join(root, 'link-to-foreign');
      fs.symlinkSync(foreignDir, linkToForeign);
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: linkToForeign,
          version: '0.30.0',
          target,
          repoRoot,
          homeDir,
        }),
      ).toThrow(/Refusing to overwrite existing non-runtime directory/);
      expect(
        fs.readFileSync(path.join(foreignDir, 'important.txt'), 'utf8'),
      ).toBe('keep-me');

      const brokenLink = path.join(root, 'broken-link');
      fs.symlinkSync(path.join(root, 'does-not-exist'), brokenLink);
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: brokenLink,
          version: '0.30.0',
          target,
          repoRoot,
          homeDir,
        }),
      ).toThrow(/broken symlink/);

      // 5. Anti-over-refusal control: an empty directory stages cleanly, and a symlink to an empty dir replaces only the symlink
      const emptyDir = path.join(root, 'empty-dir');
      fs.mkdirSync(emptyDir, { recursive: true });
      const staged = stageManagedRuntime({
        serverJar,
        runtimeDir: emptyDir,
        version: '0.30.0',
        target,
        repoRoot,
        homeDir,
      });
      expect(staged.reused).toBe(false);
      expect(staged.manifest.schemaVersion).toBe(1);

      const emptyTarget = path.join(root, 'empty-target');
      fs.mkdirSync(emptyTarget, { recursive: true });
      const linkToEmpty = path.join(root, 'link-to-empty');
      fs.symlinkSync(emptyTarget, linkToEmpty);
      stageManagedRuntime({
        serverJar,
        runtimeDir: linkToEmpty,
        version: '0.30.0',
        target,
        repoRoot,
        homeDir,
      });
      expect(fs.existsSync(emptyTarget)).toBe(true);
      expect(fs.readdirSync(emptyTarget)).toEqual([]);
    });

    it('expands ${VAR} and $VAR in managed.javaHome matching runtime semantics and honors home .env fallback', () => {
      const homeDir = path.join(root, 'user-home');
      const qwenHome = path.join(root, 'qwen-home');
      const jdk = createFakeJdk(path.join(homeDir, 'jdks'), 'jdk-21', '21');
      fs.mkdirSync(qwenHome, { recursive: true });
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: '${HOME}/jdks/jdk-21' } }),
      );
      const env = makeEnv({ HOME: homeDir, QWEN_HOME: qwenHome });
      expect(readConfiguredManagedJavaHome({ env, homeDir })).toMatchObject({
        javaHome: jdk.home,
        scope: 'user',
      });
      expect(
        resolveJava21Home({ env, homeDir, platform: 'linux', log: () => {} })
          .javaHome,
      ).toBe(jdk.home);

      // Home .env fallback + reserved secret non-expansion + unset variable preserved
      fs.writeFileSync(
        path.join(qwenHome, '.env'),
        `CUSTOM_JDK_BASE="${homeDir}/jdks"\n`,
      );
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: '$CUSTOM_JDK_BASE/jdk-21' } }),
      );
      expect(readConfiguredManagedJavaHome({ env, homeDir })).toMatchObject({
        javaHome: jdk.home,
      });
      expect(
        resolveEnvVarsInString(
          '${QWEN_SERVER_TOKEN}/${UNSET_VAR}',
          { QWEN_SERVER_TOKEN: 'secret' },
          {},
        ),
      ).toBe('${QWEN_SERVER_TOKEN}/${UNSET_VAR}');
    });

    it('fails closed in readMavenProjectVersion on child POMs and property placeholders', () => {
      const childPom = path.join(root, 'server-pom.xml');
      fs.writeFileSync(
        childPom,
        `<project>
          <parent>
            <groupId>com.alibaba</groupId>
            <artifactId>qwen-managed-agent-parent</artifactId>
            <version>0.1.0-alpha</version>
          </parent>
          <artifactId>qwen-managed-agent-server</artifactId>
          <build><plugins><plugin><version>\${lombok.version}</version></plugin></plugins></build>
        </project>`,
      );
      expect(() => readMavenProjectVersion(childPom)).toThrow(
        /Could not determine project <version>/,
      );

      const placeholderPom = path.join(root, 'placeholder-pom.xml');
      fs.writeFileSync(
        placeholderPom,
        `<project><artifactId>x</artifactId><version>\${revision}</version></project>`,
      );
      expect(() => readMavenProjectVersion(placeholderPom)).toThrow(
        /Refusing unresolved or invalid Maven project <version>/,
      );
    });

    it('resolves custom Maven local repositories from MAVEN_ARGS, MAVEN_OPTS, and settings.xml and reuses SDK on run 2', async () => {
      const homeDir = path.join(root, 'home');
      const customRepo = path.join(root, 'custom-m2');
      const optsRepo = path.join(root, 'opts-m2');
      const settingsRepo = path.join(root, 'settings-m2');
      fs.mkdirSync(path.join(homeDir, '.m2'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, '.m2', 'settings.xml'),
        `<settings><localRepository>${settingsRepo}</localRepository></settings>`,
      );

      expect(resolveMavenLocalRepository({ env: {}, homeDir })).toBe(
        settingsRepo,
      );
      expect(
        resolveMavenLocalRepository({
          env: { MAVEN_OPTS: `-Dmaven.repo.local=${optsRepo}` },
          homeDir,
        }),
      ).toBe(optsRepo);
      expect(
        resolveMavenLocalRepository({
          env: {
            MAVEN_OPTS: `-Dmaven.repo.local=${optsRepo}`,
            MAVEN_ARGS: `--batch-mode '-Dmaven.repo.local=${customRepo}'`,
          },
          homeDir,
        }),
      ).toBe(customRepo);
      expect(
        resolveMavenLocalRepository({
          env: { MAVEN_ARGS: '-Dmaven.repo.local=.m2-local' },
          homeDir,
          cwd: path.join(root, 'repo'),
        }),
      ).toBe(path.join(root, 'repo', '.m2-local'));

      // Ambiguous/unbalanced quotes must fail closed instead of fabricating a
      // path: apostrophes, embedded quotes, and unclosed quotes all throw.
      expect(() =>
        resolveMavenLocalRepository({
          env: { MAVEN_ARGS: "-Dmaven.repo.local=/data/it's-m2" },
          homeDir,
        }),
      ).toThrow(/QWEN_MANAGED_MAVEN_REPO_LOCAL/);
      expect(() =>
        resolveMavenLocalRepository({
          env: { MAVEN_OPTS: "-Dmaven.repo.local=/data/it's-m2" },
          homeDir,
        }),
      ).toThrow(/QWEN_MANAGED_MAVEN_REPO_LOCAL/);
      expect(() =>
        resolveMavenLocalRepository({
          env: { MAVEN_ARGS: '-Dmaven.repo.local=/data/my"m2"' },
          homeDir,
        }),
      ).toThrow(/QWEN_MANAGED_MAVEN_REPO_LOCAL/);
      expect(() =>
        resolveMavenLocalRepository({
          env: { MAVEN_ARGS: '-Dmaven.repo.local="/tmp/C:\\m2 -Xmx4g' },
          homeDir,
        }),
      ).toThrow(/QWEN_MANAGED_MAVEN_REPO_LOCAL/);
      const quotedApostropheRepo = path.join(root, "it's-m2");
      expect(
        resolveMavenLocalRepository({
          env: {
            MAVEN_ARGS: `-Dmaven.repo.local="${quotedApostropheRepo}"`,
          },
          homeDir,
        }),
      ).toBe(quotedApostropheRepo);

      const explicitSettings = path.join(root, 'explicit-settings.xml');
      fs.writeFileSync(
        explicitSettings,
        `<settings><!-- <localRepository>/commented-out</localRepository> --><localRepository>\${user.home}/from-settings</localRepository></settings>`,
      );
      const envSettings = path.join(root, 'env-settings.xml');
      fs.writeFileSync(
        envSettings,
        `<settings><localRepository>\${env.CUSTOM_M2}</localRepository></settings>`,
      );
      const envRepo = path.join(root, 'env-m2');
      expect(
        resolveMavenLocalRepository({
          env: { MAVEN_ARGS: `-s ${explicitSettings}` },
          homeDir,
        }),
      ).toBe(path.join(homeDir, 'from-settings'));
      expect(
        resolveMavenLocalRepository({
          env: { MAVEN_ARGS: `--settings=${explicitSettings}` },
          homeDir,
        }),
      ).toBe(path.join(homeDir, 'from-settings'));
      expect(
        resolveMavenLocalRepository({
          env: {
            MAVEN_ARGS: `--settings ${envSettings}`,
            CUSTOM_M2: envRepo,
          },
          homeDir,
        }),
      ).toBe(envRepo);

      // End-to-end 2nd run reuse when MAVEN_ARGS overrides repo local (Verify F7 / R1-6)
      const repoRoot = path.join(root, 'repo');
      const jdk21 = createFakeJdk(path.join(homeDir, 'opt'), 'jdk-21', '21');
      fs.mkdirSync(
        path.join(repoRoot, 'packages', 'sdk-java', 'qwencode', 'src'),
        { recursive: true },
      );
      fs.mkdirSync(
        path.join(
          repoRoot,
          'packages',
          'managed-agent-server',
          'server-local',
          'target',
        ),
        { recursive: true },
      );
      fs.mkdirSync(path.join(repoRoot, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ version: '0.29.10' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'sdk-java', 'qwencode', 'pom.xml'),
        '<project><version>0.1.0-alpha</version></project>',
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'managed-agent-server', 'pom.xml'),
        '<project><parent><version>3.5.16</version></parent><version>0.1.0-alpha</version></project>',
      );
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      createWebShell(repoRoot);
      fs.writeFileSync(cliEntry, 'ok');
      const future = new Date(Date.now() + 10_000);
      fs.utimesSync(cliEntry, future, future);

      const jarBytes = Buffer.concat([
        Buffer.from('504b0304', 'hex'),
        Buffer.from('server'),
      ]);
      const runCommand = vi.fn((cmd, args) => {
        if (cmd === 'mvn' && args.includes('install')) {
          const repoArg = args.find((arg) =>
            arg.startsWith('-Dmaven.repo.local='),
          );
          const repoDir = repoArg.slice('-Dmaven.repo.local='.length);
          const jar = path.join(
            repoDir,
            'com',
            'alibaba',
            'qwencode-sdk',
            '0.1.0-alpha',
            'qwencode-sdk-0.1.0-alpha.jar',
          );
          fs.mkdirSync(path.dirname(jar), { recursive: true });
          fs.writeFileSync(jar, 'sdk');
        }
        if (cmd === 'mvn' && args.includes('package')) {
          fs.writeFileSync(
            path.join(
              repoRoot,
              'packages',
              'managed-agent-server',
              'server-local',
              'target',
              'qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
            ),
            jarBytes,
          );
        }
      });

      const env = makeEnv({
        JAVA_HOME: jdk21.home,
        MAVEN_ARGS: `-Dmaven.repo.local=${customRepo}`,
        JAVA_TOOL_OPTIONS: '-Dmanagement.endpoints.web.exposure.exclude=health',
        JDK_JAVA_OPTIONS: '-Dspring.main.lazy-initialization=true',
        _JAVA_OPTIONS: '-Xmx64m',
        QWEN_MANAGED_AGENT_TELEMETRY_ENABLED: 'true',
        QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED: 'true',
        SPRING_APPLICATION_JSON:
          '{"qwen.managed-agent.telemetry.enabled":true}',
        SPRING_PROFILES_ACTIVE: 'cloud',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
      });
      const runDryRun = () =>
        runManagedLocalDev(['--dry-run'], {
          repoRoot,
          env,
          homeDir,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
          runCommand,
          log: () => {},
          writeStdout: () => {},
        });
      await runDryRun();
      expect(runCommand).toHaveBeenCalledTimes(2);
      for (const [, args] of runCommand.mock.calls) {
        expect(args).toContain(`-Dmaven.repo.local=${customRepo}`);
        expect(args).toContain('clean');
      }
      expect(runCommand.mock.calls[1][1]).toContain('-Pmanaged-local-aot');
      const serverBuildEnv = runCommand.mock.calls[1][2].env;
      expect(
        serverBuildEnv.QWEN_MANAGED_AGENT_TELEMETRY_ENABLED,
      ).toBeUndefined();
      expect(
        serverBuildEnv.QWEN_MANAGED_AGENT_TELEMETRY_METRICS_EXPORT_ENABLED,
      ).toBeUndefined();
      expect(serverBuildEnv.SPRING_APPLICATION_JSON).toBeUndefined();
      expect(serverBuildEnv.SPRING_PROFILES_ACTIVE).toBeUndefined();
      expect(serverBuildEnv.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(serverBuildEnv.JAVA_TOOL_OPTIONS).toBeUndefined();
      expect(serverBuildEnv.JDK_JAVA_OPTIONS).toBeUndefined();
      expect(serverBuildEnv._JAVA_OPTIONS).toBeUndefined();

      runCommand.mockClear();
      await runDryRun();
      expect(runCommand).not.toHaveBeenCalled();

      const overrideRepo = path.join(homeDir, 'override-m2');
      env.QWEN_MANAGED_MAVEN_REPO_LOCAL = '~/override-m2';
      runCommand.mockClear();
      await runDryRun();
      expect(runCommand).toHaveBeenCalledTimes(2);
      for (const [, args] of runCommand.mock.calls) {
        expect(args).toContain(`-Dmaven.repo.local=${overrideRepo}`);
      }
      const sdkStamp = JSON.parse(
        fs.readFileSync(
          path.join(
            repoRoot,
            '.qwen',
            'managed-local-dev',
            'sdk-java-stamp.json',
          ),
          'utf8',
        ),
      );
      expect(sdkStamp.m2RepoDir).toBe(overrideRepo);
      expect(
        fs.existsSync(
          path.join(
            overrideRepo,
            'com',
            'alibaba',
            'qwencode-sdk',
            '0.1.0-alpha',
            'qwencode-sdk-0.1.0-alpha.jar',
          ),
        ),
      ).toBe(true);

      runCommand.mockClear();
      await runDryRun();
      expect(runCommand).not.toHaveBeenCalled();
    });

    it('ignores empty PATH segments in collectJavaCandidateHomes so cwd/java is never probed', () => {
      const homeDir = path.join(root, 'home');
      const goodJdk = createFakeJdk(root, 'good-jdk-21', '21');
      const plantedJdk = createFakeJdk(root, 'planted-jdk', '17');
      const origCwd = process.cwd();
      process.chdir(path.join(plantedJdk.home, 'bin'));
      try {
        const candidates = collectJavaCandidateHomes({
          env: makeEnv({ PATH: `:${path.dirname(goodJdk.javaBin)}` }),
          homeDir,
          platform: 'linux',
        });
        expect(candidates.map((c) => c.javaHome)).toContain(goodJdk.home);
        expect(candidates.map((c) => c.javaHome)).not.toContain(
          plantedJdk.home,
        );
      } finally {
        process.chdir(origCwd);
      }
    });

    it('honors CLI_VERSION when staging the manifest so spawned CLI version matches (R1-9 / F6)', async () => {
      const repoRoot = path.join(root, 'repo');
      const homeDir = path.join(root, 'home');
      const jdk21 = createFakeJdk(root, 'jdk-21', '21');
      fs.mkdirSync(path.join(repoRoot, 'packages', 'sdk-java', 'qwencode'), {
        recursive: true,
      });
      fs.mkdirSync(
        path.join(
          repoRoot,
          'packages',
          'managed-agent-server',
          'server-local',
          'target',
        ),
        { recursive: true },
      );
      fs.mkdirSync(path.join(repoRoot, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ version: '0.29.10' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'sdk-java', 'qwencode', 'pom.xml'),
        '<project><version>0.1.0-alpha</version></project>',
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'managed-agent-server', 'pom.xml'),
        '<project><version>0.1.0-alpha</version></project>',
      );
      fs.writeFileSync(
        path.join(
          repoRoot,
          'packages',
          'managed-agent-server',
          'server-local',
          'target',
          'qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
        ),
        Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('jar')]),
      );
      fs.writeFileSync(path.join(repoRoot, 'dist', 'cli.js'), 'ok');

      let stdout = '';
      await runManagedLocalDev(
        ['--skip-java-build', '--skip-js-build', '--dry-run'],
        {
          repoRoot,
          env: makeEnv({ JAVA_HOME: jdk21.home, CLI_VERSION: '9.9.9' }),
          homeDir,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
          log: () => {},
          writeStdout: (c) => (stdout += c),
        },
      );
      const plan = JSON.parse(stdout);
      expect(plan.cliVersion).toBe('9.9.9');
      const manifest = JSON.parse(
        fs.readFileSync(path.join(plan.runtimeDir, 'manifest.json'), 'utf8'),
      );
      expect(manifest.cliVersion).toBe('9.9.9');

      await expect(
        runManagedLocalDev(
          ['--skip-java-build', '--skip-js-build', '--dry-run'],
          {
            repoRoot,
            env: makeEnv({ JAVA_HOME: jdk21.home, CLI_VERSION: '../escape' }),
            homeDir,
            platform: 'linux',
            arch: 'x64',
            nodeVersion: '22.23.4',
            isBun: false,
            log: () => {},
            writeStdout: () => {},
          },
        ),
      ).rejects.toThrow(/Invalid CLI version/);
    });

    it('rejects asynchronously from runManagedLocalDev and prints clean prefixed CLI errors without stack frames (R1-11 / F5)', async () => {
      await expect(
        runManagedLocalDev(['--java-home'], {
          env: makeEnv(),
          homeDir: root,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
        }),
      ).rejects.toThrow(/--java-home requires/);

      const cli = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--java-home',
          path.join(root, 'nonexistent'),
          '--dry-run',
        ],
        { encoding: 'utf8', env: makeEnv() },
      );
      expect(cli.status).toBe(1);
      expect(cli.stderr).toMatch(/^\[dev:managed-local\] Error: /);
      expect(cli.stderr).not.toMatch(/\n\s+at /);
    });

    it('triggers JS rebuild when editing a bundled packages/serve source file (R1-4)', () => {
      const repoRoot = path.join(root, 'repo-serve');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      fs.mkdirSync(path.join(repoRoot, 'packages', 'cli', 'src'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(repoRoot, 'packages', 'serve', 'src', 'support'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'cli', 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '0.30.0',
          dependencies: { '@qwen-code/serve': 'workspace:*' },
        }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'serve', 'package.json'),
        JSON.stringify({ name: '@qwen-code/serve', version: '0.30.0' }),
      );
      createWebShell(repoRoot);
      fs.writeFileSync(cliEntry, 'cli');
      const base = Date.now();
      const t1 = new Date(base + 10_000);
      fs.utimesSync(cliEntry, t1, t1);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      const serveFile = path.join(
        repoRoot,
        'packages',
        'serve',
        'src',
        'support',
        'x.ts',
      );
      fs.writeFileSync(serveFile, 'export const x = 1;');
      const t2 = new Date(base + 20_000);
      fs.utimesSync(serveFile, t2, t2);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);

      // Non-Maven scripts under packages/managed-agent-server/distribution must not trigger Maven server rebuilds
      const serverDir = path.join(repoRoot, 'packages', 'managed-agent-server');
      const serverJar = path.join(
        serverDir,
        'server-local',
        'target',
        'qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
      );
      fs.mkdirSync(path.dirname(serverJar), { recursive: true });
      fs.writeFileSync(serverJar, 'jar');
      fs.utimesSync(serverJar, t1, t1);
      const distFile = path.join(
        serverDir,
        'distribution',
        'bin',
        'managed-upgrade-runner.mjs',
      );
      fs.mkdirSync(path.dirname(distFile), { recursive: true });
      fs.writeFileSync(distFile, 'export {};');
      fs.utimesSync(distFile, t2, t2);
      expect(
        needsServerBuild({ repoRoot, serverDir, serverJar, sdkRebuilt: false })
          .rebuild,
      ).toBe(false);
    });

    it.each([false, true])(
      'rebuilds once after deleting a nested user doc (launcher stamp: %s)',
      (withStamp) => {
        const cliEntry = path.join(root, 'dist', 'cli.js');
        const launcher = { repoRoot: root, cliEntry };
        const docs = path.join(root, 'docs', 'users');
        const nested = path.join(docs, 'guides');
        const guide = path.join(nested, 'intro.md');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(guide, '# Intro');
        createWebShell(root);
        fs.writeFileSync(cliEntry, 'cli');
        const before = new Date(Date.now() - 60_000);
        for (const file of [guide, nested, docs, cliEntry]) {
          fs.utimesSync(file, before, before);
        }
        if (withStamp) recordJsBuildStamp(launcher);
        expect(needsJsBuild(launcher).rebuild).toBe(false);

        fs.unlinkSync(guide);
        expect(needsJsBuild(launcher).rebuild).toBe(true);

        recordJsBuildStamp(launcher);
        expect(needsJsBuild(launcher).rebuild).toBe(false);
      },
    );

    it('reuses the source mtime sampled by needsJsBuild without rescanning', async () => {
      const repoRoot = path.join(root, 'repo-source-mtime');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      const sourceFile = path.join(
        repoRoot,
        'packages',
        'cli',
        'src',
        'index.ts',
      );
      const serverJar = path.join(
        repoRoot,
        'packages',
        'managed-agent-server',
        'server-local',
        'target',
        'qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
      );
      fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
      fs.mkdirSync(path.dirname(serverJar), { recursive: true });
      fs.mkdirSync(path.join(repoRoot, 'packages', 'sdk-java', 'qwencode'), {
        recursive: true,
      });
      createWebShell(repoRoot);
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'cli', 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'sdk-java', 'qwencode', 'pom.xml'),
        '<project><version>0.1.0-alpha</version></project>',
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'managed-agent-server', 'pom.xml'),
        '<project><version>0.1.0-alpha</version></project>',
      );
      fs.writeFileSync(cliEntry, 'cli');
      fs.writeFileSync(serverJar, 'jar');
      fs.writeFileSync(sourceFile, 'export const x = 1;\n');
      const early = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 10_000);
      fs.utimesSync(cliEntry, early, early);
      fs.utimesSync(sourceFile, future, future);

      const statCalls = [];
      const origStatSync = fs.statSync;
      const statSpy = vi
        .spyOn(fs, 'statSync')
        .mockImplementation((target, ...rest) => {
          statCalls.push(String(target));
          return origStatSync.call(fs, target, ...rest);
        });
      try {
        const runCommand = vi.fn();
        const result = await runManagedLocalDev(
          ['--skip-java-build', '--dry-run', '--port', '0'],
          {
            repoRoot,
            env: makeEnv(),
            homeDir: path.join(root, 'user-home'),
            platform: 'linux',
            arch: 'x64',
            nodeVersion: '22.23.4',
            isBun: false,
            runCommand,
            resolveJava: () => ({
              javaHome: path.join(root, 'fake-jdk'),
              javaBin: path.join(root, 'fake-jdk', 'bin', 'java'),
              source: 'test',
            }),
            stageRuntime: () => ({
              manifest: { serverSha256: 'a'.repeat(64) },
              runtimeDir: path.join(root, 'runtime'),
              reused: true,
            }),
            log: () => {},
            writeStdout: () => {},
          },
        );
        expect(result.exitCode).toBe(0);
        expect(runCommand).toHaveBeenCalledTimes(1);
        expect(statCalls.filter((p) => p === sourceFile)).toHaveLength(1);
      } finally {
        statSpy.mockRestore();
      }
    });

    it('invalidates bundled docs when the entire source directory disappears', () => {
      const cliEntry = path.join(root, 'dist', 'cli.js');
      const launcher = { repoRoot: root, cliEntry };
      const bundled = path.join(root, 'dist', 'bundled', 'qc-helper', 'docs');
      fs.mkdirSync(bundled, { recursive: true });
      fs.writeFileSync(path.join(bundled, 'intro.md'), '# Intro');
      createWebShell(root);
      fs.writeFileSync(cliEntry, 'cli');
      expect(needsJsBuild(launcher).rebuild).toBe(true);

      fs.unlinkSync(path.join(bundled, 'intro.md'));
      expect(needsJsBuild(launcher).rebuild).toBe(false);
    });

    it('watches OpenAPI spec, shared global build inputs, and bundle extras for delegated JS rebuilds', () => {
      expect(readMavenProjectVersion).toBe(sharedReadMavenProjectVersion);
      const repoRoot = path.join(root, 'repo-openapi-watch');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      fs.mkdirSync(path.join(repoRoot, 'packages', 'cli', 'src'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'cli', 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
      );
      createWebShell(repoRoot);
      fs.writeFileSync(cliEntry, 'cli');

      const watchPaths = collectCliSourceWatchPaths(repoRoot).map((p) =>
        path.resolve(p),
      );
      for (const rel of [
        ...GLOBAL_BUILD_INPUT_PATHS,
        OPENAPI_SPEC_RELATIVE_PATH,
        'scripts/esbuild-shims.js',
        'scripts/copy_bundle_assets.js',
        'scripts/ci/ephemeral-runner/fleet.mjs',
        'scripts/ci/ephemeral-runner/manager.mjs',
        'integrations/external-context/src',
        'docs/users',
      ]) {
        expect(watchPaths, rel).toContain(path.resolve(repoRoot, rel));
      }

      const base = Date.now();
      const setMtime = (target, offsetMs) => {
        const t = new Date(base + offsetMs);
        fs.utimesSync(target, t, t);
      };
      setMtime(cliEntry, 10_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      const buildInfo = path.join(
        repoRoot,
        'packages/cli/tsconfig.tsbuildinfo',
      );
      fs.writeFileSync(buildInfo, '{}');
      setMtime(buildInfo, 15_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      const probes = [
        [OPENAPI_SPEC_RELATIVE_PATH, '{"openapi":"3.1.0"}', 20_000, 30_000],
        ['pnpm-lock.yaml', 'lockfileVersion: 9', 40_000, 50_000],
        [
          'integrations/external-context/src/index.ts',
          'export const ctx = 1;',
          60_000,
          70_000,
        ],
        ['docs/users/guide.md', '# guide', 80_000, 90_000],
        ['scripts/esbuild-shims.js', '// shim', 100_000, 110_000],
        ['scripts/ci/ephemeral-runner/fleet.mjs', '// fleet', 120_000, 130_000],
        [
          'scripts/ci/ephemeral-runner/manager.mjs',
          '// manager',
          140_000,
          150_000,
        ],
      ];
      for (const [rel, content, editOffset, rebuildOffset] of probes) {
        const full = path.join(repoRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
        setMtime(full, editOffset);
        expect(needsJsBuild({ repoRoot, cliEntry }).rebuild, rel).toBe(true);
        fs.writeFileSync(cliEntry, `cli-${rel}`);
        setMtime(cliEntry, rebuildOffset);
        expect(needsJsBuild({ repoRoot, cliEntry }).rebuild, rel).toBe(false);
      }
      const output = path.join(repoRoot, 'dist', 'ephemeral-runner');
      fs.mkdirSync(output, { recursive: true });
      for (const file of ['fleet.mjs', 'manager.mjs']) {
        const rel = 'scripts/ci/ephemeral-runner/' + file;
        const source = path.join(repoRoot, rel);
        fs.copyFileSync(source, path.join(output, file));
        fs.renameSync(source, source + '.old');
        expect(needsJsBuild({ repoRoot, cliEntry })).toEqual({
          rebuild: true,
          reason: 'removed ' + rel,
        });
        fs.renameSync(source + '.old', source);
      }
    });
  },
);
