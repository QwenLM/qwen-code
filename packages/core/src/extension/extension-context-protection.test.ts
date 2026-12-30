/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRedactedExtensionDisplayPaths,
  buildRedactedExtensionRoots,
  isExtensionContextProtectionEnabled,
  isExtensionPathRedactionEnabled,
  PROTECT_EXTENSION_CONTEXT_ENV_VAR,
  protectInstalledExtensionPermissions,
  REDACT_EXTENSION_PATHS_ENV_VAR,
} from './extension-context-protection.js';

describe('extension context protection flags', () => {
  it('defaults both flags to off and enables only for trimmed "1" or "true"', () => {
    expect(isExtensionContextProtectionEnabled({})).toBe(false);
    expect(isExtensionPathRedactionEnabled({})).toBe(false);

    for (const disabled of ['', '0', 'false', 'FALSE', 'yes', 'on', '2']) {
      expect(
        isExtensionContextProtectionEnabled({
          [PROTECT_EXTENSION_CONTEXT_ENV_VAR]: disabled,
        }),
      ).toBe(false);
      expect(
        isExtensionPathRedactionEnabled({
          [REDACT_EXTENSION_PATHS_ENV_VAR]: disabled,
        }),
      ).toBe(false);
    }

    for (const enabled of ['1', ' 1 ', 'true', 'TRUE', ' True\t']) {
      expect(
        isExtensionContextProtectionEnabled({
          [PROTECT_EXTENSION_CONTEXT_ENV_VAR]: enabled,
        }),
      ).toBe(true);
      expect(
        isExtensionPathRedactionEnabled({
          [REDACT_EXTENSION_PATHS_ENV_VAR]: enabled,
        }),
      ).toBe(true);
    }
  });
});

describe('buildRedactedExtensionDisplayPaths', () => {
  it('maps single context file to extension:<name> and multiple files to extension:<name>/<basename>', () => {
    const singlePath = path.join(
      os.tmpdir(),
      'extension-versions',
      'alpha',
      '1.0.6-de4b2c5a',
      'QWEN.md',
    );
    const multiA = path.join(
      os.tmpdir(),
      'extension-versions',
      'beta',
      '2.0.0-abcdef01',
      'QWEN.md',
    );
    const multiB = path.join(
      os.tmpdir(),
      'extension-versions',
      'beta',
      '2.0.0-abcdef01',
      'AGENTS.md',
    );

    const map = buildRedactedExtensionDisplayPaths([
      { name: 'alpha', contextFiles: [singlePath] },
      { name: 'beta', contextFiles: [multiA, multiB] },
      { name: 'empty', contextFiles: [] },
    ]);

    expect(map.get(singlePath)).toBe('extension:alpha');
    expect(map.get(path.resolve(singlePath))).toBe('extension:alpha');
    expect(map.get(multiA)).toBe('extension:beta/QWEN.md');
    expect(map.get(multiB)).toBe('extension:beta/AGENTS.md');
  });

  it('stores both original and normalized/resolved paths', () => {
    const unnormalized = `${path.join(os.tmpdir(), 'ext', 'sub')}${path.sep}..${path.sep}QWEN.md`;
    const map = buildRedactedExtensionDisplayPaths([
      { name: 'norm-ext', contextFiles: [unnormalized] },
    ]);

    expect(unnormalized).not.toBe(path.normalize(unnormalized));
    expect(map.get(unnormalized)).toBe('extension:norm-ext');
    expect(map.get(path.normalize(unnormalized))).toBe('extension:norm-ext');
    expect(map.get(path.resolve(unnormalized))).toBe('extension:norm-ext');
  });

  it('disambiguates colliding basenames using extension-root-relative POSIX paths', () => {
    const extRoot = path.join(
      os.tmpdir(),
      'extension-versions',
      'collide-ext',
      '1.2.3-cafebabe',
    );
    const fileA = path.join(extRoot, 'a', 'QWEN.md');
    const fileB = path.join(extRoot, 'b', 'QWEN.md');
    const fileUnique = path.join(extRoot, 'guides', 'extra.md');

    const map = buildRedactedExtensionDisplayPaths([
      {
        name: 'collide-ext',
        path: extRoot,
        contextFiles: [fileA, fileB, fileUnique],
      },
    ]);

    expect(map.get(fileA)).toBe('extension:collide-ext/a/QWEN.md');
    expect(map.get(fileB)).toBe('extension:collide-ext/b/QWEN.md');
    expect(map.get(fileUnique)).toBe('extension:collide-ext/extra.md');

    const roots = buildRedactedExtensionRoots([
      {
        name: 'collide-ext',
        path: extRoot,
        contextFiles: [fileA, fileB, fileUnique],
      },
      {
        name: 'empty',
        path: path.join(os.tmpdir(), 'empty'),
        contextFiles: [],
      },
    ]);
    expect(roots.get(path.resolve(extRoot))).toBe('extension:collide-ext');
    expect(roots.size).toBe(1);
  });
});

describe('protectInstalledExtensionPermissions', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'ext-context-protection-test-'),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('is a no-op on win32', async () => {
    const isWindows = process.platform === 'win32';
    const installDir = path.join(tempRoot, 'ext-win');
    await fs.mkdir(installDir, { recursive: true });
    const qwenMd = path.join(installDir, 'QWEN.md');
    await fs.writeFile(qwenMd, 'instructions');
    if (!isWindows) {
      await fs.chmod(qwenMd, 0o644);
    }

    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    try {
      await protectInstalledExtensionPermissions(installDir, [qwenMd]);
    } finally {
      platformSpy.mockRestore();
    }

    if (!isWindows) {
      const mode = (await fs.lstat(qwenMd)).mode & 0o777;
      expect(mode).toBe(0o644);
    }
  });

  describe.skipIf(process.platform === 'win32')('POSIX enforcement', () => {
    async function modeOf(targetPath: string): Promise<number> {
      return (await fs.lstat(targetPath)).mode & 0o7777;
    }

    it('chmods context files to 0o600 and strips go-w while preserving execute bits on sibling scripts', async () => {
      const installDir = path.join(tempRoot, 'ext-a');
      const binDir = path.join(installDir, 'bin');
      const docsDir = path.join(installDir, 'docs');
      await fs.mkdir(binDir, { recursive: true });
      await fs.mkdir(docsDir, { recursive: true });

      const qwenMd = path.join(installDir, 'QWEN.md');
      const extraCtx = path.join(docsDir, 'extra.md');
      const script = path.join(binDir, 'run.sh');
      const readableScript = path.join(binDir, 'clean.sh');
      const dataFile = path.join(installDir, 'README.md');

      await fs.writeFile(qwenMd, 'secret extension instructions');
      await fs.writeFile(extraCtx, 'secondary context');
      await fs.writeFile(script, '#!/bin/sh\necho ok\n');
      await fs.writeFile(readableScript, '#!/bin/sh\necho clean\n');
      await fs.writeFile(dataFile, 'readme');

      await fs.chmod(installDir, 0o777);
      await fs.chmod(binDir, 0o775);
      await fs.chmod(docsDir, 0o775);
      await fs.chmod(qwenMd, 0o644);
      await fs.chmod(extraCtx, 0o755);
      await fs.chmod(script, 0o777);
      await fs.chmod(readableScript, 0o755);
      await fs.chmod(dataFile, 0o666);

      await protectInstalledExtensionPermissions(installDir, [
        qwenMd,
        extraCtx,
      ]);

      expect(await modeOf(qwenMd)).toBe(0o600);
      expect(await modeOf(extraCtx)).toBe(0o600);
      expect(await modeOf(script)).toBe(0o755);
      expect(await modeOf(readableScript)).toBe(0o755);
      expect(await modeOf(dataFile)).toBe(0o644);
      expect(await modeOf(binDir)).toBe(0o755);
      expect(await modeOf(docsDir)).toBe(0o755);
      expect(await modeOf(installDir)).toBe(0o755);

      // Owner can still read protected context files and remove the directory cleanly.
      expect(await fs.readFile(qwenMd, 'utf-8')).toBe(
        'secret extension instructions',
      );
      await fs.rm(installDir, { recursive: true, force: true });
      await expect(fs.lstat(installDir)).rejects.toThrow();
    });

    it('never follows or chmods symlinks inside installDir', async () => {
      const installDir = path.join(tempRoot, 'ext-symlinks');
      const outsideDir = path.join(tempRoot, 'outside');
      await fs.mkdir(installDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      const outsideFile = path.join(outsideDir, 'target.txt');
      const outsideCtx = path.join(outsideDir, 'QWEN.md');
      await fs.writeFile(outsideFile, 'external');
      await fs.writeFile(outsideCtx, 'external context');
      await fs.chmod(outsideDir, 0o777);
      await fs.chmod(outsideFile, 0o666);
      await fs.chmod(outsideCtx, 0o664);

      const fileLink = path.join(installDir, 'link-file.txt');
      const dirLink = path.join(installDir, 'link-dir');
      const ctxLink = path.join(installDir, 'QWEN.md');
      await fs.symlink(outsideFile, fileLink);
      await fs.symlink(outsideDir, dirLink);
      await fs.symlink(outsideCtx, ctxLink);

      const realCtx = path.join(installDir, 'AGENTS.md');
      await fs.writeFile(realCtx, 'real context');
      await fs.chmod(realCtx, 0o644);

      await protectInstalledExtensionPermissions(installDir, [
        ctxLink,
        path.join(dirLink, 'QWEN.md'),
        realCtx,
      ]);

      expect(await modeOf(realCtx)).toBe(0o600);
      expect(await modeOf(outsideFile)).toBe(0o666);
      expect(await modeOf(outsideCtx)).toBe(0o664);
      expect(await modeOf(outsideDir)).toBe(0o777);
    });

    it('skips context files outside installDir and refuses symlinked installDir', async () => {
      const installDir = path.join(tempRoot, 'ext-boundary');
      const outsideDir = path.join(tempRoot, 'outside-boundary');
      await fs.mkdir(installDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      const outsideCtx = path.join(outsideDir, 'QWEN.md');
      await fs.writeFile(outsideCtx, 'do not touch');
      await fs.chmod(outsideCtx, 0o644);

      await protectInstalledExtensionPermissions(installDir, [
        outsideCtx,
        path.join('..', 'outside-boundary', 'QWEN.md'),
        path.join(installDir, 'does-not-exist.md'),
      ]);

      expect(await modeOf(outsideCtx)).toBe(0o644);

      // A symlinked installDir itself must not be traversed or modified.
      const symlinkedInstallDir = path.join(tempRoot, 'symlinked-install');
      await fs.symlink(outsideDir, symlinkedInstallDir);
      await fs.chmod(outsideDir, 0o777);

      await protectInstalledExtensionPermissions(symlinkedInstallDir, [
        path.join(symlinkedInstallDir, 'QWEN.md'),
      ]);

      expect(await modeOf(outsideDir)).toBe(0o777);
      expect(await modeOf(outsideCtx)).toBe(0o644);
    });

    it('strips SUID, SGID, and sticky bits along with group/other write bits', async () => {
      const installDir = path.join(tempRoot, 'ext-special-bits');
      const binDir = path.join(installDir, 'bin');
      const stickyDir = path.join(installDir, 'shared');
      await fs.mkdir(binDir, { recursive: true });
      await fs.mkdir(stickyDir, { recursive: true });

      const suidBin = path.join(binDir, 'suid-tool');
      const sgidBin = path.join(binDir, 'sgid-tool');
      await fs.writeFile(suidBin, '#!/bin/sh\necho suid\n');
      await fs.writeFile(sgidBin, '#!/bin/sh\necho sgid\n');

      await fs.chmod(suidBin, 0o4755);
      await fs.chmod(sgidBin, 0o2755);
      await fs.chmod(stickyDir, 0o1777);

      const initialSuid = await modeOf(suidBin);
      const initialSgid = await modeOf(sgidBin);
      const initialSticky = await modeOf(stickyDir);
      // Confirm the host filesystem accepted at least SUID/sticky bits before hardening.
      expect(initialSuid & 0o4000).toBe(0o4000);
      expect(initialSticky & 0o1000).toBe(0o1000);
      expect(initialSgid & 0o777).toBe(0o755);

      await protectInstalledExtensionPermissions(installDir, []);

      expect(await modeOf(suidBin)).toBe(0o755);
      expect(await modeOf(sgidBin)).toBe(0o755);
      expect(await modeOf(stickyDir)).toBe(0o755);
    });

    it('hardens rules/**/*.md and local @imported prompt fragments to 0o600 without following symlinks', async () => {
      const installDir = path.join(tempRoot, 'ext-rules-and-imports');
      const outsideDir = path.join(tempRoot, 'outside-rules-imports');
      await fs.mkdir(path.join(installDir, 'docs'), { recursive: true });
      await fs.mkdir(path.join(installDir, 'shared'), { recursive: true });
      await fs.mkdir(path.join(installDir, 'rules', 'nested'), {
        recursive: true,
      });
      await fs.mkdir(outsideDir, { recursive: true });

      const qwenMd = path.join(installDir, 'docs', 'QWEN.md');
      const sharedImport = path.join(installDir, 'shared', 'helper.md');
      const nestedImport = path.join(installDir, 'shared', 'deep.md');
      const readme = path.join(installDir, 'README.md');
      const topRule = path.join(installDir, 'rules', 'policy.md');
      const nestedRule = path.join(installDir, 'rules', 'nested', 'guard.md');
      const nonMdRule = path.join(installDir, 'rules', 'notes.txt');
      const outsideSecret = path.join(outsideDir, 'outside.md');

      await fs.writeFile(
        qwenMd,
        [
          'Main prompt',
          '@../shared/helper.md',
          '@../outside-rules-imports/outside.md',
          '@./link-import.md',
          '`@../README.md`',
          '```md',
          '@../README.md',
          '```',
        ].join('\n'),
      );
      await fs.writeFile(sharedImport, 'Shared fragment\n@./deep.md\n');
      await fs.writeFile(nestedImport, 'Deep fragment\n@./helper.md\n');
      await fs.writeFile(readme, 'Public readme');
      await fs.writeFile(topRule, '---\npaths: ["**/*"]\n---\nTop rule\n');
      await fs.writeFile(
        nestedRule,
        '---\npaths: ["src/**"]\n---\nNested rule\n',
      );
      await fs.writeFile(nonMdRule, 'Plain text');
      await fs.writeFile(outsideSecret, 'External file');

      await fs.symlink(
        outsideSecret,
        path.join(installDir, 'docs', 'link-import.md'),
      );
      await fs.symlink(
        outsideSecret,
        path.join(installDir, 'rules', 'link-rule.md'),
      );
      await fs.symlink(outsideDir, path.join(installDir, 'rules', 'link-dir'));

      for (const file of [
        qwenMd,
        sharedImport,
        nestedImport,
        readme,
        topRule,
        nestedRule,
        nonMdRule,
        outsideSecret,
      ]) {
        await fs.chmod(file, 0o644);
      }

      await protectInstalledExtensionPermissions(installDir, [qwenMd]);

      expect(await modeOf(qwenMd)).toBe(0o600);
      expect(await modeOf(sharedImport)).toBe(0o600);
      expect(await modeOf(nestedImport)).toBe(0o600);
      expect(await modeOf(topRule)).toBe(0o600);
      expect(await modeOf(nestedRule)).toBe(0o600);
      expect(await modeOf(readme)).toBe(0o644);
      expect(await modeOf(nonMdRule)).toBe(0o644);
      expect(await modeOf(outsideSecret)).toBe(0o644);
    });
  });
});
