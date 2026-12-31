/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

describe('scripts/build_package.js incremental safety', () => {
  let tmp;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'build-package-inc-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function setupStubPackage(stubTscBody) {
    const scriptsDir = path.join(tmp, 'scripts');
    const pkgDir = path.join(tmp, 'packages', 'demo');
    const binDir = path.join(tmp, 'bin');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    copyFileSync(
      path.join(repoRoot, 'scripts/build_package.js'),
      path.join(scriptsDir, 'build_package.js'),
    );
    copyFileSync(
      path.join(repoRoot, 'scripts/copy_files.js'),
      path.join(scriptsDir, 'copy_files.js'),
    );
    for (const file of ['copy_bundle_assets.js', 'runner-assets.mjs']) {
      copyFileSync(
        path.join(repoRoot, 'scripts', file),
        path.join(scriptsDir, file),
      );
    }
    symlinkSync(
      path.join(repoRoot, 'node_modules'),
      path.join(tmp, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeFileSync(path.join(pkgDir, 'src', 'keep.ts'), 'export const k = 1;\n');
    writeFileSync(
      path.join(pkgDir, 'src', 'remove.ts'),
      'export const r = 2;\n',
    );

    const tscName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
    const tscScript = path.join(binDir, 'stub-tsc.mjs');
    writeFileSync(tscScript, stubTscBody);
    const wrapperPath = path.join(binDir, tscName);
    if (process.platform === 'win32') {
      writeFileSync(
        wrapperPath,
        `@echo off\r\n"${process.execPath}" "${tscScript}" %*\r\n`,
      );
    } else {
      writeFileSync(
        wrapperPath,
        `#!/bin/sh\nexec "${process.execPath}" "${tscScript}" "$@"\n`,
      );
      chmodSync(wrapperPath, 0o755);
    }
    return {
      pkgDir,
      buildScript: path.join(scriptsDir, 'build_package.js'),
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    };
  }

  it('retains dist on healthy incremental builds and cleans orphans when a source file is deleted', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const srcDir = path.join(process.cwd(), 'src');
const distDir = path.join(process.cwd(), 'dist', 'src');
mkdirSync(distDir, { recursive: true });
const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts')).sort();
for (const f of files) {
  writeFileSync(path.join(distDir, f.replace(/\\.ts$/, '.js')), 'export {};\\n');
}
writeFileSync(
  path.join(process.cwd(), 'tsconfig.tsbuildinfo'),
  JSON.stringify({
    fileNames: ['lib.es5.d.ts', ...files.map((f) => './src/' + f)],
  }),
);
if (!existsSync(path.join(process.cwd(), 'dist', 'src', 'keep.js'))) {
  process.exit(1);
}
`);
    // Initial clean build
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    writeFileSync(path.join(pkgDir, 'dist', 'sentinel.txt'), 'present');

    // Healthy incremental build preserves sentinel
    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', 'sentinel.txt'))).toBe(true);
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'remove.js'))).toBe(
      true,
    );

    // Deleting a source file listed in tsconfig.tsbuildinfo triggers a clean
    // rebuild that removes both the sentinel and the orphan dist/src/remove.js.
    rmSync(path.join(pkgDir, 'src', 'remove.ts'));
    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', 'sentinel.txt'))).toBe(false);
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'remove.js'))).toBe(
      false,
    );
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'keep.js'))).toBe(true);
  });

  it('prunes stale copied markdown assets on incremental builds', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
mkdirSync(path.join(process.cwd(), 'dist', 'src'), { recursive: true });
writeFileSync(path.join(process.cwd(), 'dist', 'index.js'), 'export {};\\n');
writeFileSync(
  path.join(process.cwd(), 'tsconfig.tsbuildinfo'),
  JSON.stringify({ fileNames: ['./src/keep.ts', './src/remove.ts'] }),
);
`);
    writeFileSync(
      path.join(pkgDir, 'src', 'notes.md'),
      '# Notes\n\nUpdated docs.\n',
    );
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'notes.md'))).toBe(true);

    rmSync(path.join(pkgDir, 'src', 'notes.md'));
    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'notes.md'))).toBe(
      false,
    );
  });

  it('compares recorded dist outputs against disk before trusting an incremental build', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (existsSync(path.join(process.cwd(), 'tsconfig.tsbuildinfo'))) {
  // Healthy incremental invocation is a no-op; missing outputs must have been
  // caught before reaching here.
  process.exit(0);
}
mkdirSync(path.join(process.cwd(), 'dist'), { recursive: true });
writeFileSync(path.join(process.cwd(), 'dist', 'index.js'), 'export {};\\n');
writeFileSync(path.join(process.cwd(), 'dist', 'extra.js'), 'export {};\\n');
writeFileSync(
  path.join(process.cwd(), 'tsconfig.tsbuildinfo'),
  JSON.stringify({ fileNames: ['./src/keep.ts', './src/remove.ts'] }),
);
`);
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    expect(existsSync(path.join(pkgDir, 'dist', 'index.js'))).toBe(true);

    // Delete one emitted output: manifest verification must force a clean
    // rebuild instead of letting tsc --build consider the project up to date.
    rmSync(path.join(pkgDir, 'dist', 'extra.js'));
    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', 'extra.js'))).toBe(true);
    expect(existsSync(path.join(pkgDir, 'dist', 'index.js'))).toBe(true);
  });

  it('falls back to a clean rebuild when incremental tsc --build emits TS5055', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (existsSync(path.join(process.cwd(), 'tsconfig.tsbuildinfo'))) {
  process.stderr.write('error TS5055: Cannot write file because it would overwrite input file.\\n');
  process.exit(2);
}
mkdirSync(path.join(process.cwd(), 'dist'), { recursive: true });
writeFileSync(path.join(process.cwd(), 'dist', 'index.js'), 'export {};\\n');
writeFileSync(
  path.join(process.cwd(), 'tsconfig.tsbuildinfo'),
  JSON.stringify({ fileNames: ['./src/keep.ts', './src/remove.ts'] }),
);
`);
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    writeFileSync(path.join(pkgDir, 'dist', 'stale.js'), 'stale');

    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', 'stale.js'))).toBe(false);
    expect(existsSync(path.join(pkgDir, 'dist', 'index.js'))).toBe(true);
  });

  it('streams oversized tsc diagnostics and retries cleanly on TS5055', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (existsSync(path.join(process.cwd(), 'tsconfig.tsbuildinfo'))) {
  for (let i = 0; i < 20000; i++) {
    process.stderr.write('diag line ' + i + ' padding padding padding padding padding padding padding\\n');
  }
  process.stderr.write('error TS5055: Cannot write file.\\nCOMPOSITE_STREAM_TAIL\\n');
  await new Promise((resolve) => process.stderr.write('', resolve));
  process.exit(2);
}
mkdirSync(path.join(process.cwd(), 'dist'), { recursive: true });
writeFileSync(path.join(process.cwd(), 'dist', 'index.js'), 'export {};\\n');
writeFileSync(
  path.join(process.cwd(), 'tsconfig.tsbuildinfo'),
  JSON.stringify({ fileNames: ['./src/keep.ts', './src/remove.ts'] }),
);
`);
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    const result = spawnSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('COMPOSITE_STREAM_TAIL');
    expect(result.stderr).toContain('retrying clean build');
    expect(existsSync(path.join(pkgDir, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(path.join(pkgDir, 'dist', '.last_build'))).toBe(true);
    expect(
      JSON.parse(
        readFileSync(
          path.join(
            tmp,
            '.qwen',
            'cache',
            'build-package',
            'packages__demo.json',
          ),
          'utf8',
        ),
      ).version,
    ).toBe(2);
  });

  it('cleans orphan outputs when tsconfig changes while old sources remain on disk', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const pkg = process.cwd();
const buildInfo = path.join(pkg, 'tsconfig.tsbuildinfo');
if (existsSync(buildInfo)) {
  // Incremental no-op: stale emit from the previous tsconfig must not survive
  // a clean fallback when the config digest changes.
  process.exit(0);
}
const config = JSON.parse(readFileSync(path.join(pkg, 'tsconfig.json'), 'utf8'));
const distDir = path.join(pkg, 'dist', 'src');
mkdirSync(distDir, { recursive: true });
for (const file of config.files) {
  const out = path.basename(file).replace(/\\.ts$/, '.js');
  writeFileSync(path.join(distDir, out), 'export {};\\n');
}
writeFileSync(
  buildInfo,
  JSON.stringify({ fileNames: config.files.map((f) => './' + f) }),
);
`);
    writeFileSync(
      path.join(pkgDir, 'tsconfig.json'),
      JSON.stringify({ files: ['src/keep.ts', 'src/remove.ts'] }),
    );
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'remove.js'))).toBe(
      true,
    );
    writeFileSync(path.join(pkgDir, 'dist', 'sentinel.txt'), 'present');

    // Keep src/remove.ts on disk but stop including it in tsconfig.
    writeFileSync(
      path.join(pkgDir, 'tsconfig.json'),
      JSON.stringify({ files: ['src/keep.ts'] }),
    );
    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', 'sentinel.txt'))).toBe(false);
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'remove.js'))).toBe(
      false,
    );
    expect(existsSync(path.join(pkgDir, 'dist', 'src', 'keep.js'))).toBe(true);
  });

  it('removes the completion marker before incremental emit and recovers after failure', () => {
    const { pkgDir, buildScript, env } = setupStubPackage(`
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const pkg = process.cwd();
const buildInfo = path.join(pkg, 'tsconfig.tsbuildinfo');
if (existsSync(buildInfo)) {
  const modePath = path.join(pkg, 'mode.txt');
  const mode = existsSync(modePath) ? readFileSync(modePath, 'utf8').trim() : '';
  if (mode === 'plain') {
    for (let i = 0; i < 20000; i++) {
      process.stderr.write('plain diag ' + i + ' padding padding padding padding padding padding\\n');
    }
    process.stderr.write('PLAIN_FAIL_TAIL\\n');
    await new Promise((resolve) => process.stderr.write('', resolve));
    process.exit(1);
  }
  process.exit(0);
}
mkdirSync(path.join(pkg, 'dist'), { recursive: true });
writeFileSync(path.join(pkg, 'dist', 'index.js'), 'export {};\\n');
writeFileSync(
  buildInfo,
  JSON.stringify({ fileNames: ['./src/keep.ts', './src/remove.ts'] }),
);
`);
    execFileSync(process.execPath, [buildScript], { cwd: pkgDir, env });
    writeFileSync(path.join(pkgDir, 'mode.txt'), 'plain');

    const failed = spawnSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(failed.error).toBeUndefined();
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('PLAIN_FAIL_TAIL');
    expect(existsSync(path.join(pkgDir, 'dist', '.last_build'))).toBe(false);

    rmSync(path.join(pkgDir, 'mode.txt'));
    execFileSync(process.execPath, [buildScript], {
      cwd: pkgDir,
      env: { ...env, QWEN_INCREMENTAL_BUILD: '1' },
    });
    expect(existsSync(path.join(pkgDir, 'dist', '.last_build'))).toBe(true);
    expect(existsSync(path.join(pkgDir, 'dist', 'index.js'))).toBe(true);
  });
});
