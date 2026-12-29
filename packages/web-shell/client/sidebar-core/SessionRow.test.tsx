// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SessionRow, SessionTitle } from './SessionRow';
import styles from '../components/sidebar/WebShellSidebar.module.css';

it('keeps the focus and tooltip anchor on the row across state changes', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const ref = createRef<HTMLDivElement>();
  const focus = vi.fn();
  const render = (active: boolean, running: boolean) =>
    act(() => {
      root.render(
        <SessionRow
          ref={ref}
          active={active}
          running={running}
          aria-disabled={running}
          scrollTitle={!running}
          status={<i />}
          onFocus={focus}
        >
          <SessionTitle label="Long title" snippet="match" />
          <button>Actions</button>
        </SessionRow>,
      );
    });
  try {
    render(true, false);
    const row = host.firstElementChild as HTMLElement;
    expect(ref.current).toBe(row);
    expect(row.getAttribute('aria-current')).toBe('page');
    expect(row.classList.contains(styles.runningSession)).toBe(false);
    const title = row.querySelector<HTMLElement>(
      ':scope > [data-web-shell-session-title]',
    )!;
    expect(title.textContent).toBe('Long titlematch');
    expect(title.previousElementSibling?.firstElementChild?.tagName).toBe('I');
    expect(title.nextElementSibling?.tagName).toBe('BUTTON');
    Object.defineProperty(title.firstElementChild!, 'scrollWidth', {
      value: 220,
    });
    Object.defineProperty(title, 'clientWidth', { value: 120 });
    row.focus();
    expect(document.activeElement).toBe(row);
    expect(focus).toHaveBeenCalledOnce();
    expect(
      title.style.getPropertyValue('--session-title-scroll-distance'),
    ).toBe('100px');
    render(false, true);
    expect(ref.current).toBe(row);
    expect(row.hasAttribute('aria-current')).toBe(false);
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.classList.contains(styles.runningSession)).toBe(true);
    title.style.removeProperty('--session-title-scroll-distance');
    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(
      title.style.getPropertyValue('--session-title-scroll-distance'),
    ).toBe('');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
