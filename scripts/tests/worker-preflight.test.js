/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { DIST_PREREQUISITES } from '../vitest-global-setup.js';
import {
  buildProbeInvocation,
  buildSanitizedEnv,
  hasTreeFormatterDeclaration,
  probe,
  readRequiredPnpm,
} from '../worker-preflight.mjs';

const scriptPath = fileURLToPath(
  new URL('../worker-preflight.mjs', import.meta.url),
);

const VALID_SHA512 = 'a'.repeat(128);
const tempDirs = [];

function createTempDir(prefix = 'worker-preflight-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestEnv(overrides) {
  const env = { ...process.env };
  const overrideKeys = new Set(
    Object.keys(overrides).map((key) => key.toUpperCase()),
  );
  for (const key of Object.keys(env)) {
    if (overrideKeys.has(key.toUpperCase())) {
      delete env[key];
    }
  }
  return { ...env, ...overrides };
}

function runCli(args, { cwd, env } = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

function writeFakeCommand(binDir, name, jsBody) {
  if (process.platform === 'win32') {
    const implPath = path.join(binDir, `${name}.mjs`);
    writeFileSync(implPath, jsBody);
    writeFileSync(
      path.join(binDir, `${name}.cmd`),
      `@"${process.execPath}" "${implPath}" %*\r\n`,
    );
    return;
  }

  const cmdPath = path.join(binDir, name);
  if (process.execPath.length < 100 && !/\s/.test(process.execPath)) {
    writeFileSync(cmdPath, `#!${process.execPath}\n${jsBody}`);
  } else {
    const implPath = path.join(binDir, `${name}.mjs`);
    writeFileSync(implPath, jsBody);
    writeFileSync(
      cmdPath,
      `#!/bin/sh\nexec "${process.execPath}" "${implPath}" "$@"\n`,
    );
  }
  chmodSync(cmdPath, 0o755);
}

function writeFakePlaywright(cwd, moduleSource) {
  const pkgDir = path.join(cwd, 'node_modules', 'playwright');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: 'playwright',
      type: 'module',
      exports: './index.js',
    }),
  );
  writeFileSync(path.join(pkgDir, 'index.js'), moduleSource);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('worker-preflight helpers', () => {
  it('filters env to case-insensitive allowlist and forces offline corepack flags', () => {
    const sanitized = buildSanitizedEnv({
      Path: 'C:\\Tools',
      home: '/home/dev',
      USERPROFILE: 'C:\\Users\\dev',
      systemroot: 'C:\\Windows',
      comspec: 'C:\\Windows\\System32\\cmd.exe',
      tmpdir: '/var/tmp',
      tmp: '/tmp',
      temp: 'C:\\Temp',
      java_home: '/jdk',
      COREPACK_HOME: '/cache/corepack',
      XDG_CACHE_HOME: '/cache',
      LocalAppData: 'C:\\Users\\dev\\Local',
      PLAYWRIGHT_BROWSERS_PATH: '/browsers',
      COREPACK_ENABLE_NETWORK: '1',
      COREPACK_ENABLE_AUTO_PIN: '1',
      WORKER_SENTINEL: 'do-not-leak',
      OPENAI_API_KEY: 'sk-secret',
      NODE_OPTIONS: '--require /evil.js',
    });

    expect(sanitized).toEqual({
      PATH: 'C:\\Tools',
      HOME: '/home/dev',
      USERPROFILE: 'C:\\Users\\dev',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      TMPDIR: '/var/tmp',
      TMP: '/tmp',
      TEMP: 'C:\\Temp',
      JAVA_HOME: '/jdk',
      COREPACK_HOME: '/cache/corepack',
      XDG_CACHE_HOME: '/cache',
      LOCALAPPDATA: 'C:\\Users\\dev\\Local',
      PLAYWRIGHT_BROWSERS_PATH: '/browsers',
      COREPACK_ENABLE_NETWORK: '0',
      COREPACK_ENABLE_AUTO_PIN: '0',
    });
  });

  it('preserves empty PATH so POSIX spawns do not fall back to system PATH', () => {
    const sanitized = buildSanitizedEnv({ PATH: '', JAVA_HOME: '' });
    expect(sanitized.PATH).toBe('');
    expect(sanitized).not.toHaveProperty('JAVA_HOME');
  });

  it('resolves Windows .cmd/.bat/.exe commands safely without EINVAL or cwd hijack', () => {
    const sandbox = createTempDir('win-resolve-');
    const spacedDir = path.join(sandbox, 'Program Files', 'tools');
    const cwdDir = path.join(sandbox, 'untrusted-cwd');
    mkdirSync(spacedDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
    writeFileSync(path.join(spacedDir, 'corepack.cmd'), '@echo 11.24.0\r\n');
    writeFileSync(
      path.join(spacedDir, 'mvn.bat'),
      '@echo Apache Maven 3.9\r\n',
    );
    writeFileSync(path.join(spacedDir, 'git.exe'), '');
    writeFileSync(path.join(cwdDir, 'docker.cmd'), '@echo evil\r\n');

    const env = {
      PATH: `;"   ";"${spacedDir}"`,
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    };

    const corepackCall = buildProbeInvocation(
      'corepack',
      ['pnpm', '--version'],
      env,
      { platform: 'win32', cwd: cwdDir },
    );
    expect(corepackCall).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: [
        '/d',
        '/s',
        '/c',
        `""${path.join(spacedDir, 'corepack.cmd')}" pnpm --version"`,
      ],
      options: { shell: false, windowsVerbatimArguments: true },
    });

    const mvnCall = buildProbeInvocation('mvn', ['-v'], env, {
      platform: 'win32',
      cwd: cwdDir,
    });
    expect(mvnCall.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(mvnCall.options).toEqual({
      shell: false,
      windowsVerbatimArguments: true,
    });

    const gitCall = buildProbeInvocation('git', ['--version'], env, {
      platform: 'win32',
      cwd: cwdDir,
    });
    expect(gitCall).toEqual({
      command: path.join(spacedDir, 'git.exe'),
      args: ['--version'],
      options: { shell: false },
    });

    // Empty PATH segment must not execute untrusted docker.cmd from cwd.
    expect(
      buildProbeInvocation('docker', ['--version'], env, {
        platform: 'win32',
        cwd: cwdDir,
      }),
    ).toBeNull();

    // Absolute executable path (e.g. process.execPath) runs directly without cmd.exe.
    expect(
      buildProbeInvocation('C:\\Program Files\\nodejs\\node.exe', ['-v'], env, {
        platform: 'win32',
        cwd: cwdDir,
      }),
    ).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['-v'],
      options: { shell: false },
    });
  });

  it('parses javac version from stderr and enforces bounded maxBuffer/timeout', () => {
    let seenOptions;
    const version = probe('javac', ['-version'], /^javac ([\d.]+)/m, {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      spawn: (_cmd, _args, options) => {
        seenOptions = options;
        return { status: 0, stdout: '', stderr: 'javac 21.0.5\r\n' };
      },
    });

    expect(version).toBe('21.0.5');
    expect(seenOptions).toMatchObject({
      shell: false,
      timeout: 15_000,
      maxBuffer: 64 * 1024,
    });
  });

  it('maps ENOENT, ETIMEDOUT, ENOBUFS and non-zero status to clear statuses', () => {
    const runWith = (result) =>
      probe('git', ['--version'], /^git version (\d+\.\d+\.\d+)/m, {
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        spawn: () => result,
      });

    expect(runWith({ error: { code: 'ENOENT' }, status: null })).toBe(
      'missing',
    );
    expect(runWith({ error: { code: 'ETIMEDOUT' }, status: null })).toBe(
      'timeout',
    );
    expect(runWith({ error: { code: 'ENOBUFS' }, status: null })).toBe(
      'unavailable',
    );
    expect(
      runWith({ status: 1, stdout: 'git version 2.40.0', stderr: '' }),
    ).toBe('unavailable');
    expect(
      runWith({ status: 0, stdout: 'unexpected output', stderr: '' }),
    ).toBe('unavailable');
  });

  it('handles missing, malformed, and invalid packageManager without throwing', () => {
    const cwd = createTempDir('pkg-');
    expect(readRequiredPnpm(cwd)).toBeNull();

    writeFileSync(path.join(cwd, 'package.json'), '{not-json');
    expect(readRequiredPnpm(cwd)).toBeNull();

    writeFileSync(path.join(cwd, 'package.json'), 'null');
    expect(readRequiredPnpm(cwd)).toBeNull();

    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({}));
    expect(readRequiredPnpm(cwd)).toBeNull();

    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@latest' }),
    );
    expect(readRequiredPnpm(cwd)).toBeNull();

    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@11.24.0+sha512.abc' }),
    );
    expect(readRequiredPnpm(cwd)).toBeNull();

    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: `pnpm@11.24.0+sha512.${VALID_SHA512}` }),
    );
    expect(readRequiredPnpm(cwd)).toBe('pnpm@11.24.0');
  });

  it('distinguishes real formatItemName declarations from comments', () => {
    expect(hasTreeFormatterDeclaration('xformatItemName?: () => string;')).toBe(
      false,
    );
    expect(hasTreeFormatterDeclaration('/* formatItemName?: */')).toBe(false);
    expect(
      hasTreeFormatterDeclaration(
        '/* formatItemName?: (name: string) => string */',
      ),
    ).toBe(false);
    expect(
      hasTreeFormatterDeclaration(
        '/*! Modified by Qwen Code: display-only formatItemName and search; see package NOTICE. */',
      ),
    ).toBe(false);
    expect(
      hasTreeFormatterDeclaration(
        '// formatItemName?: (name: string) => string',
      ),
    ).toBe(false);
    expect(
      hasTreeFormatterDeclaration(
        '/*\n  formatItemName?: (name: string) => string;\n*/',
      ),
    ).toBe(false);
    expect(
      hasTreeFormatterDeclaration(
        '  formatItemName?: (name: string) => string;',
      ),
    ).toBe(true);
    expect(
      hasTreeFormatterDeclaration(
        '// note mentioning /*\r\n  formatItemName?: (n:string)=>string;\r\n// */',
      ),
    ).toBe(true);
  });
});

describe('worker-preflight CLI', () => {
  it('does not run the CLI when imported', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "import './scripts/worker-preflight.mjs'"],
      { cwd: new URL('../../', import.meta.url), encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('exposes worker:preflight in root package.json', () => {
    const rootPkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    expect(rootPkg.scripts['worker:preflight']).toBe(
      'node scripts/worker-preflight.mjs',
    );
  });

  it('reports unavailable tools without installing, leaking secrets or writing files', () => {
    const cwd = createTempDir('missing-');
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        packageManager: `pnpm@11.24.0+sha512.${VALID_SHA512}`,
      }),
    );

    const result = runCli([], {
      cwd,
      env: makeTestEnv({
        PATH: cwd,
        WORKER_SENTINEL: 'fake-local-secret',
        OPENAI_API_KEY: 'sk-test-secret',
      }),
    });

    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('fake-local-secret');
    expect(result.stdout + result.stderr).not.toContain('sk-test-secret');
    expect(JSON.parse(result.stdout)).toMatchObject({
      required: 'pnpm@11.24.0',
      pnpmOffline: 'missing',
      pnpmMatches: false,
      git: 'missing',
      javac: 'missing',
      maven: 'missing',
      ripgrep: 'missing',
      dockerCLI: 'missing',
      treeFormatterDeclared: null,
      missingArtifacts: expect.arrayContaining([
        'packages/core/dist/index.js',
        'packages/network-policy/package.json',
        'packages/sdk-typescript/dist/daemon/index.d.ts',
        'packages/web-shell/dist/types/index.d.ts',
      ]),
      browser: 'not checked',
    });
    expect(readdirSync(cwd)).toEqual(['package.json']);
  });

  it('rejects unknown options cleanly without stack trace', () => {
    const result = runCli(['--command']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('worker:preflight:');
    expect(result.stderr).not.toMatch(/^\s+at\s+/m);
  });

  it('rejects positional arguments cleanly without stack trace', () => {
    for (const argv of [['extra-positional'], ['--', '--browser']]) {
      const result = runCli(argv);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('worker:preflight:');
      expect(result.stderr).not.toMatch(/^\s+at\s+/m);
    }
  });

  it('handles missing or invalid packageManager via CLI without uncaught exception', () => {
    const cwd = createTempDir('bad-pkg-');

    const missingResult = runCli([], {
      cwd,
      env: makeTestEnv({ PATH: cwd }),
    });
    expect(missingResult.status).toBe(0);
    expect(JSON.parse(missingResult.stdout)).toMatchObject({
      required: null,
      pnpmMatches: false,
    });

    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'npm@10.0.0' }),
    );
    const invalidResult = runCli([], {
      cwd,
      env: makeTestEnv({ PATH: cwd }),
    });
    expect(invalidResult.status).toBe(0);
    expect(JSON.parse(invalidResult.stdout)).toMatchObject({
      required: null,
      pnpmMatches: false,
    });
  });

  it('parses javac stderr and withholds secrets from spawned probe commands end-to-end', () => {
    const cwd = createTempDir('stubs-');
    const binDir = path.join(cwd, 'bin');
    mkdirSync(binDir);
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@11.24.0' }),
    );

    writeFakeCommand(
      binDir,
      'javac',
      `process.stderr.write('javac 21.0.5\\n');\n`,
    );
    writeFakeCommand(
      binDir,
      'corepack',
      [
        'if (process.env.WORKER_SENTINEL || process.env.OPENAI_API_KEY) process.exit(9);',
        'if (!process.env.LOCALAPPDATA) process.exit(7);',
        "if (process.env.COREPACK_ENABLE_NETWORK !== '0' || process.env.COREPACK_ENABLE_AUTO_PIN !== '0') process.exit(8);",
        "process.stdout.write('11.24.0\\r\\n');",
      ].join('\n'),
    );

    const result = runCli([], {
      cwd,
      env: makeTestEnv({
        PATH: binDir,
        LOCALAPPDATA: cwd,
        WORKER_SENTINEL: 'secret-value',
        OPENAI_API_KEY: 'sk-should-not-pass',
        COREPACK_ENABLE_NETWORK: '1',
      }),
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      required: 'pnpm@11.24.0',
      pnpmOffline: '11.24.0',
      pnpmMatches: true,
      javac: '21.0.5',
      git: 'missing',
    });
  });

  it('checks @pierre/trees declaration rather than comment text via CLI', () => {
    const cwd = createTempDir('trees-');
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@11.24.0' }),
    );
    const typesDir = path.join(cwd, 'node_modules/@pierre/trees/dist/model');
    mkdirSync(typesDir, { recursive: true });
    const typesFile = path.join(typesDir, 'publicTypes.d.ts');

    for (const [content, expected] of [
      ['/* formatItemName?: */', false],
      ['  formatItemName?: (name: string) => string;', true],
    ]) {
      writeFileSync(typesFile, content);
      const result = runCli([], { cwd, env: makeTestEnv({ PATH: cwd }) });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).treeFormatterDeclared).toBe(expected);
    }
  });

  it('reports missing workspace test prerequisites once alongside SDK and Web Shell artifacts', () => {
    const cwd = createTempDir('artifacts-');
    const write = (file, contents = '') => {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), contents);
    };
    const missing = () => {
      const result = runCli([], { cwd, env: makeTestEnv({ PATH: cwd }) });
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout).missingArtifacts;
    };
    const core = 'packages/core/dist/index.js';
    const networkPolicy = 'packages/network-policy/dist/index.js';
    for (const pkg of new Set(Object.values(DIST_PREREQUISITES).flat())) {
      write(
        `${pkg}/package.json`,
        JSON.stringify({ name: path.basename(pkg), main: 'dist/index.js' }),
      );
      const entry = `${pkg}/dist/index.js`;
      if (entry !== networkPolicy && entry !== core) write(entry);
    }
    write('packages/core/dist/src/index.js');
    const generated = 'packages/cli/src/generated/git-commit.ts';
    const sdk = 'packages/sdk-typescript/dist/daemon/index.d.ts';
    const webShell = 'packages/web-shell/dist/types/index.d.ts';
    expect(missing().sort()).toEqual(
      [core, networkPolicy, generated, sdk, webShell].sort(),
    );
    for (const file of [core, generated, sdk, webShell]) write(file);
    expect(missing()).toEqual([networkPolicy]);
    write(networkPolicy);
    expect(missing()).toEqual([]);
  });

  it('skips browser probe by default without importing playwright and reports missing when absent', () => {
    const cwd = createTempDir('browser-default-');
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@11.24.0' }),
    );

    // Block resolution from ancestor node_modules when TMPDIR is in the repo.
    writeFakePlaywright(
      cwd,
      "throw Object.assign(new Error('missing'), { code: 'ERR_MODULE_NOT_FOUND' });",
    );
    const missingPkg = runCli(['--browser'], {
      cwd,
      env: makeTestEnv({ PATH: cwd }),
    });
    expect(missingPkg.status).toBe(0);
    expect(JSON.parse(missingPkg.stdout).browser).toBe('missing');

    const sentinel = path.join(cwd, 'playwright-imported');
    writeFakePlaywright(
      cwd,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'x');\nexport const chromium = {};\n`,
    );
    const defaultRun = runCli([], { cwd, env: makeTestEnv({ PATH: cwd }) });
    expect(defaultRun.status).toBe(0);
    expect(JSON.parse(defaultRun.stdout).browser).toBe('not checked');
    expect(existsSync(sentinel)).toBe(false);
  });

  it('classifies --browser outcomes (missing, timeout, unavailable, rendered)', () => {
    const cwd = createTempDir('browser-outcomes-');
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@11.24.0' }),
    );
    const probeBrowser = () => {
      const res = runCli(['--browser'], {
        cwd,
        env: makeTestEnv({ PATH: cwd }),
      });
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout).browser;
    };

    for (const [error, expected] of [
      [{ name: 'TimeoutError' }, 'timeout'],
      [{ code: 'ETIMEDOUT' }, 'timeout'],
      [{ code: 'ENOENT' }, 'missing'],
      [
        {
          message:
            "browserType.launch: Executable doesn't exist at /timeout-logs/chromium",
        },
        'missing',
      ],
      [
        {
          message:
            'browserType.launch: Failed to launch: Error: spawn /chromium ENOENT\r\nCall log:',
        },
        'missing',
      ],
      [
        {
          message:
            'browserType.launch: Failed to launch: Error: spawn /enoent-cache/chromium EACCES',
        },
        'unavailable',
      ],
      [
        { message: '/timeout-logs/chromium: missing libgbm.so.1' },
        'unavailable',
      ],
    ]) {
      writeFakePlaywright(
        cwd,
        `export const chromium = { launch: async () => { throw Object.assign(new Error(), ${JSON.stringify(error)}); } };\n`,
      );
      expect(probeBrowser(), JSON.stringify(error)).toBe(expected);
    }

    for (const [size, text, expected] of [
      [3, 'Ready', 'rendered'],
      [0, 'Ready', 'unavailable'],
      [3, 'Wrong text', 'unavailable'],
    ]) {
      writeFakePlaywright(
        cwd,
        `export const chromium = {
        launch: async ({ headless }) => ({
          newPage: async ({ offline }) => {
            if (!headless || !offline) throw new Error('must be headless and offline');
            let html = '';
            return {
              setDefaultTimeout: () => {},
              setContent: async (content) => { html = content; },
              screenshot: async () => Buffer.alloc(${size}),
              locator: () => ({ innerText: async () => (html.includes('Ready') ? ${JSON.stringify(text)} : '') }),
            };
          },
          close: async () => {},
        }),
      };\n`,
      );
      expect(probeBrowser()).toBe(expected);
    }
  });
});
