/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeManagedRecoveryHandoff } from '@qwen-code/serve/managed-local-recovery.js';
import { ensureBinWrapper, recoverManagedUpdate } from './standalone-update.js';

describe.skipIf(process.platform === 'win32')('recoverManagedUpdate', () => {
  let temp: string;
  let root: string;
  let previous: string;
  let marker: string;
  let stamp: string;
  let originalExecPath: PropertyDescriptor | undefined;

  const writeInstall = (directory: string, version: string) => {
    fs.mkdirSync(path.join(directory, 'node', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'manifest.json'),
      JSON.stringify({
        name: '@qwen-code/qwen-code',
        version,
        target: `${process.platform}-${process.arch}`,
        runtime: 'node',
      }),
    );
    fs.writeFileSync(path.join(directory, 'node', 'bin', 'node'), '', {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(directory, 'lib', 'cli-entry.js'), '');
  };
  const identity = (directory: string) => {
    const { dev, ino, birthtimeMs } = fs.statSync(directory);
    return JSON.stringify({ dev, ino, birthtimeMs });
  };

  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recover-')));
    root = path.join(temp, 'local', 'lib', 'qwen-code');
    previous = `${root}.old`;
    writeInstall(root, '0.35.0');
    writeInstall(previous, '0.34.0');
    vi.stubEnv('QWEN_HOME', path.join(temp, 'home'));
    marker = path.join(
      temp,
      'home',
      'managed-runtime',
      '0.34.0',
      `${process.platform}-${process.arch}`,
      '.adopted-runtime',
    );
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '/source-b', { mode: 0o600 });
    stamp = createHash('sha256')
      .update(JSON.stringify([process.pid, identity(root), identity(previous)]))
      .digest('hex');
    originalExecPath = Object.getOwnPropertyDescriptor(process, 'execPath');
    Object.defineProperty(process, 'execPath', {
      value: path.join(root, 'node', 'bin', 'node'),
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalExecPath)
      Object.defineProperty(process, 'execPath', originalExecPath);
    vi.unstubAllEnvs();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it('restores the old install and marker and creates a launcher without bin/qwen', () => {
    const result = recoverManagedUpdate(
      encodeManagedRecoveryHandoff({
        stamp,
        adoptionMarker: {
          path: marker,
          content: '/source-b',
          previousContent: '/source-a',
        },
      }),
    );
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    expect(result).toEqual({ file: wrapper, args: [wrapper] });
    expect(fs.readFileSync(wrapper, 'utf8')).toContain(
      path.join(root, 'node', 'bin', 'node'),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
        .version,
    ).toBe('0.34.0');
    expect(fs.readFileSync(marker, 'utf8')).toBe('/source-a');
    const failed = `${root}.failed`;
    expect(
      JSON.parse(fs.readFileSync(path.join(failed, 'manifest.json'), 'utf8'))
        .version,
    ).toBe('0.35.0');
  });

  it('preserves Managed state added to the failed bundle after activation', () => {
    const failed = `${root}.failed`;
    writeInstall(failed, '0.33.0');
    const state = path.join(failed, 'data', 'state.json');
    fs.mkdirSync(path.dirname(state));
    fs.writeFileSync(state, '{}');
    expect(() => recoverManagedUpdate(stamp)).toThrow(
      'overlaps the standalone installation',
    );
    expect(fs.readFileSync(state, 'utf8')).toBe('{}');
    expect(fs.existsSync(previous)).toBe(true);
  });

  it('preserves a legacy failed directory whose manifest omits target', () => {
    const failed = `${root}.failed`;
    writeInstall(failed, '0.33.0');
    const manifestPath = path.join(failed, 'manifest.json');
    const legacy = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    delete legacy['target'];
    fs.writeFileSync(manifestPath, JSON.stringify(legacy));
    fs.writeFileSync(path.join(failed, 'keep.txt'), 'keep');
    recoverManagedUpdate(stamp);
    expect(fs.readFileSync(path.join(failed, 'keep.txt'), 'utf8')).toBe('keep');
    const preserved = fs
      .readdirSync(path.dirname(root))
      .filter((entry) => entry.startsWith('.qwen-failed-'));
    expect(preserved).toHaveLength(1);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(
            path.dirname(root),
            preserved[0]!,
            'bundle',
            'manifest.json',
          ),
          'utf8',
        ),
      ).version,
    ).toBe('0.35.0');
  });

  it('rejects an adoption marker outside the versioned runtime cache before restoring', () => {
    const outside = path.join(temp, 'outside', '.adopted-runtime');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, '/source-b', { mode: 0o600 });
    expect(() =>
      recoverManagedUpdate(
        encodeManagedRecoveryHandoff({
          stamp,
          adoptionMarker: {
            path: outside,
            content: '/source-b',
            previousContent: null,
          },
        }),
      ),
    ).toThrow('Invalid Managed recovery context');
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
        .version,
    ).toBe('0.35.0');
  });

  it('returns the launcher when the restored archive has one', () => {
    fs.mkdirSync(path.join(previous, 'bin'));
    fs.writeFileSync(
      path.join(previous, 'bin', 'qwen'),
      '#!/usr/bin/env sh\n',
      {
        mode: 0o755,
      },
    );
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: path.join(root, 'bin', 'qwen'),
      args: [path.join(root, 'bin', 'qwen')],
    });
  });

  it('prefers the PATH wrapper that targets the restored install', () => {
    fs.mkdirSync(path.join(previous, 'bin'));
    fs.writeFileSync(
      path.join(previous, 'bin', 'qwen'),
      '#!/usr/bin/env sh\n',
      {
        mode: 0o755,
      },
    );
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env sh\nexec '${root}/bin/qwen' "$@"\n`,
      { mode: 0o755 },
    );
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: wrapper,
      args: [wrapper],
    });
  });

  it('ignores a PATH wrapper that targets a sibling install', () => {
    const sibling = `${root}-beta`;
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env sh\nexec '${sibling}/bin/qwen' "$@"\n`,
      { mode: 0o755 },
    );
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: path.join(root, 'node', 'bin', 'node'),
      args: [
        path.join(root, 'node', 'bin', 'node'),
        path.join(root, 'lib', 'cli-entry.js'),
      ],
    });
  });

  it('creates a launcher when the restored bin/qwen is not executable', () => {
    fs.mkdirSync(path.join(previous, 'bin'));
    fs.writeFileSync(
      path.join(previous, 'bin', 'qwen'),
      '#!/usr/bin/env sh\n',
      {
        mode: 0o644,
      },
    );
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: wrapper,
      args: [wrapper],
    });
    expect(fs.readFileSync(wrapper, 'utf8')).toContain(
      path.join(root, 'node', 'bin', 'node'),
    );
  });

  it('replaces a stale PATH wrapper whose launcher the restored install removed', () => {
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env sh\nexec '${root}/bin/qwen' "$@"\n`,
      { mode: 0o755 },
    );
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: wrapper,
      args: [wrapper],
    });
    const content = fs.readFileSync(wrapper, 'utf8');
    expect(content).toContain(path.join(root, 'node', 'bin', 'node'));
    expect(content).toContain(path.join(root, 'lib', 'cli-entry.js'));
  });

  it('repairs a non-executable PATH wrapper that targets the restored install', () => {
    fs.mkdirSync(path.join(previous, 'bin'));
    fs.writeFileSync(
      path.join(previous, 'bin', 'qwen'),
      '#!/usr/bin/env sh\n',
      { mode: 0o755 },
    );
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env sh\nexec '${root}/bin/qwen' "$@"\n`,
      { mode: 0o644 },
    );
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: wrapper,
      args: [wrapper],
    });
    expect(fs.statSync(wrapper).mode & 0o111).not.toBe(0);
  });

  it('does not trust a wrapper whose launcherless target the restored archive lacks', () => {
    fs.rmSync(path.join(previous, 'lib', 'cli-entry.js'));
    fs.mkdirSync(path.join(previous, 'bin'));
    fs.writeFileSync(
      path.join(previous, 'bin', 'qwen'),
      '#!/usr/bin/env sh\n',
      { mode: 0o755 },
    );
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env sh\nQWEN_CODE_LAUNCHER_PATH='${wrapper}' exec '${root}/node/bin/node' '${root}/lib/cli-entry.js' "$@"\n`,
      { mode: 0o755 },
    );
    expect(recoverManagedUpdate(stamp)).toEqual({
      file: path.join(root, 'bin', 'qwen'),
      args: [path.join(root, 'bin', 'qwen')],
    });
  });

  it('recognizes a shell-quoted PATH wrapper containing a single quote', () => {
    const quotedRoot = path.join(temp, "O'Brien", 'local', 'lib', 'qwen-code');
    const quotedPrevious = `${quotedRoot}.old`;
    writeInstall(quotedRoot, '0.35.0');
    writeInstall(quotedPrevious, '0.34.0');
    fs.mkdirSync(path.join(quotedPrevious, 'bin'));
    fs.writeFileSync(
      path.join(quotedPrevious, 'bin', 'qwen'),
      '#!/usr/bin/env sh\n',
      { mode: 0o755 },
    );
    const wrapper = path.join(temp, "O'Brien", 'local', 'bin', 'qwen');
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    const escaped = quotedRoot.replace(/'/g, "'\\''");
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env sh\nexec '${escaped}/bin/qwen' "$@"\n`,
      { mode: 0o755 },
    );
    const quotedStamp = createHash('sha256')
      .update(
        JSON.stringify([
          process.pid,
          identity(quotedRoot),
          identity(quotedPrevious),
        ]),
      )
      .digest('hex');
    Object.defineProperty(process, 'execPath', {
      value: path.join(quotedRoot, 'node', 'bin', 'node'),
      configurable: true,
    });
    try {
      expect(recoverManagedUpdate(quotedStamp)).toEqual({
        file: wrapper,
        args: [wrapper],
      });
    } finally {
      Object.defineProperty(process, 'execPath', {
        value: path.join(root, 'node', 'bin', 'node'),
        configurable: true,
      });
    }
  });

  it('still relaunches the old install when another process changed the adoption marker', () => {
    fs.writeFileSync(marker, '/source-c', { mode: 0o600 });
    const wrapper = path.join(temp, 'local', 'bin', 'qwen');
    expect(
      recoverManagedUpdate(
        encodeManagedRecoveryHandoff({
          stamp,
          adoptionMarker: {
            path: marker,
            content: '/source-b',
            previousContent: '/source-a',
          },
        }),
      ),
    ).toEqual({ file: wrapper, args: [wrapper] });
    expect(fs.readFileSync(marker, 'utf8')).toBe('/source-c');
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
        .version,
    ).toBe('0.34.0');
  });
});

describe.skipIf(process.platform === 'win32')('ensureBinWrapper', () => {
  it('flags a non-executable symlink wrapper for attention', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-symlink-'));
    try {
      const libDir = path.join(tempDir, '.local', 'lib');
      const standaloneDir = path.join(libDir, 'qwen-code');
      const binDir = path.join(tempDir, '.local', 'bin');
      const launcher = path.join(standaloneDir, 'bin', 'qwen');
      fs.mkdirSync(path.dirname(launcher), { recursive: true });
      fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 });
      fs.mkdirSync(binDir, { recursive: true });
      const target = path.join(binDir, 'qwen-target');
      fs.writeFileSync(target, `#!/usr/bin/env sh\nexec '${launcher}' "$@"\n`, {
        mode: 0o644,
      });
      fs.symlinkSync(target, path.join(binDir, 'qwen'));
      const originalHome = process.env['HOME'];
      const originalShell = process.env['SHELL'];
      process.env['HOME'] = tempDir;
      process.env['SHELL'] = '/bin/zsh';
      try {
        const artifacts = ensureBinWrapper(standaloneDir, 'linux-x64');
        expect(artifacts.wrapperNeedsAttention).toBe(true);
        expect(artifacts.wrapperCreated).toBe(false);
      } finally {
        process.env['HOME'] = originalHome;
        process.env['SHELL'] = originalShell;
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
