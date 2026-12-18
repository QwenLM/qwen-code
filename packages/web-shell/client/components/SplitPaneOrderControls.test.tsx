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
import { StrictMode, act, useEffect, useRef, useState } from 'react';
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
    vi.restoreAllMocks();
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

    const documentKeyDown = vi.fn();
    document.addEventListener('keydown', documentKeyDown);
    const prevented: boolean[] = [];
    act(() => {
      for (const key of ['ArrowLeft', 'ArrowRight']) {
        const event = new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key,
        });
        handle.dispatchEvent(event);
        prevented.push(event.defaultPrevented);
      }
    });
    expect(prevented).toEqual([true, true]);
    expect(documentKeyDown).not.toHaveBeenCalled();
    document.removeEventListener('keydown', documentKeyDown);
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

  it('leaves modified arrows to the browser and disables horizontal shortcuts in grid', () => {
    const onMove = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitPaneDragHandle
            title="Pane Alpha"
            canMoveEarlier
            canMoveLater
            keyboardReorderEnabled={false}
            onMove={onMove}
          />
        </I18nProvider>,
      );
    });
    const handle = container.querySelector<HTMLElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    expect(handle.getAttribute('aria-keyshortcuts')).toBeNull();
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key,
        }),
      );
    }
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      for (const modifier of ['altKey', 'ctrlKey', 'metaKey']) {
        handle.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key,
            [modifier]: true,
          }),
        );
      }
    }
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
    const parentKeyDown = vi.fn();
    container.addEventListener('keydown', parentKeyDown);
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey']) {
      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'ArrowLeft',
        [modifier]: true,
      });
      handle.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    container.removeEventListener('keydown', parentKeyDown);
    expect(parentKeyDown).toHaveBeenCalledTimes(3);
    expect(onMove).not.toHaveBeenCalled();
  });

  it('focuses the stable grip after a button moves its pane to a disabled-button boundary', async () => {
    const focusSpy = vi
      .spyOn(HTMLButtonElement.prototype, 'focus')
      .mockImplementation(() => {});
    function ReorderFixture() {
      const [ids, setIds] = useState(['A', 'B', 'C']);
      const move = (index: number, direction: -1 | 1) => {
        setIds((previous) => {
          const next = [...previous];
          const [id] = next.splice(index, 1);
          next.splice(index + direction, 0, id!);
          return next;
        });
        // Observe the restoration call directly; jsdom is not the authority
        // for native focus loss during a real browser's DOM move.
      };
      return (
        <I18nProvider language="en">
          {ids.map((id, index) => (
            <header key={id}>
              <SplitPaneDragHandle
                title={id}
                canMoveEarlier={index > 0}
                canMoveLater={index + 1 < ids.length}
                onMove={(direction) => move(index, direction)}
              />
              <SplitPaneMoveButtons
                canMoveEarlier={index > 0}
                canMoveLater={index + 1 < ids.length}
                onMove={(direction) => move(index, direction)}
              />
            </header>
          ))}
        </I18nProvider>
      );
    }
    act(() => root.render(<ReorderFixture />));
    expect(focusSpy).not.toHaveBeenCalled();
    const earlier = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pane-move-earlier"]',
    )[1]!;
    await act(async () => {
      earlier.focus();
      earlier.click();
      await Promise.resolve();
    });
    const movedGrip = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Drag to reorder B"]',
    )!;
    expect(focusSpy.mock.contexts.at(-1)).toBe(movedGrip);
    expect(
      [
        ...container.querySelectorAll(
          'header [data-testid="pane-drag-handle"]',
        ),
      ].map((node) => node.getAttribute('title')),
    ).toEqual(['Drag to reorder B', 'Drag to reorder A', 'Drag to reorder C']);

    focusSpy.mockClear();
    act(() => {
      movedGrip.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'ArrowRight',
        }),
      );
    });
    expect(focusSpy.mock.contexts.at(-1)).toBe(movedGrip);
  });

  it('retains real document focus on the moved grip after sibling passive effects and does not replay consumed ticks under StrictMode', async () => {
    function DisplacedComposer({ id }: { id: string }) {
      const inputRef = useRef<HTMLInputElement>(null);
      useEffect(() => {
        inputRef.current?.focus();
      }, []);
      return <input ref={inputRef} data-testid={`composer-${id}`} />;
    }
    function StrictReorderFixture() {
      const [ids, setIds] = useState(['Main', 'A', 'B']);
      const move = (index: number, direction: -1 | 1) => {
        setIds((previous) => {
          const next = [...previous];
          const [id] = next.splice(index, 1);
          next.splice(index + direction, 0, id!);
          return next;
        });
      };
      return (
        <StrictMode>
          <I18nProvider language="en">
            {ids.map((id, index) => (
              <section key={id} data-pane={id}>
                <header>
                  <SplitPaneDragHandle
                    title={id}
                    canMoveEarlier={index > 0}
                    canMoveLater={index + 1 < ids.length}
                    onMove={(direction) => move(index, direction)}
                  />
                  <SplitPaneMoveButtons
                    canMoveEarlier={index > 0}
                    canMoveLater={index + 1 < ids.length}
                    onMove={(direction) => move(index, direction)}
                  />
                </header>
                <DisplacedComposer id={id} />
              </section>
            ))}
          </I18nProvider>
        </StrictMode>
      );
    }

    await act(async () => {
      root.render(<StrictReorderFixture />);
      await Promise.resolve();
    });

    // Move A earlier ([Main, A, B] -> [A, Main, B]): Main shifts and replays
    // its passive composer mount focus, yet activeElement must end on A's grip.
    const moveEarlierA = container.querySelector<HTMLButtonElement>(
      '[data-pane="A"] [data-testid="pane-move-earlier"]',
    )!;
    act(() => {
      moveEarlierA.focus();
      moveEarlierA.click();
    });
    await Promise.resolve();
    const gripA = container.querySelector<HTMLButtonElement>(
      '[data-pane="A"] [data-testid="pane-drag-handle"]',
    )!;
    expect(document.activeElement).toBe(gripA);

    // Next move B earlier ([A, Main, B] -> [A, B, Main], then [B, A, Main]):
    // displacing previously-moved A must not replay A's consumed focus tick.
    const moveEarlierB = container.querySelector<HTMLButtonElement>(
      '[data-pane="B"] [data-testid="pane-move-earlier"]',
    )!;
    act(() => {
      moveEarlierB.focus();
      moveEarlierB.click();
    });
    await Promise.resolve();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-pane="B"] [data-testid="pane-move-earlier"]',
        )!
        .click();
    });
    await Promise.resolve();
    const gripB = container.querySelector<HTMLButtonElement>(
      '[data-pane="B"] [data-testid="pane-drag-handle"]',
    )!;
    expect(document.activeElement).toBe(gripB);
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
