/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSidebarReadingAnchor } from './useSidebarReadingAnchor';
import workspaceStyles from './WorkspaceSection.module.css';
import styles from './WebShellSidebar.module.css';

function Sidebar({ scope }: { scope: string | null }) {
  const ref = useSidebarReadingAnchor(scope);
  return (
    <div ref={ref}>
      <div className={styles.sessionRow}>
        <button>Read</button>
      </div>
      <div className={styles.sessionRow}>
        <button>Other</button>
      </div>
    </div>
  );
}

function ReadOnlySidebar({ scope }: { scope: string | null }) {
  const ref = useSidebarReadingAnchor(scope);
  return (
    <div ref={ref}>
      <div className={workspaceStyles.sessionItemReadOnly}>
        <button>Read-only</button>
      </div>
    </div>
  );
}

function setup() {
  const view = render(<Sidebar scope="recent" />);
  const body = view.container.firstElementChild as HTMLElement;
  const button = view.getByText('Read');
  const row = button.parentElement!;
  let position = 48;
  body.getBoundingClientRect = () => new DOMRect(0, 20, 240, 300);
  row.getBoundingClientRect = () =>
    new DOMRect(0, 20 + position - body.scrollTop, 240, 36);
  const probe = vi.fn(() => row);
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: probe,
  });
  async function move(by: number) {
    position += by;
    body.prepend(document.createElement('div'));
    await Promise.resolve();
  }
  return { body, button, row, probe, move, view };
}

const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(document, 'elementFromPoint', original);
  else Reflect.deleteProperty(document, 'elementFromPoint');
});

describe('useSidebarReadingAnchor', () => {
  it('leaves the top live and compensates repeated background changes below it', async () => {
    const { body, move, probe } = setup();
    await move(100);
    expect(body.scrollTop).toBe(0);
    body.scrollTop = 100;
    fireEvent.scroll(body);
    await move(37);
    expect(body.scrollTop).toBe(137);
    fireEvent.scroll(body);
    await move(-21);
    expect(body.scrollTop).toBe(116);
    expect(probe).toHaveBeenCalledTimes(1);
    body.scrollTop = 0;
    fireEvent.scroll(body);
    await move(10);
    expect(body.scrollTop).toBe(0);
  });

  it.each(['hover', 'keyboard'])(
    'keeps the %s target even at the top without stealing focus',
    async (mode) => {
      const { button, move, body } = setup();
      if (mode === 'keyboard') button.focus();
      else fireEvent.pointerOver(button);
      await move(35);
      expect(body.scrollTop).toBe(35);
      expect(document.activeElement).toBe(
        mode === 'keyboard' ? button : document.body,
      );
      body.scrollTop = 180;
      await move(25);
      expect(body.scrollTop).toBe(180);
    },
  );

  it('does not chase a hovered row off screen after a bulk reorder at the top', async () => {
    const { body, button, move } = setup();
    fireEvent.pointerOver(button);
    await move(3400);
    expect(body.scrollTop).toBe(0);
    await move(35);
    expect(body.scrollTop).toBe(0);
  });

  it('lets a click change layout and resumes at the resulting position', async () => {
    const { body, button, move } = setup();
    button.focus();
    fireEvent.click(button);
    await move(30);
    expect(body.scrollTop).toBe(0);
    await new Promise(requestAnimationFrame);
    await move(15);
    expect(body.scrollTop).toBe(15);
  });

  it('measures the destination of a gliding row without finishing its highlight', async () => {
    const { body, button, row, move } = setup();
    button.focus();
    class Effect {
      constructor(private frame: Keyframe) {}
      getKeyframes() {
        return [this.frame];
      }
    }
    const bounds = row.getBoundingClientRect;
    const previous = bounds();
    row.getBoundingClientRect = () => previous;
    row.dataset.sessionReorder = 'moving';
    const highlight = vi.fn();
    Object.defineProperty(row, 'getAnimations', {
      value: () => [
        {
          effect: new Effect({ transform: 'translateY(-40px)' }),
          finish: () => {
            row.getBoundingClientRect = bounds;
          },
        },
        { effect: new Effect({ boxShadow: 'none' }), finish: highlight },
      ],
    });
    vi.stubGlobal('KeyframeEffect', Effect);
    try {
      await move(40);
      expect(body.scrollTop).toBe(40);
      expect(highlight).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('anchors read-only workspace rows as well', async () => {
    const view = render(<ReadOnlySidebar scope="recent" />);
    const body = view.container.firstElementChild as HTMLElement;
    const button = view.getByText('Read-only');
    const row = button.parentElement!;
    let position = 48;
    body.getBoundingClientRect = () => new DOMRect(0, 20, 240, 300);
    row.getBoundingClientRect = () =>
      new DOMRect(0, 20 + position - body.scrollTop, 240, 36);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => row),
    });
    position += 100;
    body.scrollTop = 100;
    fireEvent.scroll(body);
    position += 37;
    body.prepend(document.createElement('div'));
    await Promise.resolve();
    expect(body.scrollTop).toBe(137);
  });

  it('clears a drag and re-anchors when its source is removed before dragend', async () => {
    const { row, body, move } = setup();
    const handle = document.createElement('span');
    row.appendChild(handle);
    await move(100);
    body.scrollTop = 100;
    fireEvent.scroll(body);
    fireEvent.dragStart(handle);
    handle.remove();
    await Promise.resolve();
    await move(20);
    await move(20);
    expect(body.scrollTop).toBe(140);
  });

  it('tracks rows through the shadow root that owns the sidebar', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const mount = document.createElement('div');
    shadow.appendChild(mount);
    const root = createRoot(mount);
    await act(async () => root.render(<Sidebar scope="recent" />));
    const body = mount.firstElementChild as HTMLElement;
    const row = shadow.querySelector<HTMLElement>('[class*="sessionRow"]')!;
    let position = 48;
    body.getBoundingClientRect = () => new DOMRect(0, 20, 240, 300);
    row.getBoundingClientRect = () =>
      new DOMRect(0, 20 + position - body.scrollTop, 240, 36);
    Object.defineProperty(shadow, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => row),
    });
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => host),
    });
    position += 100;
    body.scrollTop = 100;
    fireEvent.scroll(body);
    position += 37;
    body.prepend(document.createElement('div'));
    await Promise.resolve();
    expect(body.scrollTop).toBe(137);
    await act(async () => root.unmount());
    host.remove();
  });

  it('drops stale anchors on drag, search, sort/navigation changes and removal', async () => {
    const { button, move, body, row, view } = setup();
    fireEvent.pointerOver(button);
    fireEvent.dragStart(row);
    await move(24);
    expect(body.scrollTop).toBe(0);
    fireEvent.dragEnd(row);
    fireEvent.pointerOver(button);
    view.rerender(<Sidebar scope="created" />);
    await move(24);
    expect(body.scrollTop).toBe(0);
    fireEvent.pointerOver(button);
    view.rerender(<Sidebar scope={null} />);
    fireEvent.pointerOver(button);
    await move(24);
    expect(body.scrollTop).toBe(0);
    view.rerender(<Sidebar scope="recent" />);
    fireEvent.pointerOver(button);
    await move(24);
    expect(body.scrollTop).toBe(24);
    row.remove();
    await move(100);
    expect(body.scrollTop).toBe(24);
  });
});
