// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { TrajectoryRow } from '../../trajectory/types';
import { TrajectoryTrends } from './TrajectoryTrends';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of mounts) unmount();
  mounts.length = 0;
});

function contextRows(): TrajectoryRow[] {
  return [
    {
      kind: 'request',
      key: 'req:1',
      turnIndex: 1,
      depth: 0,
      requestIndex: 1,
      status: 'ok',
      timing: { durationMs: 6000 },
      usage: { inputTokens: 3000 },
    },
    {
      kind: 'message',
      key: 'msg:1',
      turnIndex: 1,
      depth: 0,
      thought: false,
      block: {
        kind: 'assistant',
        id: 'm1',
        meta: {
          contextCompression: {
            phase: 'done',
            originalTokenCount: 3000,
            newTokenCount: 1000,
          },
        },
      },
    },
  ] as unknown as TrajectoryRow[];
}

async function renderTrends() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TrajectoryTrends
          rows={contextRows()}
          selectedKey={undefined}
          onSelect={() => {}}
        >
          <div />
        </TrajectoryTrends>
      </I18nProvider>,
    ),
  );
  return container;
}

describe('TrajectoryTrends context markers', () => {
  it('marks compression with a dashed track and keeps bars readable', async () => {
    const container = await renderTrends();
    const context = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Context',
    );
    expect(context).toBeDefined();
    await act(async () => context!.click());

    const buttons = [...container.querySelectorAll('button')].filter((button) =>
      button.querySelector('span[aria-hidden="true"]'),
    );
    expect(buttons).toHaveLength(2);
    const [ordinary, compressed] = buttons.map(
      (button) =>
        button.querySelector<HTMLElement>('span[aria-hidden="true"]')!,
    );
    expect(compressed).toBeDefined();
    expect(compressed!.className).toContain('border-dashed');
    expect(compressed!.className).toContain('border-border');
    expect(ordinary!.className).not.toContain('border-dashed');

    const bars = buttons.map(
      (button) =>
        button.querySelector<HTMLElement>('span[aria-hidden="true"] > span')!,
    );
    for (const bar of bars) {
      expect(bar.className).toContain('opacity-80');
      expect(bar.className).not.toContain('opacity-50');
    }
  });
});
