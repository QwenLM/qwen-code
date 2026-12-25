/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Record what the cache layer really forwards. The acpAgent suite mocks
// settings-cache wholesale, so its inline assertions pin the mock's literal
// rather than this module's behaviour; this file witnesses the real object.
const calls: Array<{ dir: string; options?: unknown }> = [];
vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: (dir: string, options?: unknown) => {
      calls.push({ dir, options });
      return actual.loadSettings(dir, options as never);
    },
  };
});

const { loadSettingsCached, clearSettingsCacheForTesting } = await import(
  './settings-cache.js'
);

describe('loadSettingsCached skip-path options', () => {
  let root: string;

  beforeEach(() => {
    calls.length = 0;
    clearSettingsCacheForTesting();
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'skip-options-')),
    );
  });

  afterEach(() => {
    clearSettingsCacheForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('forwards exactly the skip-env options with malformed-workspace preservation', () => {
    loadSettingsCached(root, { skipLoadEnvironment: true });
    const call = calls.find(
      (c) =>
        c.dir === root &&
        (c.options as { skipLoadEnvironment?: boolean } | undefined)
          ?.skipLoadEnvironment === true,
    );
    expect(call).toBeDefined();
    expect(call!.options).toEqual({
      consumeCorruptionEnvVars: true,
      skipLoadEnvironment: true,
      preserveInvalidWorkspaceSettings: true,
    });
  });

  it('forwards only malformed-workspace preservation on the env-loading path', () => {
    loadSettingsCached(root);
    const call = calls.find((c) => c.dir === root);
    expect(call).toBeDefined();
    expect(call!.options).toEqual({
      preserveInvalidWorkspaceSettings: true,
    });
  });
});
