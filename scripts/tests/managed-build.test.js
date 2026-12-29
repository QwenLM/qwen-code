/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeInputsDigest,
  isMavenVersionSupported,
  parseJavaMajorVersion,
  parseManagedBuildArgs,
  parseMavenProjectVersion,
  parseMavenVersion,
  resolveCoreDistImports,
  runManagedBuild,
  scrubManagedMavenEnv,
  verifyJavaToolchain,
  withHeapLimit,
} from '../managed-build.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const FAKE_JAR_BYTES = Buffer.from('504b03040000fakejar', 'hex');

function writeText(root, relPath, content = 'x') {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function writeBytes(root, relPath, content) {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function createFixtureRepo(root) {
  writeText(
    root,
    'package.json',
    JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
  );
  writeText(
    root,
    'packages/core/package.json',
    JSON.stringify({
      name: '@qwen-code/qwen-code-core',
      exports: {
        './shellResult': {
          types: './dist/src/utils/shell-result.d.ts',
          import: './dist/src/utils/shell-result.js',
        },
        './*': './dist/src/*',
      },
    }),
  );
  writeText(
    root,
    'packages/core/src/managed-runtime/session.ts',
    'export const session = 1;\n',
  );
  writeText(
    root,
    'packages/core/src/managed-runtime/contracts/v1.json',
    '{"version":1}\n',
  );
  writeText(
    root,
    'packages/core/src/managed-runtime/managed-permission-rules.ts',
    'export const parseManagedPermissionRules = () => [];\n',
  );
  writeText(
    root,
    'packages/core/src/utils/shell-result.ts',
    'export const isShellResultDisplay = () => false;\n',
  );
  writeText(root, 'packages/settings/src/index.ts', 'export const cfg = 1;\n');
  writeText(
    root,
    'packages/serve/src/managed-local-serve.ts',
    'export const serve = 1;\n',
  );
  writeText(root, 'packages/cli/src/cli.ts', 'export const cli = 1;\n');
  writeText(root, 'packages/browser-use/src/index.ts', 'export {};\n');
  writeText(root, 'integrations/generated-ui/src/index.ts', 'export {};\n');
  writeText(root, 'packages/acp-protocol/src/index.ts', 'export {};\n');
  writeText(root, 'packages/acp-bridge/src/index.ts', 'export {};\n');
  writeText(
    root,
    'packages/sdk-protocol/src/index.ts',
    "import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';\nexport { isShellResultDisplay };\n",
  );
  writeText(
    root,
    'packages/sdk-typescript/src/daemon/shellResult.ts',
    "import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';\nexport { isShellResultDisplay };\n",
  );
  writeText(
    root,
    'packages/web-shell/client/components/managed/rules.ts',
    "import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';\nexport { parseManagedPermissionRules };\n",
  );
  writeText(
    root,
    'packages/web-templates/src/index.ts',
    'export const template = 1;\n',
  );
  writeText(
    root,
    'packages/worker-gateway/src/cli.ts',
    'export const gateway = 1;\n',
  );
  writeText(
    root,
    'packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-v1.yaml',
    'openapi: 3.1.0\ninfo:\n  title: test\n  version: 1.0.0\n',
  );
  writeText(
    root,
    'packages/sdk-java/qwencode/pom.xml',
    '<project><groupId>com.alibaba</groupId><artifactId>qwencode-sdk</artifactId><packaging>jar</packaging><version>0.1.0-alpha</version></project>',
  );
  writeText(
    root,
    'packages/sdk-java/qwencode/src/main/java/Sdk.java',
    'class Sdk {}\n',
  );
  writeText(
    root,
    'packages/managed-agent-server/pom.xml',
    '<project><groupId>com.alibaba</groupId><artifactId>qwen-managed-agent-parent</artifactId><version>0.1.0-alpha</version></project>',
  );
  writeText(
    root,
    'packages/managed-agent-server/server/src/main/java/App.java',
    'class App {}\n',
  );
  writeText(
    root,
    'packages/managed-agent-server/server-local/pom.xml',
    '<project><artifactId>qwen-managed-agent-server-local</artifactId></project>',
  );
  writeText(
    root,
    'packages/managed-agent-server/verification/src/test/java/It.java',
    'class It {}\n',
  );
}

function createFakeCommandRunner(root, m2Repo) {
  const calls = [];
  const runCommand = (command, args, options = {}) => {
    calls.push({ command, args, env: options.env });
    if (command === '/fake/java') {
      return {
        status: 0,
        stdout: '',
        stderr: '    java.specification.version = 21\n',
      };
    }
    if (command === 'mvn' && args[0] === '-v') {
      return {
        status: 0,
        stdout:
          'Apache Maven 3.10.3\nJava version: 21.0.13, vendor: Homebrew\n',
        stderr: '',
      };
    }
    if (command === 'npm' && args.includes('generate:managed-agent-api')) {
      writeText(
        root,
        'packages/web-shell/client/generated/managed-agent-api.ts',
        'export interface paths {}\n',
      );
      return { status: 0 };
    }
    if (command === 'npm' && args.includes('bundle')) {
      writeText(root, 'dist/cli.js', '#!/usr/bin/env node\nconsole.log(1);\n');
      if (existsSync(path.join(root, 'packages/web-shell/dist/index.html'))) {
        writeText(root, 'dist/web-shell/index.html', '<html/>');
      }
      return { status: 0 };
    }
    if (command === 'npm' && args.includes('build:managed-host')) {
      writeText(root, 'packages/web-shell/dist-managed-host/index.js', 'host');
      return { status: 0 };
    }
    if (command === 'corepack') {
      const joined = args.join(' ');
      if (joined.includes('@qwen-code/browser-use')) {
        writeText(root, 'packages/browser-use/dist/index.js', 'export {};\n');
      }
      if (joined.includes('@qwen-code/generated-ui')) {
        writeText(root, 'integrations/generated-ui/dist/bundled-main.js', 'ui');
        writeText(root, 'integrations/generated-ui/dist/app.html', '<html/>');
        writeText(
          root,
          'integrations/generated-ui/dist/skills/generated-ui/SKILL.md',
          '# skill',
        );
        writeText(
          root,
          'integrations/generated-ui/dist/THIRD_PARTY_NOTICES.txt',
          'notices',
        );
      }
      if (joined.includes('@qwen-code/acp-protocol')) {
        writeText(root, 'packages/acp-protocol/dist/index.js', 'export {};\n');
      }
      if (joined.includes('@qwen-code/qwen-code-core')) {
        writeText(root, 'packages/core/dist/index.js', 'export {};\n');
        writeText(root, 'packages/core/dist/index.d.ts', 'export {};\n');
        writeText(root, 'packages/core/dist/.last_build', '');
        writeText(
          root,
          'packages/core/dist/src/utils/shell-result.js',
          'export const isShellResultDisplay = () => false;\n',
        );
        writeText(
          root,
          'packages/core/dist/src/utils/shell-result.d.ts',
          'export declare const isShellResultDisplay: () => boolean;\n',
        );
        writeText(
          root,
          'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
          readFileSync(
            path.join(
              root,
              'packages/core/src/managed-runtime/managed-permission-rules.ts',
            ),
            'utf8',
          ),
        );
        writeText(
          root,
          'packages/core/dist/src/managed-runtime/managed-permission-rules.d.ts',
          'export declare const parseManagedPermissionRules: () => unknown[];\n',
        );
      }
      if (joined.includes('@qwen-code/settings')) {
        writeText(root, 'packages/settings/dist/.last_build', '');
      }
      if (joined.includes('@qwen-code/acp-bridge')) {
        writeText(
          root,
          'packages/acp-bridge/dist/index.js',
          'export const bridge = 1;\n',
        );
        writeText(
          root,
          'packages/acp-bridge/dist/index.d.ts',
          'export declare const bridge: number;\n',
        );
        writeText(root, 'packages/acp-bridge/dist/.last_build', '');
      }
      if (joined.includes('@qwen-code/sdk-protocol')) {
        writeText(
          root,
          'packages/sdk-protocol/dist/sdk-protocol/src/index.js',
          'export {};\n',
        );
        writeText(
          root,
          'packages/sdk-protocol/dist/sdk-protocol/src/index.d.ts',
          'export {};\n',
        );
      }
      if (
        joined.includes('@qwen-code/sdk') &&
        !joined.includes('sdk-protocol')
      ) {
        writeText(root, 'packages/sdk-typescript/dist/index.mjs', 'sdk');
        writeText(root, 'packages/sdk-typescript/dist/daemon/index.js', 'sdk');
        writeText(
          root,
          'packages/sdk-typescript/dist/daemon/transcript.js',
          'sdk',
        );
      }
      if (
        joined.includes('@qwen-code/web-shell') &&
        joined.includes('transcript')
      ) {
        writeText(root, 'packages/web-shell/dist/transcript.js', 'transcript');
      } else if (joined.includes('@qwen-code/web-shell')) {
        writeText(root, 'packages/web-shell/dist/index.html', '<html/>');
        writeText(root, 'packages/web-shell/dist/assets/app.js', 'app');
        writeText(root, 'packages/web-shell/dist/transcript.js', 'transcript');
        writeText(root, 'packages/web-shell/dist/index.js', 'lib');
      }
      if (joined.includes('@qwen-code/web-templates')) {
        writeText(root, 'packages/web-templates/dist/index.js', 'tpl');
        writeText(root, 'packages/web-templates/dist/index.d.ts', 'tpl');
        writeText(
          root,
          'packages/web-templates/tsconfig.tsbuildinfo',
          '{"version":"5.9"}',
        );
        writeText(
          root,
          'packages/web-templates/src/generated/insightTemplate.ts',
          'export const INSIGHT_JS = "";\n',
        );
        writeText(
          root,
          'packages/web-templates/src/generated/exportTranscriptDocumentTemplate.ts',
          'export const DOCUMENT_HTML_TEMPLATE = "";\n',
        );
        writeText(
          root,
          'packages/web-templates/src/insight/dist/main.js',
          'insight-bundle',
        );
        writeText(
          root,
          'packages/web-templates/src/export-html/dist/export-transcript-document.js',
          'export-bundle',
        );
      }
      if (joined.includes('@qwen-code/serve')) {
        writeText(root, 'packages/serve/dist/.last_build', '');
      }
      if (joined.includes('{./packages/cli}')) {
        writeText(root, 'packages/cli/dist/index.js', 'cli');
        writeText(root, 'packages/cli/dist/.last_build', '');
      }
      return { status: 0 };
    }
    if (command === 'mvn' && args.includes('install')) {
      writeBytes(
        m2Repo,
        'com/alibaba/qwencode-sdk/0.1.0-alpha/qwencode-sdk-0.1.0-alpha.jar',
        FAKE_JAR_BYTES,
      );
      return { status: 0 };
    }
    if (
      command === 'mvn' &&
      (args.includes('package') || args.includes('verify'))
    ) {
      const epoch1980 = new Date('1980-02-01T00:00:00Z');
      const serverJar = writeBytes(
        root,
        'packages/managed-agent-server/server/target/qwen-managed-agent-server-0.1.0-alpha-exec.jar',
        FAKE_JAR_BYTES,
      );
      const localJar = writeBytes(
        root,
        'packages/managed-agent-server/server-local/target/qwen-managed-agent-server-local-0.1.0-alpha-exec.jar',
        FAKE_JAR_BYTES,
      );
      utimesSync(serverJar, epoch1980, epoch1980);
      utimesSync(localJar, epoch1980, epoch1980);
      return { status: 0 };
    }
    return { status: 0 };
  };
  return { calls, runCommand };
}

describe('parseManagedBuildArgs', () => {
  it('returns null for default and legacy build flags', () => {
    expect(parseManagedBuildArgs([])).toBeNull();
    expect(parseManagedBuildArgs(['--cli-only'])).toBeNull();
    expect(parseManagedBuildArgs(['--preflight'])).toBeNull();
  });

  it('rejects modifiers passed without --managed', () => {
    expect(() => parseManagedBuildArgs(['--no-java'])).toThrow(
      /require --managed/,
    );
    expect(() => parseManagedBuildArgs(['--force'])).toThrow(
      /require --managed/,
    );
    expect(() =>
      parseManagedBuildArgs(['--managed-host', '--no-java']),
    ).toThrow(/Unsupported option/);
  });

  it('rejects conflicting and unknown flags', () => {
    expect(() => parseManagedBuildArgs(['--managed', '--cli-only'])).toThrow(
      /cannot be combined/,
    );
    expect(() =>
      parseManagedBuildArgs(['--managed-host', '--preflight']),
    ).toThrow(/cannot be combined/);
    expect(() => parseManagedBuildArgs(['--managed', '--typo'])).toThrow(
      /Unsupported option.*--typo/,
    );
  });

  it('parses valid flag combinations', () => {
    expect(
      parseManagedBuildArgs([
        '--managed',
        '--managed-host',
        '--no-java',
        '--no-web',
        '--no-bundle',
        '--force',
      ]),
    ).toEqual({
      managed: true,
      managedHost: true,
      noJava: true,
      noWeb: true,
      noBundle: true,
      verifyJava: false,
      force: true,
    });
    expect(parseManagedBuildArgs(['--managed-host', '--force'])).toEqual({
      managed: false,
      managedHost: true,
      noJava: false,
      noWeb: false,
      noBundle: false,
      verifyJava: false,
      force: true,
    });
  });
});

describe('version, env, and toolchain helpers', () => {
  it('parses the real Maven POM versions in this repository', () => {
    const sdkPom = readFileSync(
      path.join(repoRoot, 'packages/sdk-java/qwencode/pom.xml'),
      'utf8',
    );
    const serverPom = readFileSync(
      path.join(repoRoot, 'packages/managed-agent-server/pom.xml'),
      'utf8',
    );
    expect(parseMavenProjectVersion(sdkPom, 'qwencode-sdk')).toMatch(
      /^\d+\.\d+\.\d+/,
    );
    expect(
      parseMavenProjectVersion(serverPom, 'qwen-managed-agent-parent'),
    ).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('checks Java 21, Maven 3.8.9+, and Maven JVM major version accurately', () => {
    expect(parseJavaMajorVersion('    java.specification.version = 21\n')).toBe(
      21,
    );
    expect(parseJavaMajorVersion('java.version = 21.0.12')).toBeUndefined();

    expect(
      isMavenVersionSupported(parseMavenVersion('Apache Maven 3.8.8')),
    ).toBe(false);
    expect(
      isMavenVersionSupported(parseMavenVersion('Apache Maven 3.8.9')),
    ).toBe(true);
    expect(
      isMavenVersionSupported(parseMavenVersion('Apache Maven 3.10.3')),
    ).toBe(true);
    expect(
      isMavenVersionSupported(parseMavenVersion('Apache Maven 4.0.0')),
    ).toBe(true);

    expect(() => verifyJavaToolchain({ resolveJava: () => undefined })).toThrow(
      /--no-java/,
    );

    expect(() =>
      verifyJavaToolchain({
        resolveJava: () => '/fake/java',
        runCommand: () => ({
          status: 0,
          stdout: '',
          stderr: 'java.specification.version = 17\n',
        }),
      }),
    ).toThrow(/requires Java 21, but found Java 17/);

    expect(() =>
      verifyJavaToolchain({
        resolveJava: () => '/fake/java',
        runCommand: (cmd) =>
          cmd === '/fake/java'
            ? {
                status: 0,
                stdout: '',
                stderr: 'java.specification.version = 21\n',
              }
            : { status: 0, stdout: 'Apache Maven 3.8.6\n', stderr: '' },
      }),
    ).toThrow(/requires Maven 3\.8\.9\+, but found 3\.8\.6/);

    expect(() =>
      verifyJavaToolchain({
        resolveJava: () => '/fake/java',
        runCommand: (cmd) =>
          cmd === '/fake/java'
            ? {
                status: 0,
                stdout: '',
                stderr: 'java.specification.version = 21\n',
              }
            : {
                status: 0,
                stdout:
                  'Apache Maven 3.10.3\nJava version: 17.0.9, vendor: Eclipse\n',
                stderr: '',
              },
      }),
    ).toThrow(/Maven is using Java 17/);

    expect(
      verifyJavaToolchain({
        resolveJava: () => '/fake/java',
        runCommand: (cmd) =>
          cmd === '/fake/java'
            ? {
                status: 0,
                stdout: '',
                stderr: 'java.specification.version = 21\n',
              }
            : {
                status: 0,
                stdout:
                  'Apache Maven 3.10.3\nJava version: 21.0.13, vendor: Homebrew\n',
                stderr: '',
              },
      }),
    ).toEqual({ javaExe: '/fake/java', mavenVersion: '3.10.3' });
  });

  it('preserves existing NODE_OPTIONS flags and scrubs host Maven env vars', () => {
    expect(withHeapLimit({}, 4096)).toEqual({
      NODE_OPTIONS: '--max-old-space-size=4096',
    });
    expect(
      withHeapLimit({ NODE_OPTIONS: '--no-experimental-webstorage' }, 4096),
    ).toEqual({
      NODE_OPTIONS: '--no-experimental-webstorage --max-old-space-size=4096',
    });
    const preset = {
      NODE_OPTIONS: '--max-old-space-size=6144 --trace-warnings',
    };
    expect(withHeapLimit(preset, 4096)).toBe(preset);

    expect(
      scrubManagedMavenEnv({
        PATH: '/usr/bin',
        JAVA_HOME: '/jdk21',
        SPRING_PROFILES_ACTIVE: 'cloud',
        QWEN_MANAGED_AGENT_TELEMETRY_ENABLED: 'true',
        JAVA_TOOL_OPTIONS: '-Xmx64m',
        _JAVA_OPTIONS: '-Xmx64m',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
      }),
    ).toEqual({ PATH: '/usr/bin', JAVA_HOME: '/jdk21' });
  });
});

describe('computeInputsDigest and resolveCoreDistImports', () => {
  let tmp;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'managed-build-digest-'));
    createFixtureRepo(tmp);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('ignores nested dist dirs and tsbuildinfo/junit artifacts while traversing explicit dist roots', () => {
    const before = computeInputsDigest(tmp, ['packages/web-templates']);
    writeText(tmp, 'packages/web-templates/src/insight/dist/main.js', 'out');
    writeText(tmp, 'packages/web-templates/dist/index.js', 'out');
    writeText(tmp, 'packages/web-templates/tsconfig.tsbuildinfo', '{}');
    writeText(tmp, 'packages/web-templates/junit.xml', '<testsuite/>');
    const afterNestedDist = computeInputsDigest(tmp, [
      'packages/web-templates',
    ]);
    expect(afterNestedDist.digest).toBe(before.digest);

    writeText(tmp, 'packages/acp-bridge/dist/index.js', 'v1');
    const d1 = computeInputsDigest(tmp, ['packages/acp-bridge/dist']);
    writeText(tmp, 'packages/acp-bridge/dist/index.js', 'v2');
    const d2 = computeInputsDigest(tmp, ['packages/acp-bridge/dist']);
    expect(d2.digest).not.toBe(d1.digest);
  });

  it('resolves @qwen-code/qwen-code-core imports without matching comments', () => {
    writeText(tmp, 'packages/core/dist/index.js', 'root');
    writeText(tmp, 'packages/core/dist/src/utils/shell-result.js', 'js');
    writeText(tmp, 'packages/core/dist/src/utils/shell-result.d.ts', 'dts');
    writeText(
      tmp,
      'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
      'js',
    );
    writeText(
      tmp,
      'packages/core/dist/src/managed-runtime/managed-permission-rules.d.ts',
      'dts',
    );
    writeText(
      tmp,
      'packages/web-shell/client/comment-only.ts',
      "// Mentions '@qwen-code/qwen-code-core' in a comment only\nexport const x = 1;\n",
    );
    expect(resolveCoreDistImports(tmp, 'packages/sdk-typescript/src')).toEqual([
      'packages/core/dist/src/utils/shell-result.d.ts',
      'packages/core/dist/src/utils/shell-result.js',
    ]);
    expect(resolveCoreDistImports(tmp, 'packages/web-shell/client')).toEqual([
      'packages/core/dist/src/managed-runtime/managed-permission-rules.d.ts',
      'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
    ]);
  });
});

describe('runManagedBuild orchestration and caching', () => {
  let tmp;
  let m2Repo;
  let env;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'managed-build-e2e-'));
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
        'corepack pnpm -r --filter @qwen-code/acp-bridge run build',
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
    expect(serverVerify.args).not.toContain('-DskipTests');
    expect(serverVerify.args).not.toContain('-Dcheckstyle.skip=true');
    expect(serverVerify.args).not.toContain('-Dspotbugs.skip=true');
  });
});
