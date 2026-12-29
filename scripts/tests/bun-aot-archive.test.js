/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import {
  AOT_INTEGRITY,
  AOT_PGO_TARGETS,
  OPENTUI_COMMON_ASSETS,
  buildBunCompileArgs,
  copyOpenTuiAddon,
  pruneAotCliOnlyChunks,
  recordAotOrderFiles,
  shouldCopyDistEntryForTarget,
  standaloneArchiveName,
  validateAotOrderFile,
  writeManifest,
} from '../create-standalone-package.js';
import { OPENTUI_COMMON_ASSETS as PACKAGE_OPENTUI_COMMON_ASSETS } from '../opentui-package-assets.js';

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root, relPath, content, executable = false) {
  const fullPath = path.join(root, ...relPath.split('/'));
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
  if (executable && process.platform !== 'win32') {
    chmodSync(fullPath, 0o755);
  }
  return fullPath;
}

it('keeps the AOT archive separate from both existing channels', () => {
  expect(standaloneArchiveName('linux-x64')).toBe('qwen-code-linux-x64.tar.gz');
  expect(standaloneArchiveName('linux-x64', 'bun')).toBe(
    'qwen-code-linux-x64-opentui-preview.tar.gz',
  );
  expect(standaloneArchiveName('linux-x64', 'bun', true)).toBe(
    'qwen-code-linux-x64-bun-aot-preview.tar.gz',
  );
  expect(standaloneArchiveName('linux-arm64')).toBe(
    'qwen-code-linux-arm64.tar.gz',
  );
  expect(standaloneArchiveName('linux-arm64', 'bun')).toBe(
    'qwen-code-linux-arm64-opentui-preview.tar.gz',
  );
  expect(standaloneArchiveName('linux-arm64', 'bun', true)).toBe(
    'qwen-code-linux-arm64-bun-aot-preview.tar.gz',
  );
});

it('pins sha512 integrity digests for linux-x64, linux-arm64, and darwin-arm64 AOT tarballs', () => {
  expect([...AOT_INTEGRITY.entries()]).toEqual([
    [
      'linux-x64',
      'D42dKQKqEJGGJ7ECSHkF8BV2M/nTP6ZJPr1p1ph3LHo79R4WPicLRDewd9O7yLRnExExNmr033YebWE8INHAPg==',
    ],
    [
      'linux-arm64',
      '2wuCl4uzDRyEcce91YcO/znzgCJPHNQ4tWp8tA24hreFW0jVlOwochNZ4ikPQ7rLFuh13ZpnWj766m3JcrVYhQ==',
    ],
    [
      'darwin-arm64',
      '4TxAYZCfVYcbjWLSCJQHnSHy6MO+XcVeyntguKYiUZfuYsQAVb3M0urLb4e6GkUosL6r3hfbZUwvjKTiG3uNNQ==',
    ],
  ]);
});

it('rejects unsupported AOT targets before unpacking a runtime', () => {
  const script = fileURLToPath(
    new URL('../create-standalone-package.js', import.meta.url),
  );
  const result = spawnSync(
    process.execPath,
    [
      script,
      '--runtime',
      'bun',
      '--bun-aot',
      '--target',
      'win-x64',
      '--node-archive',
      script,
    ],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('--bun-aot requires');
});

it.skipIf(process.platform === 'win32')(
  'writes manifest.json with world-readable 0644 mode even under umask 077',
  () => {
    const dir = makeTempDir('qwen-manifest-mode-');
    const previousUmask = process.umask(0o077);
    try {
      writeManifest(dir, {
        version: '0.30.8',
        target: 'linux-x64',
        runtime: 'bun',
        nodeArchive: 'bun.tgz',
        flavor: 'bun-aot-preview',
      });
      expect(statSync(path.join(dir, 'manifest.json')).mode & 0o777).toBe(
        0o644,
      );
    } finally {
      process.umask(previousUmask);
    }
  },
);
it('keeps OPENTUI_COMMON_ASSETS in sync with opentui-package-assets.js', () => {
  expect(OPENTUI_COMMON_ASSETS).toEqual(PACKAGE_OPENTUI_COMMON_ASSETS);
});

it('prunes CLI-only chunks after AOT compilation while keeping worker-reachable chunks and a working cli.js forwarder', () => {
  const libDir = makeTempDir('qwen-aot-prune-');
  writeFixture(
    libDir,
    'cli.js',
    'import "./chunks/cli-only.js";\nimport "./chunks/shared.js";\n',
  );
  writeFixture(libDir, 'cli-entry.js', 'export {};\n');
  writeFixture(
    libDir,
    'execution-worker.js',
    'import "./chunks/shared.js";\nawait import("./chunks/exec-main.js");\n',
  );
  writeFixture(libDir, 'chunks/shared.js', 'export const shared = 1;\n');
  writeFixture(
    libDir,
    'chunks/exec-main.js',
    'import { dep } from "./exec-dep.js";\nexport const run = () => dep;\n',
  );
  writeFixture(libDir, 'chunks/exec-dep.js', 'export const dep = 2;\n');
  writeFixture(
    libDir,
    'chunks/cli-only.js',
    'import "./cli-only-leaf.js";\nexport const ui = 3;\n',
  );
  writeFixture(libDir, 'chunks/cli-only-leaf.js', 'export const leaf = 4;\n');
  writeFixture(
    libDir,
    'qwen-aot',
    '#!/usr/bin/env sh\nprintf "forwarded:%s\\n" "$*"\n',
    true,
  );

  const summary = pruneAotCliOnlyChunks(libDir);
  expect(summary).toEqual({ kept: 3, removed: 2, skipped: false });

  expect(existsSync(path.join(libDir, 'chunks', 'shared.js'))).toBe(true);
  expect(existsSync(path.join(libDir, 'chunks', 'exec-main.js'))).toBe(true);
  expect(existsSync(path.join(libDir, 'chunks', 'exec-dep.js'))).toBe(true);
  expect(existsSync(path.join(libDir, 'chunks', 'cli-only.js'))).toBe(false);
  expect(existsSync(path.join(libDir, 'chunks', 'cli-only-leaf.js'))).toBe(
    false,
  );

  const cliStubPath = path.join(libDir, 'cli.js');
  expect(statSync(cliStubPath).size).toBeGreaterThan(0);
  if (process.platform !== 'win32') {
    expect(statSync(cliStubPath).mode & 0o111).not.toBe(0);
    const forwarded = spawnSync(
      process.execPath,
      [cliStubPath, '--version', '--check'],
      { encoding: 'utf8' },
    );
    expect(forwarded.status).toBe(0);
    expect(forwarded.stdout.trim()).toBe('forwarded:--version --check');
  }
});

it.each([
  'import(`./chunks/${name}`)',
  'import(`./${name}.js`)',
  "import('./' + name + '.js')",
  'require(`./${name}`)',
  'import(`../${name}.js`)',
])('keeps all chunks when a worker dependency uses %s', (expression) => {
  const libDir = makeTempDir('qwen-aot-prune-dynamic-');
  writeFixture(libDir, 'cli.js', 'import "./chunks/cli-only.js";\n');
  const entry = expression.includes('../')
    ? 'chunks/sub/exec.js'
    : 'chunks/exec.js';
  writeFixture(libDir, 'execution-worker.js', `import "./${entry}";`);
  writeFixture(libDir, entry, `export const load = (name) => ${expression};`);
  writeFixture(libDir, 'chunks/cli-only.js', 'export const ui = 1;\n');

  const summary = pruneAotCliOnlyChunks(libDir);
  expect(summary).toEqual({ kept: 2, removed: 0, skipped: true });
  expect(existsSync(path.join(libDir, 'chunks', 'cli-only.js'))).toBe(true);
  expect(readFileSync(path.join(libDir, 'cli.js'), 'utf8')).toContain(
    'cli-only.js',
  );
});

it('deduplicates libopentui in lib/node_modules when lib/opentui-assets is complete and keeps fallback when incomplete', () => {
  const root = makeTempDir('qwen-aot-opentui-dedup-');
  const modulesSrc = path.join(root, 'staged-modules');
  writeFixture(
    modulesSrc,
    '@opentui/core-linux-x64/package.json',
    JSON.stringify({ name: '@opentui/core-linux-x64', version: '0.0.0' }),
  );
  writeFixture(modulesSrc, '@opentui/core-linux-x64/libopentui.so', 'elf-so');
  writeFixture(modulesSrc, '@opentui/core-linux-x64/LICENSE', 'MIT');
  writeFixture(modulesSrc, '@opentui/core-linux-x64/LICENSE-GHOSTTY', 'MIT');

  // Complete asset root: native library + notices land in opentui-assets/,
  // foreign platform dirs are pruned, and no duplicate lands in node_modules/.
  const completePkg = path.join(root, 'complete');
  for (const key of OPENTUI_COMMON_ASSETS) {
    writeFixture(completePkg, `lib/opentui-assets/${key}`, 'asset');
  }
  writeFixture(
    completePkg,
    'lib/opentui-assets/@opentui/core-darwin-arm64/libopentui.dylib',
    'foreign',
  );

  const previewPkg = path.join(root, 'preview');
  cpSync(completePkg, previewPkg, { recursive: true });
  copyOpenTuiAddon(previewPkg, 'linux-x64', modulesSrc);
  expect(
    readFileSync(
      path.join(
        previewPkg,
        'lib/node_modules/@opentui/core-linux-x64/libopentui.so',
      ),
      'utf8',
    ),
  ).toBe('elf-so');

  copyOpenTuiAddon(completePkg, 'linux-x64', modulesSrc, true);

  expect(
    existsSync(
      path.join(
        completePkg,
        'lib/opentui-assets/@opentui/core-linux-x64/libopentui.so',
      ),
    ),
  ).toBe(true);
  expect(
    readFileSync(
      path.join(
        completePkg,
        'lib/opentui-assets/@opentui/core-linux-x64/LICENSE-GHOSTTY',
      ),
      'utf8',
    ),
  ).toBe('MIT');
  expect(
    existsSync(
      path.join(completePkg, 'lib/opentui-assets/@opentui/core-darwin-arm64'),
    ),
  ).toBe(false);
  expect(
    existsSync(
      path.join(completePkg, 'lib/node_modules/@opentui/core-linux-x64'),
    ),
  ).toBe(false);

  // Incomplete asset root: keep lib/node_modules/@opentui/core-linux-x64 as fallback.
  const incompletePkg = path.join(root, 'incomplete');
  copyOpenTuiAddon(incompletePkg, 'linux-x64', modulesSrc, true);

  expect(
    existsSync(
      path.join(
        incompletePkg,
        'lib/opentui-assets/@opentui/core-linux-x64/libopentui.so',
      ),
    ),
  ).toBe(true);
  expect(
    existsSync(
      path.join(
        incompletePkg,
        'lib/node_modules/@opentui/core-linux-x64/libopentui.so',
      ),
    ),
  ).toBe(true);
});

it('omits macOS Seatbelt sandbox profiles on non-darwin targets only', () => {
  expect(
    shouldCopyDistEntryForTarget(
      'sandbox-macos-permissive-open.sb',
      'linux-x64',
    ),
  ).toBe(false);
  expect(
    shouldCopyDistEntryForTarget(
      'sandbox-macos-permissive-open.sb',
      'linux-arm64',
    ),
  ).toBe(false);
  expect(
    shouldCopyDistEntryForTarget(
      'sandbox-macos-restrictive-closed.sb',
      'win-x64',
    ),
  ).toBe(false);
  expect(
    shouldCopyDistEntryForTarget(
      'sandbox-macos-permissive-open.sb',
      'darwin-arm64',
    ),
  ).toBe(true);
  expect(shouldCopyDistEntryForTarget('cli.js', 'linux-x64')).toBe(true);
});

it('pins autoload-disable flags and wires --aot-record-order / --aot-order into bun compile args', () => {
  expect([...AOT_PGO_TARGETS]).toEqual(['linux-x64', 'linux-arm64']);
  expect(
    buildBunCompileArgs({
      cliEntry: '/tmp/lib/cli.js',
      executable: '/tmp/lib/qwen-aot',
    }),
  ).toEqual([
    'compile',
    '--no-script',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '/tmp/lib/cli.js',
    '--outfile',
    '/tmp/lib/qwen-aot',
  ]);
  expect(
    buildBunCompileArgs({
      cliEntry: '/tmp/lib/cli.js',
      executable: '/tmp/lib/qwen-aot',
      recordOrder: true,
    }),
  ).toEqual([
    'compile',
    '--no-script',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '--aot-record-order',
    '/tmp/lib/cli.js',
    '--outfile',
    '/tmp/lib/qwen-aot',
  ]);
  expect(
    buildBunCompileArgs({
      cliEntry: '/tmp/lib/cli.js',
      executable: '/tmp/lib/qwen-aot',
      orderFiles: ['/tmp/acp.order', '/tmp/headless.order'],
    }),
  ).toEqual([
    'compile',
    '--no-script',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '--aot-order',
    '/tmp/acp.order',
    '--aot-order',
    '/tmp/headless.order',
    '/tmp/lib/cli.js',
    '--outfile',
    '/tmp/lib/qwen-aot',
  ]);
});

it('validates AOT order files and rejects invalid --aot-pgo / --aot-order combinations before unpacking', () => {
  const dir = makeTempDir('qwen-aot-order-');
  const validOrder = writeFixture(
    dir,
    'valid.order',
    'aot-order v1\nE lib/cli.js\n',
  );
  expect(validateAotOrderFile(validOrder)).toBe(validOrder);

  const badOrder = writeFixture(dir, 'bad.order', 'not-an-order-file\n');
  expect(() => validateAotOrderFile(badOrder)).toThrow(/unexpected header/i);
  const emptyOrder = writeFixture(dir, 'empty.order', '');
  expect(() => validateAotOrderFile(emptyOrder)).toThrow(/non-empty/i);
  expect(() => validateAotOrderFile(path.join(dir, 'missing.order'))).toThrow(
    /not found/i,
  );

  const script = fileURLToPath(
    new URL('../create-standalone-package.js', import.meta.url),
  );
  const runCli = (extraArgs) =>
    spawnSync(process.execPath, [script, ...extraArgs], { encoding: 'utf8' });

  const withoutBunAot = runCli([
    '--runtime',
    'bun',
    '--target',
    'linux-x64',
    '--node-archive',
    script,
    '--aot-pgo',
  ]);
  expect(withoutBunAot.status).toBe(1);
  expect(withoutBunAot.stderr).toContain(
    '--aot-pgo and --aot-order require --bun-aot',
  );

  const combined = runCli([
    '--runtime',
    'bun',
    '--bun-aot',
    '--target',
    'linux-x64',
    '--node-archive',
    script,
    '--aot-pgo',
    '--aot-order',
    validOrder,
  ]);
  expect(combined.status).toBe(1);
  expect(combined.stderr).toContain(
    '--aot-pgo and --aot-order cannot be combined',
  );

  const darwinPgo = runCli([
    '--runtime',
    'bun',
    '--bun-aot',
    '--target',
    'darwin-arm64',
    '--node-archive',
    script,
    '--aot-pgo',
  ]);
  expect(darwinPgo.status).toBe(1);
  expect(darwinPgo.stderr).toContain(
    '--aot-pgo is only supported on Linux AOT targets',
  );
});

it.skipIf(process.platform === 'win32')(
  'records both ACP and headless AOT order files asynchronously against its loopback stub',
  async () => {
    const dir = makeTempDir('qwen-aot-pgo-record-');
    const fakeCli = writeFixture(
      dir,
      'fake-cli',
      `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const baseUrl = process.env.OPENAI_BASE_URL;
const outFile = process.env.BUN_AOT_ORDER_OUT;
if (!baseUrl || !outFile) process.exit(2);

if (process.argv.includes('--acp')) {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      const resp = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'pgo-model', stream: true, messages: [{ role: 'user', content: 'ping' }] }),
      });
      if (!resp.ok) process.exit(3);
      await resp.text();
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
    }
  }
  fs.writeFileSync(outFile, 'aot-order v1\\nE lib/cli.js\\n');
  process.exit(0);
}

if (process.argv.includes('-p')) {
  const resp = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'pgo-model', stream: false, messages: [{ role: 'user', content: 'ping' }] }),
  });
  if (!resp.ok) process.exit(4);
  const data = await resp.json();
  if (data.choices?.[0]?.message?.content !== 'OK') process.exit(5);
  fs.writeFileSync(outFile, 'aot-order v1\\nE lib/cli.js\\n');
  process.exit(0);
}
process.exit(6);
`,
      true,
    );

    const orderFiles = await recordAotOrderFiles({
      cliBin: fakeCli,
      tempRoot: dir,
    });
    expect(orderFiles).toHaveLength(2);
    for (const file of orderFiles) {
      expect(readFileSync(file, 'utf8')).toContain('aot-order v1');
    }
  },
);
