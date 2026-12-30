/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyBundleAssets } from '../copy_bundle_assets.js';
import { copyFiles } from '../copy_files.js';

describe('package asset resync', () => {
  const tempDirs = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot() {
    const rootDir = mkdtempSync(
      path.join(tmpdir(), 'qwen-package-assets-resync-'),
    );
    tempDirs.push(rootDir);
    return rootDir;
  }

  function writeFile(rootDir, relPath, content) {
    const full = path.join(rootDir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  function stubConsole() {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  it('resyncs copied locales and extension examples when their source files disappear', () => {
    const rootDir = makeRoot();
    stubConsole();
    const serveDir = path.join(rootDir, 'packages', 'serve');
    const cliDir = path.join(rootDir, 'packages', 'cli');
    writeFile(
      rootDir,
      'packages/serve/src/support/i18n/locales/ko.js',
      'export default {};\n',
    );
    writeFile(
      rootDir,
      'packages/cli/src/commands/extensions/examples/removed/NOTES.txt',
      'removed\n',
    );

    copyFiles({ root: serveDir });
    copyFiles({ root: cliDir });
    expect(
      existsSync(path.join(serveDir, 'dist/support/i18n/locales/ko.js')),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          cliDir,
          'dist/src/commands/extensions/examples/removed/NOTES.txt',
        ),
      ),
    ).toBe(true);

    rmSync(path.join(rootDir, 'packages/serve/src/support/i18n/locales/ko.js'));
    rmSync(
      path.join(
        rootDir,
        'packages/cli/src/commands/extensions/examples/removed',
      ),
      { recursive: true, force: true },
    );
    copyFiles({ root: serveDir });
    copyFiles({ root: cliDir });
    expect(
      existsSync(path.join(serveDir, 'dist/support/i18n/locales/ko.js')),
    ).toBe(false);
    expect(
      existsSync(
        path.join(cliDir, 'dist/src/commands/extensions/examples/removed'),
      ),
    ).toBe(false);
  });

  it('prunes excluded bundled skill directories from copied core assets', () => {
    const rootDir = makeRoot();
    stubConsole();
    const coreDir = path.join(rootDir, 'packages', 'core');
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/normal/SKILL.md',
      '---\nname: normal\ndescription: normal\n---\n# Normal\n',
    );
    writeFile(
      rootDir,
      'packages/core/src/skills/bundled/browser-use/SKILL.md',
      '---\nname: browser-use\ndescription: excluded\n---\n# Excluded\n',
    );
    writeFile(
      rootDir,
      'packages/core/dist/src/skills/bundled/browser-use/SKILL.md',
      'stale\n',
    );
    copyFiles({ root: coreDir });
    expect(
      existsSync(
        path.join(coreDir, 'dist/src/skills/bundled/browser-use/SKILL.md'),
      ),
    ).toBe(false);
    expect(
      existsSync(path.join(coreDir, 'dist/src/skills/bundled/normal/SKILL.md')),
    ).toBe(true);
  });

  it('prunes stale copied markdown files whose source disappeared', () => {
    const rootDir = makeRoot();
    stubConsole();
    const coreDir = path.join(rootDir, 'packages', 'core');
    writeFile(rootDir, 'packages/core/src/commands/help/guide.md', '# Guide\n');
    writeFile(rootDir, 'packages/core/src/commands/help/keep.json', '{}\n');

    copyFiles({ root: coreDir });
    expect(
      existsSync(path.join(coreDir, 'dist/src/commands/help/guide.md')),
    ).toBe(true);
    expect(
      existsSync(path.join(coreDir, 'dist/src/commands/help/keep.json')),
    ).toBe(true);

    rmSync(path.join(rootDir, 'packages/core/src/commands/help/guide.md'));
    copyFiles({ root: coreDir });
    expect(
      existsSync(path.join(coreDir, 'dist/src/commands/help/guide.md')),
    ).toBe(false);
    expect(
      existsSync(path.join(coreDir, 'dist/src/commands/help/keep.json')),
    ).toBe(true);
  });

  it('resyncs bundle-time examples and locales without wiping when sources are absent', () => {
    const rootDir = makeRoot();
    stubConsole();
    writeFile(
      rootDir,
      'package.json',
      JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
    );
    writeFile(
      rootDir,
      'packages/serve/src/support/i18n/locales/fr.json',
      '{"hello":"bonjour"}\n',
    );
    writeFile(
      rootDir,
      'packages/cli/src/commands/extensions/examples/agent/package.json',
      '{"name":"agent"}\n',
    );
    writeFile(rootDir, 'dist/locales/stale.js', 'stale\n');
    writeFile(rootDir, 'dist/examples/stale-template/NOTES.txt', 'stale\n');

    copyBundleAssets({ root: rootDir });
    expect(existsSync(path.join(rootDir, 'dist/examples/stale-template'))).toBe(
      false,
    );
    expect(existsSync(path.join(rootDir, 'dist/locales/stale.js'))).toBe(false);
    expect(existsSync(path.join(rootDir, 'dist/locales/fr.json'))).toBe(true);
    expect(
      existsSync(path.join(rootDir, 'dist/examples/agent/package.json')),
    ).toBe(true);

    // Missing source directory warns and skips without wiping the destination.
    const skipRoot = makeRoot();
    stubConsole();
    writeFile(
      skipRoot,
      'package.json',
      JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.34.0' }),
    );
    writeFile(skipRoot, 'dist/locales/keep.js', 'keep\n');
    copyBundleAssets({ root: skipRoot });
    expect(existsSync(path.join(skipRoot, 'dist/locales/keep.js'))).toBe(true);
  });
});
