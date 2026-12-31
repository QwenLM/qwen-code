// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, cleanup, render } from '@testing-library/react';
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SideTaskRetryMenuItem } from './SideTaskArchiveMenuItems';

function Harness({ showRetry }: { showRetry: boolean }) {
  return (
    <I18nProvider language="en">
      <DropdownMenuPrimitive.Root open={false} modal={false}>
        <DropdownMenuPrimitive.Trigger asChild>
          <button type="button">open</button>
        </DropdownMenuPrimitive.Trigger>
        <DropdownMenuPrimitive.Portal forceMount>
          <DropdownMenuPrimitive.Content forceMount>
            {showRetry ? (
              <SideTaskRetryMenuItem
                retrying={false}
                retry={() => {}}
                error="Could not load active side tasks"
              />
            ) : null}
          </DropdownMenuPrimitive.Content>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Root>
    </I18nProvider>
  );
}

afterEach(() => cleanup());

describe('SideTaskRetryMenuItem focus cleanup', () => {
  it('does not focus a connected closed menu when the retry item unmounts', async () => {
    const { rerender } = render(<Harness showRetry />);
    const item = document.querySelector<HTMLElement>('[role="menuitem"]')!;
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.getAttribute('data-state')).toBe('closed');
    act(() => item.focus());
    rerender(<Harness showRetry={false} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(menu.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(menu);
  });
});
