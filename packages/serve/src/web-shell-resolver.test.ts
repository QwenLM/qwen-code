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
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServeHost, setServeHost } from './host.js';
import { resolveWebShellDir } from './web-shell-resolver.js';

describe('resolveWebShellDir', () => {
  let tempRoot: string;
  let realExecPath: string;
  let realBunVersion: string | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'web-shell-resolver-'));
    realExecPath = process.execPath;
    realBunVersion = process.versions['bun'];
  });

  afterEach(() => {
    process.execPath = realExecPath;
    if (realBunVersion === undefined) {
      delete process.versions['bun'];
    } else {
      process.versions['bun'] = realBunVersion;
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetServeHost();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('resolves the packaged assets from the physical AOT installation', () => {
    const libDir = path.join(tempRoot, 'lib');
    const shellDir = path.join(libDir, 'web-shell');
    mkdirSync(path.join(shellDir, 'assets'), { recursive: true });
    writeFileSync(path.join(shellDir, 'index.html'), '<!doctype html>');
    process.execPath = path.join(libDir, 'qwen-aot');
    process.versions['bun'] = '1.5.0';
    vi.stubGlobal('Bun', { isStandaloneExecutable: true });

    // Inside the compiled application `import.meta.url` lives in Bun's virtual
    // filesystem, so only the physical installation can answer.
    expect(resolveWebShellDir()).toBe(shellDir);
  });

  it('uses the build of the repository on Node', () => {
    const shellDir = path.resolve(import.meta.dirname, '../../web-shell/dist');
    const built = existsSync(path.join(shellDir, 'index.html'));
    expect(resolveWebShellDir()).toBe(built ? shellDir : undefined);
  });

  it('asks a host that carries Web Shell to unpack it', () => {
    vi.stubEnv('QWEN_HOME', tempRoot);
    const unpackWebShell = vi.fn(() => '/unpacked');
    setServeHost({ getVersion: async () => '1', unpackWebShell });
    expect(resolveWebShellDir()).toBe('/unpacked');
    expect(unpackWebShell).toHaveBeenCalledWith(path.join(tempRoot, 'cache'));
  });

  it('serves the API only and says why when unpacking fails', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    setServeHost({
      getVersion: async () => '1',
      unpackWebShell: () => {
        throw new Error('disk full');
      },
    });
    expect(resolveWebShellDir()).toBeUndefined();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('cannot unpack Web Shell: disk full'),
    );
  });
});
