// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { ModelRow } from './overview-model-switch';
import { OverviewModelControls } from './OverviewModelControls';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function row(
  sessionId: string,
  status: ModelRow['status'] = 'ready',
): ModelRow {
  const current = { id: 'a', key: 'a', model: 'alpha', channel: 'old' };
  return {
    card: {
      sessionId,
      label: `Chat ${sessionId}`,
      workspaceCwd: `/repo/${sessionId}`,
      isLive: true,
      status: 'idle',
      isCurrent: false,
      hasActivePrompt: false,
      hasRunningBackgroundTasks: false,
      pendingPromptCount: 0,
      hasPrNeedsAction: false,
      hasPrMergedPendingCleanup: false,
    },
    status,
    guard: `guard-${sessionId}`,
    current,
    routes: [
      current,
      {
        id: `b-${sessionId}`,
        key: JSON.stringify(['beta', 'new', '', null]),
        model: 'beta',
        channel: 'new',
      },
    ],
  };
}

function button(text: string) {
  const match = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === text,
  );
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
}

function change(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('OverviewModelControls', () => {
  let root: Root;
  let props: ComponentProps<typeof OverviewModelControls>;
  const setSessionModel = vi.fn();
  function render(language: 'en' | 'zh-CN' = 'en') {
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <OverviewModelControls {...props} />
        </I18nProvider>,
      ),
    );
  }
  beforeEach(() => {
    root = createRoot(document.body.appendChild(document.createElement('div')));
    setSessionModel.mockReset();
    const rows = [row('one'), row('two'), row('three'), row('four', 'busy')];
    const sessionContext = vi.fn(async (id: string) => ({
      sessionId: id,
      workspaceCwd: `/repo/${id}`,
      modelSwitchGuard: { token: 'updated' },
      state: {
        models: {
          currentModelId: `b-${id}`,
          availableModels: [
            {
              modelId: `b-${id}`,
              _meta: { baseModelId: 'beta', authType: 'new' },
            },
          ],
        },
      },
    }));
    props = {
      rows,
      selected: rows,
      client: { sessionContext, setSessionModel } as unknown as DaemonClient,
      disabled: false,
      loading: false,
      channel: '',
      model: '',
      onChannel: vi.fn(),
      onModel: vi.fn(),
      onRefresh: vi.fn(),
      onResult: vi.fn(),
    };
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it('offers only current models and channels and blocks switching while loading', () => {
    props.loading = true;
    render('zh-CN');
    expect(button('切换模型').disabled).toBe(true);
    expect(button('正在加载模型…').disabled).toBe(true);
    const [model, channel] = document.querySelectorAll('select');
    expect([...model.options].map((o) => o.value)).toEqual(['', 'alpha']);
    expect([...channel.options].map((o) => o.value)).toEqual(['', 'old']);
    change(model, 'alpha');
    change(channel, 'old');
    expect(props.onModel).toHaveBeenCalledWith('alpha');
    expect(props.onChannel).toHaveBeenCalledWith('old');
    props.loading = false;
    props.selected = [];
    render('zh-CN');
    act(() => button('刷新模型').click());
    expect(props.onRefresh).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain('切换模型');
  });

  it('freezes the preview, skips busy rows and retries only failures, never pending writes', async () => {
    setSessionModel
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 504 });
    render();
    act(() => button('Switch model').click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const select = dialog.querySelector('select')!;
    expect(select.options).toHaveLength(3);
    expect(button('Apply').disabled).toBe(true);
    change(select, 'a');
    expect(button('Apply').disabled).toBe(true);
    expect(dialog.textContent).toContain('Already selected');
    change(select, select.options[2].value);
    props.selected = props.rows = [row('replacement')];
    props.loading = true;
    render();
    expect(button('Apply').disabled).toBe(true);
    expect(dialog.textContent).not.toContain('replacement');
    props.loading = false;
    render();
    await act(async () => button('Apply').click());
    expect(select.disabled).toBe(true);
    expect(
      setSessionModel.mock.calls.map(([id, model]) => [id, model]),
    ).toEqual([
      ['one', 'b-one'],
      ['two', 'b-two'],
      ['three', 'b-three'],
    ]);
    const items = [...dialog.querySelectorAll('li')];
    expect(items.map((item) => item.textContent)).toEqual(
      ['Applied', 'Failed', 'Not yet confirmed', 'Skipped: busy'].map(
        (status) => expect.stringContaining(status),
      ),
    );
    expect(items[0].textContent).toContain('Chat one');
    expect(items[0].textContent).toContain('/repo/one');
    for (const item of items)
      expect(item.textContent).toContain('alpha · old → beta · new');
    await act(async () => button('Retry failed').click());
    expect(setSessionModel).toHaveBeenCalledTimes(4);
    expect(setSessionModel.mock.calls[3][0]).toBe('two');
    expect(items[1].textContent).toContain('Applied');
    expect(items[2].textContent).toContain('Not yet confirmed');
    expect(dialog.textContent).not.toContain('Retry failed');
    expect(props.onResult).toHaveBeenCalledTimes(4);
  });

  it('resets results and target selection after closing and reopening', async () => {
    setSessionModel
      .mockRejectedValueOnce({ status: 500 })
      .mockResolvedValue(undefined);
    render();
    act(() => button('Switch model').click());
    let dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    let select = dialog.querySelector<HTMLSelectElement>('select')!;
    change(select, select.options[2].value);
    await act(async () => button('Apply').click());
    expect(dialog.textContent).toContain('Failed');
    act(() => button('Close').click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => button('Switch model').click());
    dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    select = dialog.querySelector<HTMLSelectElement>('select')!;
    expect(select.disabled).toBe(false);
    expect(dialog.textContent).toContain('Ready');
    expect(dialog.textContent).not.toContain('Failed');
  });

  it('ignores dismiss while a switch is in flight', async () => {
    props.rows = props.selected = [row('one')];
    let release!: () => void;
    setSessionModel.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    render();
    act(() => button('Switch model').click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const select = dialog.querySelector<HTMLSelectElement>('select')!;
    change(select, select.options[2].value);
    await act(async () => {
      button('Apply').click();
      await Promise.resolve();
    });
    expect(dialog.textContent).toContain('Switching');
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog.textContent).toContain('Applied');
  });

  it('renders nothing on narrow view when model controls are unavailable', () => {
    props.modelsEnabled = false;
    props.switchOnly = true;
    render();
    expect(document.body.firstElementChild?.childElementCount).toBe(0);
  });
});
