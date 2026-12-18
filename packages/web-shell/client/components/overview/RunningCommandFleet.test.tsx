// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { deriveSessionCards } from './overview-model';
import { CommandMarker, RunningCommandFleet } from './RunningCommandFleet';
import {
  OVERVIEW_MESSAGES_EN,
  OVERVIEW_MESSAGES_ZH,
  OVERVIEW_MESSAGES_ZH_TW,
  OVERVIEW_MESSAGES_RU,
  OVERVIEW_MESSAGES_AR,
} from './overview-messages';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it('includes the same fleet keys in every catalog', () => {
  const keys = (messages: typeof OVERVIEW_MESSAGES_EN) =>
    Object.keys(messages)
      .filter((key) => key.startsWith('runningCommands.fleet.'))
      .sort();
  expect(keys(OVERVIEW_MESSAGES_EN)).toHaveLength(8);
  for (const locale of [
    OVERVIEW_MESSAGES_ZH,
    OVERVIEW_MESSAGES_ZH_TW,
    OVERVIEW_MESSAGES_RU,
    OVERVIEW_MESSAGES_AR,
  ])
    expect(keys(locale)).toEqual(keys(OVERVIEW_MESSAGES_EN));
});

it('sorts reported commands, keeps unknown silence last and navigates to the qualified owner', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const onOpen = vi.fn();
  const commands = [
    { kind: 'monitor' as const, runtimeMs: 5000, silentMs: 4000 },
    { kind: 'background' as const, runtimeMs: 20000 },
  ];
  const cards = deriveSessionCards(
    [
      { sessionId: 'same', workspaceCwd: '/one', runningCommands: commands },
      {
        sessionId: 'same',
        workspaceCwd: '/two',
        runningCommands: [
          { kind: 'foreground', runtimeMs: 6000, silentMs: 100 },
        ],
      },
      {
        sessionId: 'other',
        workspaceCwd: '/other',
        sourceType: 'standalone',
        runningCommands: commands,
      },
      {
        sessionId: 'removed',
        workspaceCwd: '/removed',
        worktree: {
          slug: 'old',
          path: '/tmp/old',
          branch: '',
          worktreeRemoved: { archiveKey: 'snap.tar.gz' },
        },
        runningCommands: commands,
      },
    ],
    undefined,
  );
  const render = async (list: typeof cards) =>
    act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CommandMarker commands={commands} />
          <RunningCommandFleet cards={list} onOpen={onOpen} />
        </I18nProvider>,
      );
    });
  const rows = () =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-command-owner]'),
    );
  try {
    await render(cards);
    expect(
      container.querySelector('[data-command-marker]')?.textContent,
    ).toContain('后台 Shell 20s');
    expect(container.querySelector('button')?.textContent).toContain('3');
    await act(async () => {
      container.querySelector('button')!.click();
    });
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('前台 Shell 1');
    expect(dialog?.textContent).toContain('后台 Shell 1');
    expect(dialog?.textContent).toContain('监控 1');
    expect(rows()).toHaveLength(3);
    expect(rows()[0]?.textContent).toContain('静默时长 —');
    await act(async () => {
      Array.from(document.querySelectorAll('button'))
        .find((el) => el.textContent === '静默时长')!
        .click();
    });
    expect(rows().map((row) => row.querySelector('span')?.textContent)).toEqual(
      ['/one', '/two', '/one'],
    );
    expect(rows()[0]?.textContent).toContain('监控');
    await act(async () => {
      rows()[1]!.click();
    });
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/two', sessionId: 'same' }),
    );
    await render([]);
    expect(container.querySelector('button')?.textContent).toContain('—');
    await act(async () => {
      container.querySelector('button')!.click();
    });
    expect(document.body.textContent).toContain('暂无可用的命令样本。');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
