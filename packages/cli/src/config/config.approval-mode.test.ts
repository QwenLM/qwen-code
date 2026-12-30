/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { isWorkspaceTrusted } from '@qwen-code/settings/config/trustedFolders.js';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
  getTrustFileDecisionBelowIdeRoot: vi.fn(() => undefined),
}));

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof import('os')>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
  };
});

describe('loadCliConfig ACP interactive & approval mode', () => {
  const originalArgv = process.argv;
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(os.homedir).mockReturnValue('/mock/home/user');
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
    process.argv = ['node', 'script.js'];
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.stdin.isTTY = originalIsTTY;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps --acp non-interactive when stdin is not a TTY', async () => {
    // interactive means TTY/TUI, not "has a protocol consumer". ACP
    // permission frames come from the approval-mode default, not this flag.
    process.stdin.isTTY = false;
    process.argv = ['node', 'script.js', '--acp'];
    const argv = await parseArguments();
    const config = await loadCliConfig({}, argv, undefined, []);
    expect(config.isInteractive()).toBe(false);
    expect(config.getExperimentalZedIntegration()).toBe(true);
  });

  it('defaults --acp sessions to DEFAULT so the client receives session/request_permission', async () => {
    process.argv = ['node', 'script.js', '--acp'];
    const argv = await parseArguments();
    const config = await loadCliConfig({}, argv, undefined, []);
    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
  });

  it('honors --approval-mode on --acp sessions', async () => {
    process.argv = [
      'node',
      'script.js',
      '--acp',
      '--approval-mode',
      'auto-edit',
    ];
    const argv = await parseArguments();
    const config = await loadCliConfig({}, argv, undefined, []);
    expect(config.getApprovalMode()).toBe(ApprovalMode.AUTO_EDIT);
  });

  it('honors settings-sourced approvalMode on --acp sessions', async () => {
    process.argv = ['node', 'script.js', '--acp'];
    const argv = await parseArguments();
    const settings = {
      tools: { approvalMode: 'yolo' },
    } as unknown as Settings;
    const config = await loadCliConfig(settings, argv, undefined, []);
    expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
  });

  it('records an explicit --approval-mode default as an operator choice, even on ACP', async () => {
    process.argv = ['node', 'script.js', '--acp', '--approval-mode', 'default'];
    const argv = await parseArguments();
    const config = await loadCliConfig({}, argv, undefined, []);
    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(config.isApprovalModeExplicitlyChosen()).toBe(true);
  });

  it('does not mark the implicit ACP default or a settings-sourced mode as explicitly chosen', async () => {
    process.argv = ['node', 'script.js', '--acp'];
    const implicit = await loadCliConfig(
      {},
      await parseArguments(),
      undefined,
      [],
    );
    expect(implicit.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(implicit.isApprovalModeExplicitlyChosen()).toBe(false);

    const settings = {
      tools: { approvalMode: 'yolo' },
    } as unknown as Settings;
    const pinned = await loadCliConfig(
      settings,
      await parseArguments(),
      undefined,
      [],
    );
    expect(pinned.getApprovalMode()).toBe(ApprovalMode.YOLO);
    expect(pinned.isApprovalModeExplicitlyChosen()).toBe(false);
  });

  it('honors --approvalMode camelCase and marks it explicitly chosen', async () => {
    process.argv = ['node', 'script.js', '--approvalMode=default'];
    const argv = await parseArguments();
    const config = await loadCliConfig({}, argv, undefined, []);
    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(config.isApprovalModeExplicitlyChosen()).toBe(true);
  });

  it('marks --yolo and -y as explicitly chosen', async () => {
    for (const flag of ['--yolo', '-y']) {
      process.argv = ['node', 'script.js', flag];
      const config = await loadCliConfig(
        {},
        await parseArguments(),
        undefined,
        [],
      );
      expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
      expect(config.isApprovalModeExplicitlyChosen()).toBe(true);
    }
  });
});
