/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useRef, useState, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebShellPortalRootContext } from '../portalRoot';
import { Popover, PopoverTrigger } from './ui/popover';
import { ToolbarPopoverTooltip } from './ToolbarPopoverTooltip';

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

function renderTooltipHarness(initialOpen = false) {
  const host = document.createElement('div');
  document.body.append(host);
  let setOpenRef!: (next: boolean) => void;
  let capturedTriggerRef!: RefObject<HTMLButtonElement | null>;
  const onChildBlur = vi.fn();
  const onChildPointerEnter = vi.fn();
  function Harness() {
    const [open, setOpen] = useState(initialOpen);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    setOpenRef = setOpen;
    capturedTriggerRef = triggerRef;
    return (
      <WebShellPortalRootContext.Provider value={host}>
        <Popover open={open} onOpenChange={setOpen}>
          <ToolbarPopoverTooltip open={open} content="Model tooltip">
            <PopoverTrigger ref={triggerRef} asChild>
              <button
                type="button"
                data-testid="trigger"
                onBlur={onChildBlur}
                onPointerEnter={onChildPointerEnter}
              >
                Model
              </button>
            </PopoverTrigger>
          </ToolbarPopoverTooltip>
        </Popover>
      </WebShellPortalRootContext.Provider>
    );
  }
  const root = createRoot(host);
  act(() => {
    root.render(<Harness />);
  });
  mounted.push({ root, host });
  return {
    host,
    trigger: () =>
      host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!,
    getTriggerRef: () => capturedTriggerRef.current,
    onChildBlur,
    onChildPointerEnter,
    tooltipContent: () => host.querySelector('[data-slot="tooltip-content"]'),
    setOpen: (next: boolean) => {
      act(() => {
        setOpenRef(next);
      });
    },
  };
}

afterEach(() => {
  for (const item of mounted.splice(0)) {
    act(() => {
      item.root.unmount();
    });
    item.host.remove();
  }
});

describe('ToolbarPopoverTooltip', () => {
  it('suppresses the tooltip after popover dismiss until the trigger blurs or re-hovers and forwards refs/handlers', () => {
    const {
      trigger,
      getTriggerRef,
      onChildBlur,
      onChildPointerEnter,
      tooltipContent,
      setOpen,
    } = renderTooltipHarness(false);

    expect(getTriggerRef()).toBe(trigger());

    // Focusing the closed trigger opens the tooltip normally.
    act(() => {
      trigger().focus();
    });
    expect(tooltipContent()?.textContent).toContain('Model tooltip');

    // Opening the popover closes the tooltip and arms suppression.
    setOpen(true);
    expect(tooltipContent()).toBeNull();

    // Closing the popover (e.g. Escape) and returning focus to the trigger
    // keeps the tooltip closed so it does not cover the composer.
    act(() => {
      trigger().blur();
    });
    setOpen(false);
    act(() => {
      trigger().focus();
    });
    expect(tooltipContent()).toBeNull();

    // Blurring the trigger while closed clears suppression; next focus shows it.
    act(() => {
      trigger().blur();
    });
    expect(onChildBlur).toHaveBeenCalled();
    act(() => {
      trigger().focus();
    });
    expect(tooltipContent()?.textContent).toContain('Model tooltip');

    // Re-entering with a pointer after dismiss clears suppression without a
    // prior blur and preserves the child's own pointerenter handler.
    setOpen(true);
    act(() => {
      trigger().blur();
    });
    setOpen(false);
    act(() => {
      trigger().dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    expect(onChildPointerEnter).toHaveBeenCalledTimes(1);
    act(() => {
      trigger().focus();
    });
    expect(tooltipContent()?.textContent).toContain('Model tooltip');
  });
});
