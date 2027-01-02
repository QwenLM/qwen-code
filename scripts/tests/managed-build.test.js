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
  scrubManagedMavenEnv,
  verifyJavaToolchain,
  withHeapLimit,
} from '../managed-build.js';
import {
  parseMavenProjectVersion as sharedParseMavenProjectVersion,
  scrubManagedMavenEnv as sharedScrubManagedMavenEnv,
} from '../managed-maven.js';
import { createFixtureRepo, writeText } from './managed-build-fixtures.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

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
    expect(parseMavenProjectVersion).toBe(sharedParseMavenProjectVersion);
    expect(scrubManagedMavenEnv).toBe(sharedScrubManagedMavenEnv);
  });

  it('strips XML comments/non-project blocks and rejects placeholders in parseMavenProjectVersion', () => {
    const commentedPom = `<project>
      <!-- <artifactId>qwencode-sdk</artifactId><version>9.9.9-comment</version> -->
      <parent>
        <artifactId>qwencode-sdk</artifactId>
        <version>8.8.8-parent</version>
      </parent>
      <dependencies>
        <dependency>
          <artifactId>qwencode-sdk</artifactId>
          <version>7.7.7-dep</version>
        </dependency>
      </dependencies>
      <artifactId>qwencode-sdk</artifactId>
      <!-- inline comment -->
      <packaging>jar</packaging>
      <version>0.2.0-alpha</version>
    </project>`;
    expect(parseMavenProjectVersion(commentedPom, 'qwencode-sdk')).toBe(
      '0.2.0-alpha',
    );

    const parentOnlyPom = `<project>
      <parent>
        <artifactId>qwen-managed-agent-parent</artifactId>
        <version>0.1.0-alpha</version>
      </parent>
      <artifactId>qwen-managed-agent-server</artifactId>
    </project>`;
    expect(() =>
      parseMavenProjectVersion(parentOnlyPom, 'qwen-managed-agent-parent'),
    ).toThrow(/Could not read <version>/);

    const placeholderPom =
      '<project><artifactId>qwencode-sdk</artifactId><version>${revision}</version></project>';
    expect(() =>
      parseMavenProjectVersion(placeholderPom, 'qwencode-sdk'),
    ).toThrow(/Refusing unresolved or invalid Maven project <version>/);

    const traversalPom =
      '<project><artifactId>qwencode-sdk</artifactId><version>../evil</version></project>';
    expect(() =>
      parseMavenProjectVersion(traversalPom, 'qwencode-sdk'),
    ).toThrow(/Refusing unresolved or invalid Maven project <version>/);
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
      "import type { Unused } from '../utils/unrelated-type-only.d.ts';\nexport declare const parseManagedPermissionRules: () => Unused[];\n",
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

describe('scripts/build.js --managed dispatch', () => {
  it('dispatches --managed through scripts/build.js, builds core before settings schema, and rejects invalid flags', () => {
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
        `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const root = ${JSON.stringify(fixture)};
const logFile = ${JSON.stringify(logFile)};
const cmd = process.argv[2];
const args = process.argv.slice(3);
appendFileSync(logFile, cmd + ' ' + args.join(' ') + '\\n');
if (cmd === 'node') {
  if (
    args.includes('scripts/generate-settings-schema.ts') &&
    !existsSync(path.join(root, 'packages/core/dist/index.js'))
  ) {
    console.error('generate-settings-schema.ts ran before packages/core/dist existed');
    process.exit(1);
  }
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
write('packages/channels/base/dist/index.js');
write('packages/channels/base/dist/metadata-only-tool-frame.js');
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
      expect(fakeLog).toContain('npm run generate');
      const coreBuildIdx = fakeLog.indexOf(
        'corepack pnpm -r --filter @qwen-code/qwen-code-core run build',
      );
      const cliBuildIdx = fakeLog.indexOf(
        'corepack pnpm -r --filter {./packages/cli} run build',
      );
      const schemaIdx = fakeLog.indexOf(
        'node --import tsx/esm scripts/generate-settings-schema.ts',
      );
      expect(coreBuildIdx).toBeGreaterThan(-1);
      expect(cliBuildIdx).toBeGreaterThan(coreBuildIdx);
      expect(schemaIdx).toBeGreaterThan(cliBuildIdx);
      expect(fakeLog).not.toContain('!@qwen-code/mobile-mcp');

      writeFileSync(logFile, '');
      const testTree = spawnSync(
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
            QWEN_CI_TEST_TREE: '1',
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          },
          encoding: 'utf8',
        },
      );
      expect(testTree.status, `${testTree.stdout}\n${testTree.stderr}`).toBe(0);
      expect(readFileSync(logFile, 'utf8')).not.toContain(
        'scripts/generate-settings-schema.ts',
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
