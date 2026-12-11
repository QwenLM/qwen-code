// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import {
  SplitPaneDragHandle,
  SplitPaneMoveButtons,
} from './SplitPaneOrderControls';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('SplitPaneOrderControls', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('declares keyboard reorder shortcuts and hint on the drag handle and moves on arrows', () => {
    const onMove = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitPaneDragHandle
            title="Pane Alpha"
            canMoveEarlier
            canMoveLater
            onMove={onMove}
          />
        </I18nProvider>,
      );
    });

    const handle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    expect(handle.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowLeft ArrowRight',
    );
    const hintId = handle.getAttribute('aria-describedby')!;
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId)?.textContent).toContain('arrow');

    act(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }),
      );
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: ' ' }),
      );
    });
    expect(onMove).not.toHaveBeenCalled();

    act(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }),
      );
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(onMove).toHaveBeenNthCalledWith(1, -1);
    expect(onMove).toHaveBeenNthCalledWith(2, 1);

    // RTL mirrors arrow directions.
    handle.style.direction = 'rtl';
    onMove.mockClear();
    act(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }),
      );
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(onMove).toHaveBeenNthCalledWith(1, 1);
    expect(onMove).toHaveBeenNthCalledWith(2, -1);
  });

  it('respects boundary disabled states on move buttons', () => {
    const onMove = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitPaneMoveButtons
            canMoveEarlier={false}
            canMoveLater
            onMove={onMove}
          />
        </I18nProvider>,
      );
    });
    const earlier = container.querySelector<HTMLButtonElement>(
      '[data-testid="pane-move-earlier"]',
    )!;
    const later = container.querySelector<HTMLButtonElement>(
      '[data-testid="pane-move-later"]',
    )!;
    expect(earlier.disabled).toBe(true);
    expect(later.disabled).toBe(false);
    act(() => later.click());
    expect(onMove).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('uses :global([dir="rtl"]) rather than :dir(rtl) so Web Shell scoping preserves RTL icon mirroring', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(
      resolve(dir, 'SplitPaneOrderControls.module.css'),
      'utf8',
    );
    expect(css).toContain(":global([dir='rtl']) .moveButton svg");
    expect(css).not.toContain(':dir(rtl)');
  });
});
