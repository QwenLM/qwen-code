/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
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
  computeGlobalBuildDigest,
  computeInputsDigest,
  defaultRunCommand,
  GENERATED_API_RELATIVE_PATH,
  GLOBAL_BUILD_INPUT_PATHS,
  isMavenVersionSupported,
  MANAGED_BUILD_STAMP_RELATIVE_PATH,
  MANAGED_BUILD_STAMPS_VERSION,
  OPENAPI_SPEC_RELATIVE_PATH,
  parseJavaMajorVersion,
  parseManagedBuildArgs,
  parseMavenProjectVersion,
  parseMavenVersion,
  quoteWindowsShellArg,
  resolveCoreDistImports,
  resolveJavaExecutable,
  resolveSpawnInvocation,
  runManagedBuild,
  scrubManagedMavenEnv,
  verifyJavaToolchain,
  withHeapLimit,
} from '../managed-build.js';
import { needsJsBuild, recordJsBuildStamp } from '../managed-local-dev.mjs';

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
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.js',
        },
        './shellResult': {
          types: './dist/src/utils/shell-result.d.ts',
          import: './dist/src/utils/shell-result.js',
        },
        './*': './dist/src/*',
        './dist/*': './dist/*',
        './src/*': './src/*',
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
    'packages/sdk-typescript/src/daemon/types.ts',
    'export type DaemonType = string;\n',
  );
  writeText(
    root,
    'packages/web-shell/client/components/managed/rules.ts',
    "import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';\nexport { parseManagedPermissionRules };\n",
  );
  writeText(
    root,
    'packages/web-shell/scripts/generate-managed-agent-api.mjs',
    '// openapi generator script\n',
  );
  writeText(
    root,
    'docs/users/getting-started.md',
    '# Getting started\n\nUser docs.\n',
  );
  writeText(root, 'scripts/build.js', '// fixture build entry\n');
  writeText(root, 'scripts/managed-build.js', '// fixture managed build\n');
  writeText(root, 'scripts/managed-maven.js', '// fixture maven repository\n');
  writeText(root, 'patches/fixture.patch', '+fixture\n');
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
    OPENAPI_SPEC_RELATIVE_PATH,
    '{"openapi":"3.1.0","info":{"title":"test","version":"1.0.0"}}\n',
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
    calls.push({
      command,
      args,
      env: options.env,
      cwd: options.cwd,
      capture: options.capture,
    });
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
        GENERATED_API_RELATIVE_PATH,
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
        const metaSource = path.join(
          root,
          'packages',
          'acp-protocol',
          'src',
          'child',
          'meta-keys.ts',
        );
        writeText(
          root,
          'packages/acp-protocol/dist/index.js',
          existsSync(metaSource)
            ? readFileSync(metaSource, 'utf8')
            : 'export {};\n',
        );
      }
      if (joined.includes('@qwen-code/qwen-code-core')) {
        writeText(root, 'packages/core/dist/index.js', 'export {};\n');
        writeText(root, 'packages/core/dist/index.d.ts', 'export {};\n');
        writeText(root, 'packages/core/dist/.last_build', '');
        writeText(
          root,
          'packages/core/dist/src/utils/shell-result.js',
          readFileSync(
            path.join(root, 'packages/core/src/utils/shell-result.ts'),
            'utf8',
          ),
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
    expect(() =>
      parseManagedBuildArgs(['--managed', '--no-java', '--verify-java']),
    ).toThrow(/--verify-java cannot be combined with --no-java/);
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

  it('falls back to PATH when JAVA_HOME is set but has no executable java', () => {
    const javaDir = mkdtempSync(path.join(os.tmpdir(), 'managed-build-java-'));
    try {
      const binDir = path.join(javaDir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const javaName = process.platform === 'win32' ? 'java.exe' : 'java';
      const javaPath = path.join(binDir, javaName);
      writeFileSync(javaPath, '');
      if (process.platform !== 'win32') chmodSync(javaPath, 0o755);
      expect(
        resolveJavaExecutable(
          {
            JAVA_HOME: path.join(javaDir, 'missing-jdk'),
            PATH: `${binDir}${path.delimiter}/elsewhere`,
          },
          process.platform,
        ),
      ).toBe(path.resolve(javaPath));
      expect(
        resolveJavaExecutable(
          {
            JAVA_HOME: javaDir,
            PATH: '/elsewhere',
          },
          process.platform,
        ),
      ).toBe(path.resolve(javaPath));
    } finally {
      rmSync(javaDir, { recursive: true, force: true });
    }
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
      withHeapLimit({ NODE_OPTIONS: '--max_old_space_size=8192' }, 4096),
    ).toEqual({ NODE_OPTIONS: '--max_old_space_size=8192' });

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

  it('quotes Windows shell arguments and exposes the shell invocation decision', () => {
    expect(
      quoteWindowsShellArg(
        '-Dmaven.repo.local=C:\\Users\\Ada Lovelace\\.m2\\repository',
      ),
    ).toBe('"-Dmaven.repo.local=C:\\Users\\Ada Lovelace\\.m2\\repository"');
    expect(quoteWindowsShellArg('--batch-mode')).toBe('--batch-mode');
    expect(quoteWindowsShellArg('')).toBe('""');
    expect(quoteWindowsShellArg('a&b')).toBe('"a&b"');
    expect(quoteWindowsShellArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsShellArg('C:\\dir with space\\')).toBe(
      '"C:\\dir with space\\\\"',
    );

    expect(
      resolveSpawnInvocation(
        'mvn',
        ['-Dmaven.repo.local=C:\\Program Files\\m2', 'install'],
        'win32',
      ),
    ).toEqual({
      shell: true,
      args: ['"-Dmaven.repo.local=C:\\Program Files\\m2"', 'install'],
    });
    expect(
      resolveSpawnInvocation(
        'mvn',
        ['-Dmaven.repo.local=C:\\Program Files\\m2'],
        'darwin',
      ),
    ).toEqual({
      shell: false,
      args: ['-Dmaven.repo.local=C:\\Program Files\\m2'],
    });
    expect(resolveSpawnInvocation('node', ['-e', '1'], 'win32')).toEqual({
      shell: false,
      args: ['-e', '1'],
    });
  });

  it('defaultRunCommand rejects non-zero exits in capture and inherit modes', () => {
    expect(() =>
      defaultRunCommand(process.execPath, ['-e', 'process.exit(3)'], {
        capture: true,
      }),
    ).toThrow(/exited with status 3/);
    expect(() =>
      defaultRunCommand(
        process.execPath,
        ['-e', "console.log('boom'); process.exit(5)"],
        { capture: true },
      ),
    ).toThrow(/exited with status 5[\s\S]*boom/);
    expect(() =>
      defaultRunCommand(process.execPath, ['-e', 'process.exit(4)'], {
        capture: false,
      }),
    ).toThrow(/exited with status 4/);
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

  it('pins OPENAPI_SPEC_RELATIVE_PATH and GENERATED_API_RELATIVE_PATH to the real repository contract', () => {
    expect(existsSync(path.join(repoRoot, OPENAPI_SPEC_RELATIVE_PATH))).toBe(
      true,
    );
    expect(existsSync(path.join(repoRoot, GENERATED_API_RELATIVE_PATH))).toBe(
      true,
    );
    const generatorSrc = readFileSync(
      path.join(
        repoRoot,
        'packages/web-shell/scripts/generate-managed-agent-api.mjs',
      ),
      'utf8',
    );
    expect(generatorSrc).toContain(path.basename(OPENAPI_SPEC_RELATIVE_PATH));
    expect(generatorSrc).toContain(
      GENERATED_API_RELATIVE_PATH.split(path.sep).slice(2).join('/'),
    );
  });

  it('resolves direct and transitive runtime .js core imports without matching comments or .d.ts graphs', () => {
    writeText(tmp, 'packages/core/dist/index.js', 'root');
    writeText(tmp, 'packages/core/dist/src/utils/unrelated.js', 'unrelated');
    writeText(tmp, 'packages/core/dist/src/utils/shell-result.js', 'js');
    writeText(tmp, 'packages/core/dist/src/utils/shell-result.d.ts', 'dts');
    writeText(
      tmp,
      'packages/core/dist/src/utils/auth-type.js',
      'export const AuthType = { A: "a" };\n',
    );
    writeText(
      tmp,
      'packages/core/dist/src/utils/unrelated-type-only.d.ts',
      'export type Unused = string;\n',
    );
    writeText(
      tmp,
      'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
      "import { AuthType } from '../utils/auth-type.js';\n// import './commented-out.js';\nexport const parseManagedPermissionRules = () => [AuthType.A];\n",
    );
    writeText(
      tmp,
      'packages/core/dist/src/managed-runtime/managed-permission-rules.d.ts',
      "import type { Unused } from '../utils/unrelated-type-only.js';\nexport declare const parseManagedPermissionRules: () => Unused[];\n",
    );
    writeText(
      tmp,
      'packages/core/dist/src/managed-runtime/commented-out.js',
      'export const x = 1;\n',
    );
    writeText(
      tmp,
      'packages/web-shell/client/comment-only.ts',
      "// import { x } from '@qwen-code/qwen-code-core';\n/* import '@qwen-code/qwen-code-core/utils/unrelated.js'; */\nexport const x = 1;\n",
    );
    writeText(
      tmp,
      'packages/web-shell/client/poisoned-regex.ts',
      "const re = /'/;\nconst glob = 'src/*/*.ts';\nimport { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';\nexport const probe = [isShellResultDisplay, re, glob];\n/* trailing */\n",
    );
    expect(resolveCoreDistImports(tmp, 'packages/sdk-typescript/src')).toEqual([
      'packages/core/dist/src/utils/shell-result.d.ts',
      'packages/core/dist/src/utils/shell-result.js',
    ]);
    expect(resolveCoreDistImports(tmp, 'packages/web-shell/client')).toEqual([
      'packages/core/dist/src/managed-runtime/managed-permission-rules.d.ts',
      'packages/core/dist/src/managed-runtime/managed-permission-rules.js',
      'packages/core/dist/src/utils/auth-type.js',
      'packages/core/dist/src/utils/shell-result.d.ts',
      'packages/core/dist/src/utils/shell-result.js',
    ]);
  });

  it('resolves wildcard core exports to dist files and rejects src targets', () => {
    writeText(
      tmp,
      'packages/core/dist/src/utils/debugLogger.js',
      'export const log = 1;\n',
    );
    writeText(
      tmp,
      'packages/core/src/utils/debugLogger.js',
      'export const log = 1;\n',
    );
    writeText(
      tmp,
      'packages/extra-probe/src/index.ts',
      "import { log } from '@qwen-code/qwen-code-core/dist/src/utils/debugLogger.js';\nimport { srcLog } from '@qwen-code/qwen-code-core/src/utils/debugLogger.js';\nexport { log, srcLog };\n",
    );
    expect(resolveCoreDistImports(tmp, 'packages/extra-probe/src')).toEqual([
      'packages/core/dist/src/utils/debugLogger.js',
    ]);
  });

  it('exposes managed build npm scripts with the managed entry flags', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    );
    expect(pkg.scripts['build:managed']).toContain(
      'node scripts/build.js --managed',
    );
    expect(pkg.scripts['build:managed:runtime']).toContain(
      '--managed --no-java --no-web',
    );
    expect(pkg.scripts['build:managed:host']).toContain('--managed-host');
  });

  it('hashes every declared global build input', () => {
    const expectedGlobalInputs = [
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.json',
      '.npmrc',
      '.pnpmfile.mjs',
      'scripts/build.js',
      'scripts/managed-build.js',
      'scripts/managed-maven.js',
      'scripts/build_package.js',
      'scripts/copy_files.js',
      'patches',
      'esbuild.config.js',
    ];
    expect([...GLOBAL_BUILD_INPUT_PATHS].sort()).toEqual(
      [...expectedGlobalInputs].sort(),
    );
    let previous = computeGlobalBuildDigest(tmp);
    expectedGlobalInputs.forEach((entry, index) => {
      if (entry === 'patches') {
        writeText(tmp, `patches/${index}-probe.patch`, `+probe-${index}\n`);
      } else {
        writeText(tmp, entry, `// changed ${entry} ${index}\n`);
      }
      const current = computeGlobalBuildDigest(tmp);
      expect(current, entry).not.toBe(previous);
      previous = current;
    });
    writeText(tmp, 'README.unrelated.md', '# unrelated\n');
    expect(computeGlobalBuildDigest(tmp)).toBe(previous);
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
    ).toThrow(/dist-managed-host\/index\.js/);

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
      'corepack pnpm -r --filter @qwen-code/acp-bridge run build',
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

  it('dispatches --managed through scripts/build.js and rejects invalid flags with usage', () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), 'managed-build-entry-'));
    try {
      mkdirSync(path.join(fixture, 'scripts'), { recursive: true });
      for (const script of [
        'build.js',
        'managed-build.js',
        'managed-maven.js',
        'generate-settings-schema.ts',
      ]) {
        copyFileSync(
          path.join(repoRoot, 'scripts', script),
          path.join(fixture, 'scripts', script),
        );
      }
      writeText(
        fixture,
        'package.json',
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
      );
      // A fresh checkout must validate flags before preflight installs TypeScript.
      const bad = spawnSync(
        process.execPath,
        [path.join(fixture, 'scripts/build.js'), '--no-java'],
        { cwd: fixture, env: { ...process.env, PATH: '' }, encoding: 'utf8' },
      );
      expect(bad.status).toBe(1);
      expect(`${bad.stdout}${bad.stderr}`).toContain('require --managed');

      writeText(fixture, 'packages/web-shell/dist/transcript.js', 'transcript');

      const logFile = path.join(fixture, 'fake-bin.log');
      const binDir = path.join(fixture, 'fake-bin');
      mkdirSync(binDir, { recursive: true });
      const fakeScript = path.join(binDir, 'fake-bin.mjs');
      writeFileSync(
        fakeScript,
        `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const root = ${JSON.stringify(fixture)};
const logFile = ${JSON.stringify(logFile)};
const cmd = process.argv[2];
const args = process.argv.slice(3);
appendFileSync(logFile, cmd + ' ' + args.join(' ') + '\\n');
if (cmd === 'node') {
  process.exit(0);
}
const write = (rel, content = 'x') => {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
};
if (cmd === 'corepack' && args.includes('install')) {
  const patched = 'if (closer && !initialAdd && !target && !tracked) {}';
  write('node_modules/ink/build/frame-controller.d.ts');
  write('node_modules/chokidar/handler.js', patched);
  write('node_modules/chokidar/esm/handler.js', patched);
  process.exit(0);
}
write('packages/browser-use/dist/index.js');
write('packages/core/dist/index.js');
write('packages/core/dist/index.d.ts');
write('packages/core/dist/.last_build', '');
write('packages/settings/dist/.last_build', '');
write('packages/acp-bridge/dist/index.js');
write('packages/acp-bridge/dist/index.d.ts');
write('packages/acp-bridge/dist/.last_build', '');
write('packages/sdk-protocol/dist/sdk-protocol/src/index.js');
write('packages/sdk-protocol/dist/sdk-protocol/src/index.d.ts');
write('packages/sdk-typescript/dist/index.mjs');
write('packages/sdk-typescript/dist/daemon/index.js');
write('packages/sdk-typescript/dist/daemon/transcript.js');
write('packages/web-templates/dist/index.js');
write('packages/web-templates/dist/index.d.ts');
write('packages/web-templates/src/generated/insightTemplate.ts');
write('packages/web-templates/src/generated/exportTranscriptDocumentTemplate.ts');
write('packages/serve/dist/.last_build', '');
write('packages/cli/dist/index.js');
write('packages/cli/dist/.last_build', '');
`,
      );
      for (const name of ['npm', 'corepack', 'node']) {
        if (process.platform === 'win32') {
          writeFileSync(
            path.join(binDir, `${name}.cmd`),
            `@echo off\r\n"${process.execPath}" "${fakeScript}" ${name} %*\r\n`,
          );
        } else {
          const wrapper = path.join(binDir, name);
          writeFileSync(
            wrapper,
            `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" ${name} "$@"\n`,
          );
          chmodSync(wrapper, 0o755);
        }
      }
      const ok = spawnSync(
        process.execPath,
        [
          path.join(fixture, 'scripts/build.js'),
          '--managed',
          '--no-java',
          '--no-web',
          '--no-bundle',
        ],
        {
          cwd: fixture,
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          },
          encoding: 'utf8',
        },
      );
      expect(ok.error).toBeUndefined();
      expect(ok.status, `${ok.stdout}\n${ok.stderr}`).toBe(0);
      const stampsPath = path.join(fixture, MANAGED_BUILD_STAMP_RELATIVE_PATH);
      expect(existsSync(stampsPath)).toBe(true);
      const stamps = JSON.parse(readFileSync(stampsPath, 'utf8'));
      expect(stamps.version).toBe(MANAGED_BUILD_STAMPS_VERSION);
      expect(stamps.core).toBeDefined();
      expect(stamps.cli).toBeDefined();
      const fakeLog = readFileSync(logFile, 'utf8');
      expect(fakeLog).toMatch(/^corepack pnpm install --frozen-lockfile/);
      expect(fakeLog).toContain(
        'node --import tsx/esm scripts/generate-settings-schema.ts',
      );
      expect(fakeLog).toContain('npm run generate');
      expect(fakeLog).toContain(
        'corepack pnpm -r --filter @qwen-code/qwen-code-core run build',
      );
      expect(fakeLog).not.toContain('!@qwen-code/mobile-mcp');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
