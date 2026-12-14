// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WelcomeSuggestions } from './WelcomeSuggestions';

const WORKSPACE = {
  id: 'ws-a',
  cwd: '/workspace/a',
  displayName: 'Workspace A',
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('WelcomeSuggestions', () => {
  it('renders rows with decorative icons, inline descriptions, tooltips, and invokes onSelect', () => {
    const onSelect = vi.fn();
    const suggestions = [
      {
        title: 'Start with a plan',
        description: 'Align on implementation before writing code',
        prompt: 'Create a plan first',
      },
      {
        title: 'Debug an issue',
        prompt: 'Find root causes',
      },
    ] as const;

    act(() => {
      root.render(
        <WelcomeSuggestions
          workspace={WORKSPACE}
          suggestions={suggestions}
          label="Task suggestions"
          onSelect={onSelect}
        />,
      );
    });

    const list = container.querySelector('ul[role="list"]');
    expect(list?.getAttribute('aria-label')).toBe('Task suggestions');

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(2);

    expect(buttons[0]?.getAttribute('title')).toBe(
      'Start with a plan — Align on implementation before writing code',
    );
    expect(buttons[0]?.textContent).toBe(
      'Start with a plan Align on implementation before writing code',
    );
    expect(buttons[1]?.getAttribute('title')).toBe('Debug an issue');
    expect(buttons[1]?.textContent).toBe('Debug an issue');

    for (const button of buttons) {
      const icon = button.querySelector('svg');
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute('aria-hidden')).toBe('true');
    }

    act(() => {
      buttons[1]?.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it('delegates rendering to the custom render prop when provided', () => {
    const onSelect = vi.fn();
    const suggestions = [
      {
        title: 'Custom task',
        description: 'Should not render default list',
        prompt: 'Do custom task',
      },
    ] as const;

    act(() => {
      root.render(
        <WelcomeSuggestions
          workspace={WORKSPACE}
          suggestions={suggestions}
          label="Task suggestions"
          onSelect={onSelect}
          render={({ suggestions: items, onSelect: handleSelect }) => (
            <div data-testid="custom-suggestions">
              {items.map((item, index) => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => handleSelect(index)}
                >
                  {item.title}
                </button>
              ))}
            </div>
          )}
        />,
      );
    });

    expect(container.querySelector('ul[role="list"]')).toBeNull();
    const customButton = container.querySelector(
      '[data-testid="custom-suggestions"] button',
    ) as HTMLButtonElement | null;
    expect(customButton).not.toBeNull();

    act(() => {
      customButton?.click();
    });
    expect(onSelect).toHaveBeenCalledWith(0);
  });
});
