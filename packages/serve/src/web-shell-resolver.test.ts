/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
});
