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
import {
  collectManagedHooks,
  computeHookKey,
} from '../../../config/hook-management.js';
import { toggleHookFromDialog } from './hook-toggle.js';
import {
  HookEventName,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { DISPLAY_HOOK_EVENTS } from './constants.js';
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

vi.mock('./hook-toggle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hook-toggle.js')>();
  return {
    ...actual,
    toggleHookFromDialog: vi.fn(actual.toggleHookFromDialog),
  };
});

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

  async function selectEventFromList(event: HookEventName): Promise<void> {
    const targetIndex = DISPLAY_HOOK_EVENTS.indexOf(event);
    expect(targetIndex).toBeGreaterThanOrEqual(0);
    for (let index = 0; index < targetIndex; index++) {
      await pressKey('down');
    }
    await pressKey('return');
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
      commandHook(brokenCommand) as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
      expect(lastFrame()).toContain('Hooks were saved, but reloading failed');
      expect(lastFrame()).toContain('no active hook system');
      // The source column wraps, so assert the marker's distinctive fragment
      // rather than a contiguous run that crosses a line break.
      expect(lastFrame()).toContain('(hooks.disabled)');
    });
  });

  it('persists the same raw placeholder key used by the CLI', async () => {
    vi.stubEnv('DIALOG_RAW_VALUE', 'expanded-value');
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('echo ${DIALOG_RAW_VALUE}', { name: 'raw-dialog' }),
      ]),
    });
    settings = loadSettings(fixture.workspace, { workspaceTrusted: true });
    await openFirstHandler();
    await pressKey('d');
    const rawKey = computeHookKey(
      commandHook('echo ${DIALOG_RAW_VALUE}') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    const resolvedKey = computeHookKey(
      commandHook('echo expanded-value') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    expect(rawKey).not.toBe(resolvedKey);
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([rawKey]);
    });
    const collected = collectManagedHooks(
      loadSettings(fixture.workspace, { workspaceTrusted: true }),
    ).hooks;
    expect(collected).toHaveLength(1);
    expect(collected[0]?.disabled).toBe(true);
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
      expect(lastFrame()).toContain('Hooks were saved, but reloading failed');
      expect(lastFrame()).toContain('no active hook system');
    });
    const rawHooks = fixture.readUser()['hooks'] as Record<string, unknown>;
    expect(
      (rawHooks['PreToolUse'] as Array<Record<string, unknown>>)[0]!['hooks'],
    ).toHaveLength(2);
  });

  it('does not carry a toggle notice onto another hook', async () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [commandHook(brokenCommand)]),
        ...hookBlock('Stop', [commandHook('echo event-two')]),
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const rendered = await openFirstHandler();
    await pressKey('d');
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('no active hook system');
    });
    await pressKey('escape');
    await pressKey('escape');
    await selectEventFromList(HookEventName.Stop);
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('echo event-two');
    });
    expect(rendered.lastFrame()).not.toContain('no active hook system');
  });

  it('does not toggle a hidden handler after Escape and d in one batch', async () => {
    await openFirstHandler();
    const before = fixture.readUser();
    const handler = mockedUseKeypress.mock.calls.at(-1)?.[0];
    expect(handler).toBeDefined();
    await act(async () => {
      handler!(createKey('escape'));
      handler!(createKey('d'));
    });
    expect(fixture.readUser()).toEqual(before);
  });

  it('toggles the live selection after down and d in one keyboard burst', async () => {
    await openFirstHandler();
    const handler = mockedUseKeypress.mock.calls.at(-1)?.[0];
    expect(handler).toBeDefined();
    await act(async () => {
      handler!(createKey('down'));
      handler!(createKey('d'));
    });
    const key = computeHookKey(
      commandHook('echo healthy') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
    });
  });

  it('keeps each target when two down+d pairs arrive in one batch', async () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook(brokenCommand),
        commandHook('echo healthy'),
        commandHook('echo third'),
      ]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    await openFirstHandler();
    const handler = mockedUseKeypress.mock.calls.at(-1)?.[0];
    expect(handler).toBeDefined();
    await act(async () => {
      handler!(createKey('down'));
      handler!(createKey('d'));
      handler!(createKey('down'));
      handler!(createKey('d'));
    });
    const keys = ['echo healthy', 'echo third'].map((command) =>
      computeHookKey(
        commandHook(command) as unknown as HookConfig,
        'PreToolUse',
        undefined,
      ),
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual(keys);
    });
  });

  it('toggles from a non-matcher hook detail step', async () => {
    fixture.writeUser({
      hooks: hookBlock('Stop', [commandHook('echo stop-detail')]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const rendered = renderWithProviders(
      <HooksManagementDialog onClose={onClose} />,
      { settings, config },
    );
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('Stop');
    });
    await selectEventFromList(HookEventName.Stop);
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('echo stop-detail');
    });
    await pressKey('d');
    const key = computeHookKey(
      commandHook('echo stop-detail') as unknown as HookConfig,
      'Stop',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
    });
  });

  it('ignores Ctrl+D and Meta+D but still accepts a plain d', async () => {
    await openFirstHandler();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const handler = mockedUseKeypress.mock.calls.at(-1)?.[0];
    expect(handler).toBeDefined();
    // One modifier press at a time: two queued toggles would flip the switch
    // back and cancel out, hiding a wrongly accepted press.
    await act(async () => {
      handler!({ ...createKey('d'), ctrl: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(disabledOf(fixture.readUser())).toBeUndefined();
    await act(async () => {
      handler!({ ...createKey('d'), meta: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(disabledOf(fixture.readUser())).toBeUndefined();
    await pressKey('d');
    const key = computeHookKey(
      commandHook(brokenCommand) as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
    });
  });

  it('does not resurrect a notice when returning to the same hook', async () => {
    const { lastFrame } = await openFirstHandler();
    await pressKey('d');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('no active hook system');
    });
    await pressKey('down');
    await vi.waitFor(() => {
      expect(lastFrame()).not.toContain('no active hook system');
    });
    await pressKey('up');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(lastFrame()).not.toContain('no active hook system');
  });

  it('persists a plain Space from the hook detail step', async () => {
    const rendered = await openFirstHandler();
    await pressKey('return');
    await vi.waitFor(() => {
      expect(rendered.lastFrame()).toContain('Hook details');
    });
    await pressKey('space');
    const key = computeHookKey(
      commandHook(brokenCommand) as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
    });
  });

  it('toggles the second row with Space after moving down', async () => {
    await openFirstHandler();
    await pressKey('down');
    await pressKey('space');
    const key = computeHookKey(
      commandHook('echo healthy') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([key]);
    });
  });

  it('drains queued toggles in order and keeps only the last notice', async () => {
    let finishFirst: (() => void) | undefined;
    vi.mocked(toggleHookFromDialog)
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishFirst = () => resolve('First toggle saved');
          }),
      )
      .mockResolvedValueOnce('Second toggle saved');
    const { lastFrame } = await openFirstHandler();
    await pressKey('d');
    await vi.waitFor(() => expect(finishFirst).toBeDefined());
    await pressKey('d');
    expect(toggleHookFromDialog).toHaveBeenCalledTimes(1);
    try {
      await act(async () => finishFirst?.());
      await vi.waitFor(() => {
        expect(lastFrame()).toContain('Second toggle saved');
        expect(toggleHookFromDialog).toHaveBeenCalledTimes(2);
      });
      expect(lastFrame()).not.toContain('First toggle saved');
    } finally {
      vi.mocked(toggleHookFromDialog).mockRestore();
    }
  });

  it('releases the queue and shows the error after a toggle rejects', async () => {
    let finishSecond: (() => void) | undefined;
    vi.mocked(toggleHookFromDialog)
      .mockRejectedValueOnce(new Error('first toggle failed'))
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishSecond = () => resolve('Second toggle saved');
          }),
      );
    try {
      const { lastFrame } = await openFirstHandler();
      await pressKey('d');
      await pressKey('d');
      await vi.waitFor(() => {
        expect(lastFrame()).toContain('Failed to toggle hook');
        expect(lastFrame()).toContain('first toggle failed');
        expect(finishSecond).toBeDefined();
      });
      await act(async () => finishSecond?.());
      await vi.waitFor(() => {
        expect(lastFrame()).toContain('Second toggle saved');
        expect(toggleHookFromDialog).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.mocked(toggleHookFromDialog).mockRestore();
    }
  });

  it('keeps Escape walking back one step', async () => {
    const { lastFrame } = await openFirstHandler();
    await pressKey('escape');
    await vi.waitFor(() => {
      expect(lastFrame()).not.toContain('Configured hooks:');
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('flags numeric-string legacy timeouts, clears toggleNotice on move, guards return+d bursts, and keeps duplicate-name keys distinct', async () => {
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('echo first-dup', {
          name: 'dup',
          timeout: '60000' as unknown as number,
        }),
        commandHook('echo second-dup', { name: 'dup' }),
      ]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const { lastFrame } = await openFirstHandler();
    expect(lastFrame()).toContain('[warning]');

    // Toggle first row, then move down: row 1's notice must disappear.
    await pressKey('d');
    const firstKey = computeHookKey(
      commandHook('echo first-dup') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    const secondKey = computeHookKey(
      commandHook('echo second-dup') as unknown as HookConfig,
      'PreToolUse',
      undefined,
    );
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([firstKey]);
      expect(lastFrame()).toContain('no active hook system');
    });
    await pressKey('down');
    await vi.waitFor(() => {
      expect(lastFrame()).not.toContain('no active hook system');
    });

    // Second duplicate-name row must persist its own key, not row 1's key.
    await pressKey('d');
    await vi.waitFor(() => {
      expect(disabledOf(fixture.readUser())).toEqual([firstKey, secondKey]);
    });

    // Move back to row 0, then burst down + return + d: opens row 1 detail
    // without toggling either row on the unrendered step.
    await pressKey('up');
    const beforeBurst = fixture.readUser();
    const handler = mockedUseKeypress.mock.calls.at(-1)?.[0];
    expect(handler).toBeDefined();
    await act(async () => {
      handler!(createKey('down'));
      handler!(createKey('return'));
      handler!(createKey('d'));
    });
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('echo second-dup');
    });
    expect(fixture.readUser()).toEqual(beforeBurst);
  });
});
