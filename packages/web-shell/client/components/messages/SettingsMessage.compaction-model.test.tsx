// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  makeState,
  renderPanel,
} from '../../test/settingsMessageHarness';

const localControlRequestRest = vi.hoisted(() =>
  vi.fn(() => new Promise<Response>(() => {})),
);
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
      client: { requestRest: localControlRequestRest },
    }),
  };
});

afterEach(() => {
  localControlRequestRest.mockClear();
  cleanupMounted();
  vi.restoreAllMocks();
});

function compactionSetting(
  values: DaemonSettingDescriptor['values'],
): DaemonSettingDescriptor {
  return {
    key: 'compactionModel',
    type: 'string',
    label: 'Compaction Model',
    category: 'Model',
    description:
      'Model used for conversation compaction. Leave empty to use the main model.',
    requiresRestart: false,
    default: '',
    writableScopes: ['workspace', 'user'],
    values,
  };
}

describe('SettingsMessage compactionModel row', () => {
  const noopSetValue = vi.fn().mockResolvedValue({ requiresRestart: false });

  it('shows "Use main model" when unset and opens the compaction sub-dialog on click', () => {
    const onSubDialog = vi.fn();
    const container = renderPanel(
      makeState([compactionSetting({ effective: '' })], noopSetValue),
      { initialCategory: 'Model', onSubDialog },
    );

    expect(container.textContent).toContain('Compaction Model');
    const button = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === 'Use main model',
    );
    expect(button).toBeDefined();

    act(() => button!.click());
    expect(onSubDialog).toHaveBeenCalledWith('compactionModel', 'workspace');
  });

  it('displays a configured compaction model and triggers unset via Reset', async () => {
    const unsetValue = vi.fn().mockResolvedValue({ requiresRestart: false });
    const container = renderPanel(
      makeState(
        [
          compactionSetting({
            effective: 'openai:qwen-plus',
            workspace: 'openai:qwen-plus',
          }),
        ],
        noopSetValue,
        undefined,
        unsetValue,
      ),
      { initialCategory: 'Model' },
    );

    const valueButton = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === 'qwen-plus',
    );
    expect(valueButton).toBeDefined();
    expect(valueButton?.getAttribute('title')).toBe('openai:qwen-plus');

    const resetButton = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="compactionModel"]',
    );
    expect(resetButton).not.toBeNull();
    await act(async () => {
      resetButton!.click();
      await Promise.resolve();
    });
    expect(unsetValue).toHaveBeenCalledWith('workspace', 'compactionModel');
  });

  it('hides the compactionModel row when excluded by setting:compaction-model', () => {
    const container = renderPanel(
      makeState([compactionSetting({ effective: '' })], noopSetValue),
      {
        initialCategory: 'Model',
        presentation: { excludeItems: ['setting:compaction-model'] },
      },
    );

    expect(container.textContent).not.toContain('Compaction Model');
    expect(container.textContent).not.toContain('Use main model');
  });
});
