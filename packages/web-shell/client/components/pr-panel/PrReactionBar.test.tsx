// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PrReactionBar, type PrReactionBarProps } from './PrReactionBar';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mountBar(props: Partial<PrReactionBarProps> = {}) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const rt = createRoot(el);
  container = el;
  root = rt;
  act(() => {
    rt.render(
      <I18nProvider language="en">
        <PrReactionBar
          subjectId="IC_NEW"
          reactionGroups={[
            { content: 'THUMBS_UP', count: 1, viewerHasReacted: false },
          ]}
          canReact
          onToggleReaction={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return el;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('PrReactionBar', () => {
  it('serializes two same-tick reaction clicks on one subject', async () => {
    let settle!: () => void;
    const onToggleReaction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const el = mountBar({ onToggleReaction });
    const pill = () =>
      el.querySelector<HTMLButtonElement>(
        '[data-testid="pr-reaction-pill-IC_NEW-THUMBS_UP"]',
      )!;
    act(() => {
      pill().click();
      pill().click();
    });
    expect(onToggleReaction).toHaveBeenCalledTimes(1);
    expect(onToggleReaction).toHaveBeenCalledWith('IC_NEW', 'THUMBS_UP', 'add');
    expect(pill().disabled).toBe(true);
    await act(async () => {
      settle();
      await Promise.resolve();
    });
    expect(pill().disabled).toBe(false);
  });

  it('allows a new toggle after the pending reaction settles', async () => {
    let settle!: () => void;
    const onToggleReaction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    const el = mountBar({ onToggleReaction });
    const pill = () =>
      el.querySelector<HTMLButtonElement>(
        '[data-testid="pr-reaction-pill-IC_NEW-THUMBS_UP"]',
      )!;
    await act(async () => {
      pill().click();
    });
    expect(onToggleReaction).toHaveBeenCalledTimes(1);
    expect(pill().disabled).toBe(true);
    await act(async () => {
      settle();
      await Promise.resolve();
    });
    await act(async () => {
      pill().click();
    });
    expect(onToggleReaction).toHaveBeenCalledTimes(2);
  });
});
