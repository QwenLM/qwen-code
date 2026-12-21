/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { vi } from 'vitest';

export function stubMatchMedia(docked: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: docked && query.includes('1001'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

export async function flushManagedPanel() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

export async function openRightPanelAddMenu(
  container: ParentNode,
): Promise<string[]> {
  const trigger = [...container.querySelectorAll('button')].find(
    (node) => node.getAttribute('aria-label') === 'Add panel',
  );
  if (!trigger) return [];
  await act(async () => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.click();
    await flushManagedPanel();
  });
  return [...document.body.querySelectorAll('[role="menuitem"]')].map(
    (node) => node.textContent?.trim() ?? '',
  );
}
