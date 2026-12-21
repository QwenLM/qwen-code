/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';
import type { Settings } from './settings.js';

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
  getTrustFileDecisionBelowIdeRoot: vi.fn(() => undefined),
}));

// A one-shot run denies the write tools because nobody can answer a prompt.
// The loader records which deny entries it added itself, as opposed to the
// ones the user configured, so the core can tell the two apart (#15597).
describe('what the loader records as its own exclusions', () => {
  const originalIsTTY = process.stdin.isTTY;
  let workspace: string;

  beforeEach(() => {
    // Non-interactive: the record is written for a one-shot run only.
    process.stdin.isTTY = false;
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-implicit-'));
    vi.stubEnv(
      'QWEN_CODE_TRUSTED_FOLDERS_PATH',
      path.join(workspace, 'trustedFolders.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(workspace, 'system.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(workspace, 'defaults.json'),
    );
  });

  afterEach(() => {
    process.stdin.isTTY = originalIsTTY;
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const recorded = async (settings: Settings, ...args: string[]) => {
    process.argv = ['node', 'script.js', ...args];
    const config = await loadCliConfig(
      settings,
      await parseArguments(),
      workspace,
      [],
    );
    return config.getImplicitExcludeTools();
  };

  it('records the tools it denies, and only those', async () => {
    const { SHELL, MONITOR, EDIT, WRITE_FILE } = ToolNames;
    expect(await recorded({}, '-p', 'test')).toEqual([
      SHELL,
      MONITOR,
      EDIT,
      WRITE_FILE,
    ]);
    // The file tools are not denied in auto-edit, so none is recorded.
    expect(
      await recorded({}, '--approval-mode', 'auto-edit', '-p', 'test'),
    ).toEqual([SHELL, MONITOR]);
    // An allowed tool is not denied, so it is not recorded either.
    expect(
      await recorded({}, '--allowed-tools', 'write_file', '-p', 'test'),
    ).toEqual([SHELL, MONITOR, EDIT]);
  });

  // A deny the user wrote under another name, or as the category that
  // covers the tool, is not the host's either.
  it('leaves a tool the user already denied out of the record', async () => {
    const { SHELL, MONITOR, EDIT } = ToolNames;
    expect(
      await recorded({ permissions: { deny: ['edit'] } }, '-p', 'test'),
    ).toEqual([SHELL, MONITOR]);
    expect(
      await recorded({ permissions: { deny: ['Write'] } }, '-p', 'test'),
    ).toEqual([SHELL, MONITOR, EDIT]);
  });
});
