/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EDITOR_DISPLAY_NAMES,
  hasValidEditorCommandAsync,
} from '@qwen-code/core';

vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  hasValidEditorCommandAsync: vi.fn(),
}));

const probe = vi.mocked(hasValidEditorCommandAsync);

async function loadManager() {
  return (await import('./editorSettingsManager.js')).editorSettingsManager;
}

describe('EditorSettingsManager', () => {
  beforeEach(() => {
    vi.resetModules();
    probe.mockReset();
    probe.mockImplementation(async (editor) => editor === 'vscode');
  });

  it('does not probe editors when the startup module is loaded', async () => {
    await loadManager();
    expect(probe).not.toHaveBeenCalled();
  });

  it('probes on first use and preserves sorted choices and availability', async () => {
    const manager = await loadManager();
    expect(probe).not.toHaveBeenCalled();

    const items = await manager.getAvailableEditorDisplays();
    const types = Object.keys(EDITOR_DISPLAY_NAMES).sort();
    expect(probe.mock.calls.map(([editor]) => editor)).toEqual(types);
    expect(items).toEqual([
      { name: 'None', type: 'not_set', disabled: false },
      ...types.map((type) => ({
        name:
          EDITOR_DISPLAY_NAMES[type as keyof typeof EDITOR_DISPLAY_NAMES] +
          (type === 'vscode' ? '' : ' (Not installed)'),
        type,
        disabled: type !== 'vscode',
      })),
    ]);
  });

  it('reuses the same list across rerenders and dialog reopenings', async () => {
    const manager = await loadManager();
    const items = await manager.getAvailableEditorDisplays();
    const calls = probe.mock.calls.length;

    expect(await manager.getAvailableEditorDisplays()).toBe(items);
    expect(await manager.getAvailableEditorDisplays()).toBe(items);
    expect(probe).toHaveBeenCalledTimes(calls);
  });

  it('keeps None selectable when no editor is installed', async () => {
    probe.mockResolvedValue(false);
    const manager = await loadManager();
    const [none, ...editors] = await manager.getAvailableEditorDisplays();
    expect(none).toEqual({ name: 'None', type: 'not_set', disabled: false });
    expect(editors.every((editor) => editor.disabled)).toBe(true);
  });

  it('shares the pending probe without blocking the caller', async () => {
    let finish!: (available: boolean) => void;
    probe.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const manager = await loadManager();
    const pending = manager.getAvailableEditorDisplays();
    expect(manager.getAvailableEditorDisplays()).toBe(pending);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(probe).toHaveBeenCalledTimes(
      Object.keys(EDITOR_DISPLAY_NAMES).length,
    );
    finish(false);
    await pending;
    expect(manager.getAvailableEditorDisplays()).toBe(pending);
  });

  it('allows retry after an unexpected probe failure', async () => {
    probe.mockRejectedValueOnce(new Error('probe failed'));
    const manager = await loadManager();
    await expect(manager.getAvailableEditorDisplays()).rejects.toThrow(
      'probe failed',
    );
    const items = await manager.getAvailableEditorDisplays();
    expect(items.find((item) => item.type === 'vscode')?.disabled).toBe(false);
    expect(probe).toHaveBeenCalledTimes(
      Object.keys(EDITOR_DISPLAY_NAMES).length * 2,
    );
  });
});
