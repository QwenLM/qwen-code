/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectCliSourceWatchPaths,
  collectJavaCandidateHomes,
  needsJsBuild,
  needsSdkInstall,
  needsServerBuild,
  parseDevLauncherArgs,
  parseJavaSpecVersion,
  probeJavaHome,
  readConfiguredManagedJavaHome,
  readMavenProjectVersion,
  recordJsBuildStamp,
  resolveJava21Home,
  runManagedLocalDev,
  stageManagedRuntime,
  stripJsonComments,
} from '../managed-local-dev.mjs';

describe.skipIf(process.platform === 'win32')(
  'managed-local-dev launcher',
  () => {
    let root;

    beforeEach(() => {
      root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'managed-local-dev-test-')),
      );
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    function createWebShell(repoRoot) {
      const dir = path.join(repoRoot, 'dist', 'web-shell');
      fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), '<html/>');
    }

    function createFakeJdk(
      parentDir,
      name,
      major = '21',
      { releaseVersion } = {},
    ) {
      const home = path.join(parentDir, name);
      const javaBin = path.join(home, 'bin', 'java');
      fs.mkdirSync(path.dirname(javaBin), { recursive: true });
      fs.writeFileSync(
        javaBin,
        `#!/bin/sh\nprintf '%s\\n' '    java.specification.version = ${major}' >&2\n`,
        { mode: 0o755 },
      );
      if (releaseVersion !== undefined) {
        fs.writeFileSync(
          path.join(home, 'release'),
          `JAVA_VERSION="${releaseVersion}"\n`,
        );
      }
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

    it('parses launcher flags and forwards remaining args verbatim', () => {
      const parsed = parseDevLauncherArgs([
        '--java-home',
        '/opt/jdk-21',
        '--skip-java-build',
        '--port',
        '4180',
        '--managed-data-dir',
        '/tmp/data',
        '--open',
        '--',
        '--skip-js-build',
        '--help',
      ]);
      expect(parsed).toEqual({
        javaHome: '/opt/jdk-21',
        runtimeDir: undefined,
        skipJavaBuild: true,
        skipJsBuild: false,
        dryRun: false,
        help: false,
        passthroughArgs: [
          '--port',
          '4180',
          '--managed-data-dir',
          '/tmp/data',
          '--open',
          '--skip-js-build',
          '--help',
        ],
      });
      expect(
        parseDevLauncherArgs(['--prepare-only', '--runtime-dir=/tmp/rt']),
      ).toMatchObject({
        dryRun: true,
        runtimeDir: '/tmp/rt',
      });
      expect(() => parseDevLauncherArgs(['--java-home'])).toThrow(
        /--java-home requires/,
      );
      expect(() => parseDevLauncherArgs(['--runtime-dir='])).toThrow(
        /--runtime-dir requires/,
      );
    });

    it('strips JSONC comments without corrupting strings and parses java.specification.version', () => {
      const jsonc = `\uFEFF{\n // comment\n "url": "https://example.com/a//b", /* block */\n "managed": { "javaHome": "~/opt/jdk-21" }\n}`;
      const parsed = JSON.parse(
        stripJsonComments(jsonc.replace(/^\uFEFF/, '')),
      );
      expect(parsed.url).toBe('https://example.com/a//b');
      expect(parsed.managed.javaHome).toBe('~/opt/jdk-21');
      expect(
        parseJavaSpecVersion(
          'Property settings:\n    java.specification.version = 21\n',
        ),
      ).toBe('21');
      expect(
        parseJavaSpecVersion('    java.specification.version = 27\n'),
      ).toBe('27');
      expect(parseJavaSpecVersion('no version line')).toBeUndefined();
    });

    it('reads managed.javaHome from operator scopes only with System > User > SystemDefaults precedence', () => {
      const homeDir = path.join(root, 'user-home');
      const qwenHome = path.join(root, 'qwen-home');
      const systemDir = path.join(root, 'system');
      fs.mkdirSync(qwenHome, { recursive: true });
      fs.mkdirSync(systemDir, { recursive: true });
      const env = makeEnv({ QWEN_HOME: qwenHome });

      fs.writeFileSync(
        env.QWEN_CODE_SYSTEM_DEFAULTS_PATH,
        JSON.stringify({ managed: { javaHome: '/defaults/jdk-21' } }),
      );
      expect(readConfiguredManagedJavaHome({ env, homeDir })).toMatchObject({
        javaHome: '/defaults/jdk-21',
        scope: 'systemDefaults',
      });

      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        `// user config\n{ "managed": { "javaHome": "~/opt/jdk-21" } }`,
      );
      expect(readConfiguredManagedJavaHome({ env, homeDir })).toMatchObject({
        javaHome: path.join(homeDir, 'opt', 'jdk-21'),
        scope: 'user',
      });

      fs.writeFileSync(
        env.QWEN_CODE_SYSTEM_SETTINGS_PATH,
        JSON.stringify({ managed: { javaHome: '/system/jdk-21' } }),
      );
      expect(readConfiguredManagedJavaHome({ env, homeDir })).toMatchObject({
        javaHome: '/system/jdk-21',
        scope: 'system',
      });
    });

    it('rejects non-string managed.javaHome and stops at higher-precedence empty overrides', () => {
      const homeDir = path.join(root, 'user-home');
      const qwenHome = path.join(root, 'qwen-home');
      const systemDir = path.join(root, 'system');
      fs.mkdirSync(qwenHome, { recursive: true });
      fs.mkdirSync(systemDir, { recursive: true });
      const env = makeEnv({ QWEN_HOME: qwenHome });
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: '/user/jdk-21' } }),
      );

      fs.writeFileSync(
        env.QWEN_CODE_SYSTEM_SETTINGS_PATH,
        JSON.stringify({ managed: { javaHome: '   ' } }),
      );
      expect(readConfiguredManagedJavaHome({ env, homeDir })).toBeUndefined();

      fs.writeFileSync(
        env.QWEN_CODE_SYSTEM_SETTINGS_PATH,
        JSON.stringify({ managed: { javaHome: 21 } }),
      );
      expect(() => readConfiguredManagedJavaHome({ env, homeDir })).toThrow(
        /must be a string path/,
      );
    });

    it('discovers ~/opt/jdk-21 automatically when JAVA_HOME and PATH point to JDK 27', () => {
      const homeDir = path.join(root, 'user-home');
      const optDir = path.join(homeDir, 'opt');
      const jdk27 = createFakeJdk(optDir, 'jdk-27+35', '27', {
        releaseVersion: '27',
      });
      const jdk21Old = createFakeJdk(optDir, 'jdk-21.0.1', '21', {
        releaseVersion: '21.0.1',
      });
      const jdk21New = createFakeJdk(optDir, 'jdk-21.0.9+10', '21', {
        releaseVersion: '21.0.9',
      });
      const env = makeEnv({
        JAVA_HOME: jdk27.home,
        PATH: path.dirname(jdk27.javaBin),
      });
      const logs = [];
      const resolved = resolveJava21Home({
        env,
        homeDir,
        platform: 'linux',
        log: (line) => logs.push(line),
      });
      expect(resolved.javaHome).toBe(jdk21New.home);
      expect(resolved.javaBin).toBe(jdk21New.javaBin);
      expect(resolved.source).toBe('discovered');
      expect(logs.some((line) => line.includes('Java 27'))).toBe(true);
      expect(jdk21Old.home).not.toBe(resolved.javaHome);
    });

    it('prefers managed.javaHome before scanning common multi-JDK directories', () => {
      const homeDir = path.join(root, 'user-home');
      const optDir = path.join(homeDir, 'opt');
      const jdk27 = createFakeJdk(optDir, 'jdk-27+35', '27', {
        releaseVersion: '27',
      });
      const scannedJdk21 = createFakeJdk(optDir, 'jdk-21.0.9+10', '21', {
        releaseVersion: '21.0.9',
      });
      const configuredJdk21 = createFakeJdk(root, 'custom-jdk-21', '21', {
        releaseVersion: '21.0.5',
      });
      const env = makeEnv({ PATH: path.dirname(jdk27.javaBin) });
      fs.mkdirSync(env.QWEN_HOME, { recursive: true });
      fs.writeFileSync(
        path.join(env.QWEN_HOME, 'settings.json'),
        JSON.stringify({ managed: { javaHome: configuredJdk21.home } }),
      );
      const resolved = resolveJava21Home({
        env,
        homeDir,
        platform: 'linux',
        log: () => {},
      });
      expect(resolved.javaHome).toBe(configuredJdk21.home);
      expect(resolved.source).toBe('managed.javaHome (user)');
      expect(scannedJdk21.home).not.toBe(resolved.javaHome);
    });

    it('fails fast when --java-home is invalid or not Java 21 without falling back', () => {
      const homeDir = path.join(root, 'user-home');
      const jdk27 = createFakeJdk(root, 'jdk-27', '27');
      const jdk21 = createFakeJdk(path.join(homeDir, 'opt'), 'jdk-21', '21', {
        releaseVersion: '21.0.9',
      });
      const env = makeEnv({ JAVA_HOME: jdk21.home });
      expect(() =>
        resolveJava21Home({
          cliJavaHome: jdk27.home,
          env,
          homeDir,
          platform: 'linux',
        }),
      ).toThrow(/--java-home .*Java 27 \(need 21\)/);
    });

    it('deduplicates canonical candidates and surfaces probed failures when no Java 21 exists', () => {
      const homeDir = path.join(root, 'user-home');
      const jdk27 = createFakeJdk(root, 'jdk-27', '27', {
        releaseVersion: '27',
      });
      const env = makeEnv({
        JAVA_HOME: jdk27.home,
        PATH: path.dirname(jdk27.javaBin),
      });
      const candidates = collectJavaCandidateHomes({
        env,
        homeDir,
        platform: 'linux',
      });
      expect(candidates.filter((c) => c.javaHome === jdk27.home)).toHaveLength(
        1,
      );
      expect(() =>
        resolveJava21Home({
          env,
          homeDir,
          platform: 'linux',
          collectCandidates: () =>
            candidates.filter((c) => c.javaHome === jdk27.home),
        }),
      ).toThrow(/Could not locate a local Java 21.*Java 27 \(need 21\)/);
      expect(probeJavaHome(path.join(root, 'missing')).ok).toBe(false);
    });

    it('extracts project version from pom.xml without matching <parent> version', () => {
      const pom = path.join(root, 'pom.xml');
      fs.writeFileSync(
        pom,
        `<project>
        <!-- <version>9.9.9</version> -->
        <parent>
          <groupId>org.springframework.boot</groupId>
          <artifactId>spring-boot-starter-parent</artifactId>
          <version>3.5.16</version>
        </parent>
        <groupId>com.alibaba</groupId>
        <artifactId>qwen-managed-agent-parent</artifactId>
        <version>0.1.0-alpha</version>
      </project>`,
      );
      expect(readMavenProjectVersion(pom)).toBe('0.1.0-alpha');
    });

    it('detects stale ~/.m2 SDK artifacts across worktrees and incremental server/JS staleness', () => {
      const repoRoot = path.join(root, 'repo');
      const sdkDir = path.join(repoRoot, 'packages', 'sdk-java', 'qwencode');
      const serverDir = path.join(repoRoot, 'packages', 'managed-agent-server');
      const m2RepoDir = path.join(root, 'm2');
      const stampPath = path.join(
        repoRoot,
        '.qwen',
        'managed-local-dev',
        'sdk-java-stamp.json',
      );
      fs.mkdirSync(path.join(sdkDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(sdkDir, 'pom.xml'), '<project/>');
      fs.writeFileSync(path.join(sdkDir, 'src', 'A.java'), 'class A {}');

      const m2Jar = path.join(
        m2RepoDir,
        'com',
        'alibaba',
        'qwencode-sdk',
        '0.1.0-alpha',
        'qwencode-sdk-0.1.0-alpha.jar',
      );
      fs.mkdirSync(path.dirname(m2Jar), { recursive: true });
      fs.writeFileSync(m2Jar, 'from-another-worktree');

      // Exists in ~/.m2, but no worktree stamp => must rebuild to avoid stale cross-worktree artifact.
      expect(
        needsSdkInstall({
          repoRoot,
          sdkDir,
          sdkVersion: '0.1.0-alpha',
          m2RepoDir,
          stampPath,
        }).rebuild,
      ).toBe(true);

      fs.mkdirSync(path.dirname(stampPath), { recursive: true });
      const srcMtime = Math.max(
        fs.statSync(path.join(sdkDir, 'pom.xml')).mtimeMs,
        fs.statSync(path.join(sdkDir, 'src', 'A.java')).mtimeMs,
      );
      fs.writeFileSync(
        stampPath,
        JSON.stringify({
          repoRoot,
          sdkVersion: '0.1.0-alpha',
          m2RepoDir,
          m2JarMtimeMs: fs.statSync(m2Jar).mtimeMs,
          newestSourceMtimeMs: srcMtime,
        }),
      );
      expect(
        needsSdkInstall({
          repoRoot,
          sdkDir,
          sdkVersion: '0.1.0-alpha',
          m2RepoDir,
          stampPath,
        }).rebuild,
      ).toBe(false);

      // Server jar check
      const serverJar = path.join(
        serverDir,
        'server',
        'target',
        'server-exec.jar',
      );
      fs.mkdirSync(path.join(serverDir, 'server', 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(serverDir, 'server', 'src', 'S.java'),
        'class S {}',
      );
      expect(
        needsServerBuild({ serverDir, serverJar, sdkRebuilt: false }).rebuild,
      ).toBe(true);
      fs.mkdirSync(path.dirname(serverJar), { recursive: true });
      fs.writeFileSync(serverJar, 'jar');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(serverJar, future, future);
      expect(
        needsServerBuild({ repoRoot, serverDir, serverJar, sdkRebuilt: false })
          .rebuild,
      ).toBe(false);
      expect(
        needsServerBuild({ repoRoot, serverDir, serverJar, sdkRebuilt: true })
          .rebuild,
      ).toBe(true);

      // Shared runtime contracts under packages/core/src/managed-runtime/contracts are bundled into the server JAR.
      const contractsDir = path.join(
        repoRoot,
        'packages',
        'core',
        'src',
        'managed-runtime',
        'contracts',
      );
      fs.mkdirSync(contractsDir, { recursive: true });
      const contractFile = path.join(contractsDir, 'schema.json');
      fs.writeFileSync(contractFile, '{}');
      const contractsFuture = new Date(Date.now() + 10_000);
      fs.utimesSync(contractFile, contractsFuture, contractsFuture);
      expect(
        needsServerBuild({ repoRoot, serverDir, serverJar, sdkRebuilt: false })
          .rebuild,
      ).toBe(true);

      // JS bundle check
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        '{"version":"0.30.0"}',
      );
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);
      createWebShell(repoRoot);
      fs.writeFileSync(cliEntry, 'cli');
      const cliFresh = new Date(Date.now() + 15_000);
      fs.utimesSync(cliEntry, cliFresh, cliFresh);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      // Modifying a test file or generated metadata under packages/cli/src must not trigger a JS rebuild.
      const cliSrc = path.join(repoRoot, 'packages', 'cli', 'src');
      fs.mkdirSync(path.join(cliSrc, 'generated'), { recursive: true });
      const testFile = path.join(cliSrc, 'example.test.ts');
      const generatedFile = path.join(cliSrc, 'generated', 'git-commit.ts');
      fs.writeFileSync(testFile, 'export {};');
      fs.writeFileSync(generatedFile, 'export const GIT_COMMIT_INFO = "";');
      const furtherFuture = new Date(Date.now() + 20_000);
      fs.utimesSync(testFile, furtherFuture, furtherFuture);
      fs.utimesSync(generatedFile, furtherFuture, furtherFuture);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      // Modifying a production source file must trigger a JS rebuild.
      const prodFile = path.join(cliSrc, 'example.ts');
      fs.writeFileSync(prodFile, 'export const x = 1;');
      fs.utimesSync(prodFile, furtherFuture, furtherFuture);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);
    });

    it('stages a matching managed-runtime payload via managed-local-package and reuses it until JAR changes', () => {
      const serverJar = path.join(root, 'server-exec.jar');
      const jarBytes = Buffer.concat([
        Buffer.from('504b0304', 'hex'),
        Buffer.from('jar-v1'),
      ]);
      fs.writeFileSync(serverJar, jarBytes);
      const runtimeDir = path.join(root, 'staged-runtime');
      const target = `${process.platform}-${process.arch}`;

      const first = stageManagedRuntime({
        serverJar,
        runtimeDir,
        version: '0.30.0',
        target,
      });
      expect(first.reused).toBe(false);
      expect(first.manifest).toMatchObject({
        schemaVersion: 1,
        cliVersion: '0.30.0',
        target,
        javaMajor: 21,
        javaSource: 'system',
        serverSha256: createHash('sha256').update(jarBytes).digest('hex'),
      });

      const second = stageManagedRuntime({
        serverJar,
        runtimeDir,
        version: '0.30.0',
        target,
      });
      expect(second.reused).toBe(true);

      const jarBytesV2 = Buffer.concat([
        Buffer.from('504b0304', 'hex'),
        Buffer.from('jar-v2'),
      ]);
      fs.writeFileSync(serverJar, jarBytesV2);
      const third = stageManagedRuntime({
        serverJar,
        runtimeDir,
        version: '0.30.0',
        target,
      });
      expect(third.reused).toBe(false);
      expect(third.manifest.serverSha256).toBe(
        createHash('sha256').update(jarBytesV2).digest('hex'),
      );

      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: root,
          version: '0.30.0',
          target,
          repoRoot: root,
          homeDir: path.join(root, 'home'),
        }),
      ).toThrow(/Refusing to stage managed-runtime into protected or ancestor/);

      const userDir = path.join(root, 'user-dir');
      fs.mkdirSync(userDir, { recursive: true });
      fs.writeFileSync(path.join(userDir, 'important.txt'), 'keep');
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: userDir,
          version: '0.30.0',
          target,
        }),
      ).toThrow(/Refusing to overwrite existing non-runtime directory/);
      expect(fs.readFileSync(path.join(userDir, 'important.txt'), 'utf8')).toBe(
        'keep',
      );

      const filePath = path.join(root, 'a-file');
      fs.writeFileSync(filePath, 'x');
      expect(() =>
        stageManagedRuntime({
          serverJar,
          runtimeDir: filePath,
          version: '0.30.0',
          target,
        }),
      ).toThrow(/Refusing to overwrite non-directory path/);
    });

    it('watches the CLI workspace dependency closure and root build configs for JS rebuilds', () => {
      const repoRoot = path.join(root, 'repo');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      fs.mkdirSync(path.join(repoRoot, 'packages', 'cli', 'src'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(repoRoot, 'packages', 'settings', 'src'), {
        recursive: true,
      });
      fs.mkdirSync(
        path.join(repoRoot, 'packages', 'vscode-ide-companion', 'src'),
        { recursive: true },
      );
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'cli', 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '0.30.0',
          dependencies: { '@qwen-code/settings': 'workspace:*' },
        }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'settings', 'package.json'),
        JSON.stringify({ name: '@qwen-code/settings', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'vscode-ide-companion', 'package.json'),
        JSON.stringify({
          name: '@qwen-code/vscode-ide-companion',
          version: '0.30.0',
        }),
      );
      createWebShell(repoRoot);
      fs.writeFileSync(cliEntry, 'cli');
      const base = Date.now();
      const setMtime = (filePath, offsetMs) => {
        const t = new Date(base + offsetMs);
        fs.utimesSync(filePath, t, t);
      };
      setMtime(cliEntry, 10_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      const watchPaths = collectCliSourceWatchPaths(repoRoot);
      expect(watchPaths).toContain(path.join(repoRoot, 'packages', 'settings'));
      expect(watchPaths).not.toContain(
        path.join(repoRoot, 'packages', 'vscode-ide-companion'),
      );

      // `--cli-only` extras that `--managed --no-java` does not build must not
      // keep `needsJsBuild` in a stale loop when edited.
      for (const extra of ['node-repl', 'channels/plugin-example']) {
        const extraDir = path.join(repoRoot, 'packages', ...extra.split('/'));
        fs.mkdirSync(path.join(extraDir, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(extraDir, 'package.json'),
          JSON.stringify({ name: `@qwen-code/${extra}`, version: '0.30.0' }),
        );
        const extraSrc = path.join(extraDir, 'src', 'index.ts');
        fs.writeFileSync(extraSrc, 'export {};');
        setMtime(extraSrc, 12_000);
        expect(collectCliSourceWatchPaths(repoRoot)).not.toContain(extraDir);
      }
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      const settingsSrc = path.join(
        repoRoot,
        'packages',
        'settings',
        'src',
        'config.ts',
      );
      fs.writeFileSync(settingsSrc, 'export {};');
      setMtime(settingsSrc, 20_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);

      fs.writeFileSync(cliEntry, 'cli');
      setMtime(cliEntry, 30_000);
      const unrelated = path.join(
        repoRoot,
        'packages',
        'vscode-ide-companion',
        'src',
        'x.ts',
      );
      fs.writeFileSync(unrelated, 'export {};');
      setMtime(unrelated, 25_000);
      const junitReport = path.join(repoRoot, 'packages', 'cli', 'junit.xml');
      fs.writeFileSync(junitReport, '<testsuite/>');
      setMtime(junitReport, 26_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(false);

      const esbuildConfig = path.join(repoRoot, 'esbuild.config.js');
      fs.writeFileSync(esbuildConfig, 'export {};');
      setMtime(esbuildConfig, 35_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);

      // Managed build recipe scripts are part of the delegated build closure.
      fs.writeFileSync(cliEntry, 'cli');
      setMtime(cliEntry, 36_000);
      const buildPackageScript = path.join(
        repoRoot,
        'scripts',
        'build_package.js',
      );
      fs.mkdirSync(path.dirname(buildPackageScript), { recursive: true });
      fs.writeFileSync(buildPackageScript, '// changed recipe');
      setMtime(buildPackageScript, 37_000);
      expect(
        collectCliSourceWatchPaths(repoRoot).some(
          (p) => path.resolve(p) === path.resolve(buildPackageScript),
        ),
      ).toBe(true);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);

      // Root manifest edits must still trigger the delegated build (which now
      // hashes the root manifest in its global input digest).
      fs.writeFileSync(cliEntry, 'cli');
      setMtime(cliEntry, 50_000);
      const rootManifest = path.join(repoRoot, 'package.json');
      fs.writeFileSync(
        rootManifest,
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.1' }),
      );
      setMtime(rootManifest, 55_000);
      expect(needsJsBuild({ repoRoot, cliEntry }).rebuild).toBe(true);
    });

    it('requires a complete Web Shell even when the runtime bundle matches the stamp', () => {
      const repoRoot = path.join(root, 'repo');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      const shell = path.join(repoRoot, 'packages', 'web-shell', 'dist');
      fs.mkdirSync(path.dirname(cliEntry), { recursive: true });
      fs.writeFileSync(cliEntry, 'cli');
      fs.mkdirSync(shell, { recursive: true });
      fs.writeFileSync(path.join(shell, 'transcript.js'), 'transcript');
      const check = () => needsJsBuild({ repoRoot, cliEntry }).rebuild;
      expect(check()).toBe(true);
      recordJsBuildStamp({ repoRoot, cliEntry });
      fs.writeFileSync(path.join(shell, 'index.html'), '<html/>');
      expect(check()).toBe(true);
      fs.mkdirSync(path.join(shell, 'assets'));
      expect(check()).toBe(false);
      fs.rmSync(path.join(shell, 'index.html'));
      expect(check()).toBe(true);
    });

    it('records a successful delegated-build baseline so content-identical touches converge', () => {
      const repoRoot = path.join(root, 'repo');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      const cliSrcDir = path.join(repoRoot, 'packages', 'cli', 'src');
      const sourceFile = path.join(cliSrcDir, 'index.ts');
      const stampPath = path.join(
        repoRoot,
        '.qwen',
        'managed-local-dev',
        'js-build-stamp.json',
      );
      fs.mkdirSync(cliSrcDir, { recursive: true });
      createWebShell(repoRoot);
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'cli', 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      const base = Date.now();
      const setMtime = (filePath, offsetMs) => {
        const t = new Date(base + offsetMs);
        fs.utimesSync(filePath, t, t);
      };
      fs.writeFileSync(cliEntry, 'cli');
      setMtime(cliEntry, 10_000);
      fs.writeFileSync(sourceFile, 'export const x = 1;\n');
      setMtime(sourceFile, 20_000);

      // Source is newer than cli.js initially.
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        true,
      );
      // Simulate a successful delegated pass whose bundle was skipped because
      // the content digest was unchanged: cli.js mtime stays put, yet the
      // posted baseline must clear the trigger on the next launch.
      recordJsBuildStamp({ repoRoot, cliEntry, stampPath });
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        false,
      );

      // Re-saving identical content bumps mtime again; it must converge after
      // the next recorded pass instead of looping forever.
      fs.writeFileSync(sourceFile, 'export const x = 1;\n');
      setMtime(sourceFile, 40_000);
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        true,
      );
      recordJsBuildStamp({ repoRoot, cliEntry, stampPath });
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        false,
      );

      // A real content change still triggers a rebuild.
      fs.writeFileSync(sourceFile, 'export const x = 2;\n');
      setMtime(sourceFile, 60_000);
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        true,
      );
    });

    it('clamps explicit pre-build baselines and future-dated sources', () => {
      const repoRoot = path.join(root, 'repo');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      const sourceFile = path.join(
        repoRoot,
        'packages',
        'cli',
        'src',
        'index.ts',
      );
      const stampPath = path.join(
        repoRoot,
        '.qwen',
        'managed-local-dev',
        'js-build-stamp.json',
      );
      fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
      createWebShell(repoRoot);
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'cli', 'package.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.30.0' }),
      );
      fs.writeFileSync(cliEntry, 'cli');
      const now = Date.now();
      fs.writeFileSync(sourceFile, 'export const x = 1;\n');
      const past = new Date(now - 60_000);
      fs.utimesSync(sourceFile, past, past);

      // Source saved after the baseline was sampled must still rebuild.
      recordJsBuildStamp({
        repoRoot,
        cliEntry,
        stampPath,
        sourceMtimeMs: now - 120_000,
      });
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        true,
      );

      // A future-dated source must be clamped instead of pinning the baseline
      // ahead of later edits.
      fs.writeFileSync(sourceFile, 'export const x = 1;\n');
      const future = new Date(now + 365 * 24 * 60 * 60 * 1000);
      fs.utimesSync(sourceFile, future, future);
      recordJsBuildStamp({
        repoRoot,
        cliEntry,
        stampPath,
        sourceMtimeMs: future.getTime(),
      });
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        true,
      );
      fs.utimesSync(sourceFile, past, past);
      recordJsBuildStamp({ repoRoot, cliEntry, stampPath });
      expect(needsJsBuild({ repoRoot, cliEntry, stampPath }).rebuild).toBe(
        false,
      );
    });

    it('warns instead of aborting when the JS build stamp cannot be written', () => {
      const repoRoot = path.join(root, 'repo');
      const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
      const stampPath = path.join(
        repoRoot,
        '.qwen',
        'managed-local-dev',
        'js-build-stamp.json',
      );
      fs.mkdirSync(path.dirname(cliEntry), { recursive: true });
      fs.writeFileSync(cliEntry, 'cli');
      fs.mkdirSync(stampPath, { recursive: true });

      const warnings = [];
      expect(() =>
        recordJsBuildStamp({
          repoRoot,
          cliEntry,
          stampPath,
          log: (line) => warnings.push(line),
        }),
      ).not.toThrow();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/failed to write JS build stamp/);
    });

    it('orchestrates incremental builds, runtime staging, and launches serve --managed with passthrough flags', async () => {
      const repoRoot = path.join(root, 'repo');
      const homeDir = path.join(root, 'user-home');
      const jdk21 = createFakeJdk(
        path.join(homeDir, 'opt'),
        'jdk-21.0.9+10',
        '21',
        {
          releaseVersion: '21.0.9',
        },
      );
      fs.mkdirSync(
        path.join(repoRoot, 'packages', 'sdk-java', 'qwencode', 'src'),
        {
          recursive: true,
        },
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
      fs.writeFileSync(
        path.join(repoRoot, 'package.json'),
        JSON.stringify({ version: '0.30.0' }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'sdk-java', 'qwencode', 'pom.xml'),
        '<project><version>0.1.0-alpha</version></project>',
      );
      fs.writeFileSync(
        path.join(repoRoot, 'packages', 'managed-agent-server', 'pom.xml'),
        '<project><parent><version>3.5.16</version></parent><version>0.1.0-alpha</version></project>',
      );

      const jarBytes = Buffer.concat([
        Buffer.from('504b0304', 'hex'),
        Buffer.from('managed-server-jar'),
      ]);
      fs.mkdirSync(path.join(repoRoot, 'dist'));
      fs.writeFileSync(path.join(repoRoot, 'dist', 'cli.js'), 'runtime');
      const commands = [];
      const runCommand = vi.fn((cmd, args, opts) => {
        commands.push({ cmd, args, javaHome: opts.env.JAVA_HOME });
        if (cmd === 'mvn' && args.includes('install')) {
          const m2Jar = path.join(
            homeDir,
            '.m2',
            'repository',
            'com',
            'alibaba',
            'qwencode-sdk',
            '0.1.0-alpha',
            'qwencode-sdk-0.1.0-alpha.jar',
          );
          fs.mkdirSync(path.dirname(m2Jar), { recursive: true });
          fs.writeFileSync(m2Jar, 'sdk');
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
        if (cmd === 'npm' && args.includes('--managed')) {
          createWebShell(repoRoot);
          fs.writeFileSync(
            path.join(repoRoot, 'dist', 'cli.js'),
            'console.log("ok")',
          );
        }
      });

      const spawned = [];
      const spawnServer = vi.fn((cmd, args, opts) => {
        spawned.push({ cmd, args, env: opts.env });
        const child = new EventEmitter();
        child.killed = false;
        child.kill = vi.fn();
        queueMicrotask(() => child.emit('exit', 0, null));
        return child;
      });

      const devStateDir = path.join(repoRoot, '.qwen', 'managed-local-dev');
      fs.mkdirSync(path.join(devStateDir, 'sdk-java-stamp.json'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(devStateDir, 'js-build-stamp.json'), {
        recursive: true,
      });
      const stampLogs = [];
      const env = makeEnv();
      const res = await runManagedLocalDev(
        ['--port', '4180', '--managed-data-dir', '/tmp/managed-dev', '--open'],
        {
          repoRoot,
          env,
          homeDir,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
          runCommand,
          spawnServer,
          log: (line) => stampLogs.push(line),
          writeStdout: () => {},
        },
      );

      expect(res.exitCode).toBe(0);
      expect(
        stampLogs.filter((line) =>
          line.includes('failed to write SDK build stamp'),
        ),
      ).toHaveLength(1);
      expect(
        stampLogs.filter((line) =>
          line.includes('failed to write JS build stamp'),
        ),
      ).toHaveLength(1);
      expect(
        commands.map((c) => `${c.cmd} ${c.args[c.args.length - 1]}`),
      ).toEqual([
        'mvn -Dmaven.javadoc.skip=true',
        'mvn -Dspotbugs.skip=true',
        'npm --no-java',
      ]);
      expect(commands[2].args).toEqual([
        'run',
        'build',
        '--',
        '--managed',
        '--no-java',
      ]);
      expect(commands[1].args).toEqual(
        expect.arrayContaining(['-pl', 'server-local', '-am']),
      );
      expect(commands.every((c) => c.javaHome === jdk21.home)).toBe(true);
      expect(spawned).toHaveLength(1);
      expect(spawned[0].args.slice(1)).toEqual([
        'serve',
        '--managed',
        '--port',
        '4180',
        '--managed-data-dir',
        '/tmp/managed-dev',
        '--open',
      ]);
      expect(spawned[0].env.JAVA_HOME).toBe(jdk21.home);
      expect(spawned[0].env.QWEN_MANAGED_LOCAL_RUNTIME_DIR).toBe(
        path.join(
          repoRoot,
          '.qwen',
          'managed-local-dev',
          'managed-runtime',
          '0.30.0',
          'linux-x64',
        ),
      );

      // Second run with --dry-run and --skip-java-build --skip-js-build should execute no commands and no spawn.
      runCommand.mockClear();
      spawnServer.mockClear();
      let stdout = '';
      const dryRes = await runManagedLocalDev(
        ['--skip-java-build', '--skip-js-build', '--dry-run', '--port', '4181'],
        {
          repoRoot,
          env,
          homeDir,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
          runCommand,
          spawnServer,
          log: () => {},
          writeStdout: (chunk) => {
            stdout += chunk;
          },
        },
      );
      expect(dryRes.exitCode).toBe(0);
      expect(dryRes.dryRun).toBe(true);
      expect(runCommand).not.toHaveBeenCalled();
      expect(spawnServer).not.toHaveBeenCalled();
      const plan = JSON.parse(stdout);
      expect(plan).toMatchObject({
        cliVersion: '0.30.0',
        target: 'linux-x64',
        javaHome: jdk21.home,
        serverSha256: createHash('sha256').update(jarBytes).digest('hex'),
      });
      expect(plan.command.slice(-4)).toEqual([
        'serve',
        '--managed',
        '--port',
        '4181',
      ]);

      const secretArgs = [
        '--managed-db-password',
        'split-db-secret',
        '--managed-db-password=inline-db-secret',
        '--token',
        'split-token-secret',
        '--token=inline-token-secret',
      ];
      const redactedArgs = [
        '--managed-db-password',
        '[REDACTED]',
        '--managed-db-password=[REDACTED]',
        '--token',
        '[REDACTED]',
        '--token=[REDACTED]',
      ];
      let secretStdout = '';
      await runManagedLocalDev(
        ['--skip-java-build', '--skip-js-build', '--dry-run', ...secretArgs],
        {
          repoRoot,
          env,
          homeDir,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
          runCommand,
          spawnServer,
          log: () => {},
          writeStdout: (chunk) => {
            secretStdout += chunk;
          },
        },
      );
      expect(secretStdout).not.toMatch(/split-|inline-/u);
      expect(JSON.parse(secretStdout).command.slice(-6)).toEqual(redactedArgs);

      const logs = [];
      await runManagedLocalDev(
        ['--skip-java-build', '--skip-js-build', ...secretArgs],
        {
          repoRoot,
          env,
          homeDir,
          platform: 'linux',
          arch: 'x64',
          nodeVersion: '22.23.4',
          isBun: false,
          runCommand,
          spawnServer,
          log: (line) => logs.push(line),
          writeStdout: () => {},
        },
      );
      const startLine = logs.find((line) => line.includes('Starting:'));
      expect(startLine).toContain(redactedArgs.join(' '));
      expect(logs.join('\n')).not.toMatch(/split-|inline-/u);
      expect(spawned.at(-1).args.slice(-6)).toEqual(secretArgs);
    });
  },
);
