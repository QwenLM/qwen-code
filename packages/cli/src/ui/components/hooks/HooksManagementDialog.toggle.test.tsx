/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup } from 'ink-testing-library';
import type { Config } from '@qwen-code/qwen-code-core';
import { HooksManagementDialog } from './HooksManagementDialog.js';
import { renderWithProviders } from '../../../test-utils/render.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import type { Key } from '../../contexts/KeypressContext.js';
import { loadSettings } from '../../../config/settings.js';
import type { LoadedSettings } from '../../../config/settings.js';
import { computeHookKey } from '../../../config/hook-management.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../../test-utils/hook-settings-fixture.js';

vi.mock('../../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));
vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: { primary: 'white', secondary: 'gray', accent: 'cyan' },
    status: { success: 'green', error: 'red', warning: 'yellow' },
    border: { default: 'gray' },
  },
}));

const mockedUseKeypress = vi.mocked(useKeypress);

function createKey(name: string): Key {
  return {
    name,
    sequence: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
  };
}

async function pressKey(name: string): Promise<void> {
  const handler = mockedUseKeypress.mock.calls.at(-1)?.[0];
  expect(handler).toBeDefined();
  // Flush inside act so the next press reads the re-rendered selection.
  await act(async () => {
    handler!(createKey(name));
  });
}

const disabledOf = (settings: Record<string, unknown>): unknown =>
  (settings['hooks'] as Record<string, unknown> | undefined)?.['disabled'];

describe('HooksManagementDialog toggling', () => {
  let fixture: HookSettingsFixture;
  let settings: LoadedSettings;
  const onClose = vi.fn();
  const brokenCommand = '/Users/dev/.local/bin/notify';

  beforeEach(() => {
    vi.clearAllMocks();
    fixture = createHookSettingsFixture('hooks-dialog-');
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook(brokenCommand),
        commandHook('echo healthy'),
      ]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    mockedUseKeypress.mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanup();
    fixture.dispose();
  });

  const config = {
    getExtensions: () => [],
    getDisableAllHooks: () => false,
    getHookSystem: () => undefined,
    getSessionId: () => 'dialog-test',
    isProjectHooksPendingApproval: () => false,
    isProjectHooksRejected: () => false,
    getProjectHooks: () => undefined,
  } as unknown as Config;

  async function openFirstHandler() {
    const rendered = renderWithProviders(
      <HooksManagementDialog onClose={onClose} />,
      { settings, config },
    );
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('PreToolUse');
    });
    await pressKey('return');
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('PreToolUse - Matchers');
    });
    await pressKey('return');
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('Configured hooks:');
    });
    return rendered;
  }

  it('marks a broken hook in the handler list', async () => {
    const { lastFrame } = await openFirstHandler();
    expect(lastFrame()).toContain('[broken]');
    expect(lastFrame()).toContain('Space or d to toggle');
  });

  it('writes the selected hook key to the user scope on d', async () => {
    const { lastFrame } = await openFirstHandler();
    await pressKey('d');
    const key = computeHookKey(
      'PreToolUse',
      undefined,
      commandHook(brokenCommand) as unknown as HookConfig,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
      expect(lastFrame()).toContain('Hook disabled in user settings.');
      // The source column wraps, so assert the marker's distinctive fragment
      // rather than a contiguous run that crosses a line break.
      expect(lastFrame()).toContain('(hooks.disabled)');
    });
  });

  it('toggles back on a second press and keeps the sibling untouched', async () => {
    const { lastFrame } = await openFirstHandler();
    await pressKey('d');
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toHaveLength(1);
    });
    await pressKey('d');
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toBeUndefined();
      expect(lastFrame()).toContain('Hook enabled in user settings.');
    });
    const rawHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(
      (rawHooks['PreToolUse'] as Array<Record<string, unknown>>)[0]!['hooks'],
    ).toHaveLength(2);
  });

  it('toggles the second row with Space after moving down', async () => {
    await openFirstHandler();
    await pressKey('down');
    await pressKey('space');
    const key = computeHookKey(
      'PreToolUse',
      undefined,
      commandHook('echo healthy') as unknown as HookConfig,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
    });
  });

  it('keeps Escape walking back one step', async () => {
    const { lastFrame } = await openFirstHandler();
    await pressKey('escape');
    await vi.waitFor(() => {
      expect(lastFrame()).not.toContain('Configured hooks:');
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});
