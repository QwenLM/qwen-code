// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SessionActionsSlot, SessionMenuTrigger } from './SessionActions';
import styles from '../components/sidebar/WebShellSidebar.module.css';

it('isolates row gestures from the actions slot without swallowing its own handlers', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const rowClick = vi.fn();
  const rowDoubleClick = vi.fn();
  const rowKeyDown = vi.fn();
  const slotClick = vi.fn();
  const slotDoubleClick = vi.fn();
  const slotKeyDown = vi.fn();
  act(() => {
    root.render(
      <div
        onClick={rowClick}
        onDoubleClick={rowDoubleClick}
        onKeyDown={rowKeyDown}
      >
        <SessionActionsSlot
          className="extra-actions"
          onClick={slotClick}
          onDoubleClick={slotDoubleClick}
          onKeyDown={slotKeyDown}
        >
          <button type="button">Action</button>
        </SessionActionsSlot>
      </div>,
    );
  });
  try {
    const slot = host.querySelector<HTMLElement>(`.${styles.sessionActions}`)!;
    expect(slot.classList.contains('extra-actions')).toBe(true);
    const button = slot.querySelector('button')!;
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(slotClick).toHaveBeenCalledOnce();
    expect(slotDoubleClick).toHaveBeenCalledOnce();
    expect(slotKeyDown).toHaveBeenCalledOnce();
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(slotKeyDown).toHaveBeenCalledTimes(2);
    expect(rowClick).not.toHaveBeenCalled();
    expect(rowDoubleClick).not.toHaveBeenCalled();
    expect(rowKeyDown).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('renders the shared menu trigger shape and forwards ref and button props', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const ref = createRef<HTMLButtonElement>();
  const onClick = vi.fn();
  act(() => {
    root.render(
      <SessionMenuTrigger
        ref={ref}
        aria-label="More actions"
        title="More actions"
        aria-expanded={false}
        onClick={onClick}
      />,
    );
  });
  try {
    const trigger = host.querySelector('button')!;
    expect(ref.current).toBe(trigger);
    expect(trigger.type).toBe('button');
    expect(trigger.classList.contains(styles.sessionActionButton)).toBe(true);
    expect(trigger.getAttribute('aria-label')).toBe('More actions');
    expect(trigger.getAttribute('title')).toBe('More actions');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    const icon = trigger.querySelector('svg.lucide-ellipsis-vertical')!;
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClick).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
