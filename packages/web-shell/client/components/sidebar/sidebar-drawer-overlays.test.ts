// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mobileDrawerBlocksTouchScroll,
  mobileDrawerKeepsEscape,
} from './sidebar-drawer-overlays';

const escapeEvent = (target: EventTarget) => {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, 'target', { value: target });
  return event;
};

const touchEvent = (target: EventTarget) => {
  const event = new Event('touchmove', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'target', { value: target });
  // jsdom has no TouchEvent constructor; the guard reads only `target` and
  // `composedPath()`, both of which Event provides.
  return event as unknown as TouchEvent;
};

function owners(overrides: Record<string, unknown> = {}) {
  return {
    sidebarRoot: undefined,
    pendingApproval: false,
    artifactFullscreen: false,
    isWebTerminalTarget: () => false,
    isEditableTarget: () => false,
    ...overrides,
  } as Parameters<typeof mobileDrawerKeepsEscape>[1];
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('mobile drawer overlay guards', () => {
  it.each([
    ['web terminal', { isWebTerminalTarget: () => true }],
    ['pending approval', { pendingApproval: true }],
    ['fullscreen artifact', { artifactFullscreen: true }],
  ])('lets the %s keep Escape', (_label, overrides) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    expect(mobileDrawerKeepsEscape(escapeEvent(host), owners(overrides))).toBe(
      true,
    );
    // Control: with no owner the same event reaches the drawer.
    expect(mobileDrawerKeepsEscape(escapeEvent(host), owners())).toBe(false);
  });

  it('lets an open portaled overlay keep Escape, including a nested submenu', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    for (const slot of ['dropdown-menu-content', 'dropdown-menu-sub-content']) {
      const overlay = document.createElement('div');
      overlay.setAttribute('data-slot', slot);
      overlay.setAttribute('data-state', 'open');
      document.body.appendChild(overlay);
      expect(mobileDrawerKeepsEscape(escapeEvent(host), owners())).toBe(true);
      overlay.remove();
      expect(mobileDrawerKeepsEscape(escapeEvent(host), owners())).toBe(false);
    }
  });

  it('lets an open overlay inside the sidebar shadow root keep Escape', () => {
    // Production passes sidebarLayoutRef.current?.getRootNode(), which is a
    // ShadowRoot under `shadowDom: true`. document.querySelector cannot see
    // into it, so this arm is the only thing keeping Escape off the drawer.
    const shell = document.createElement('div');
    document.body.appendChild(shell);
    const root = shell.attachShadow({ mode: 'open' });
    const trigger = document.createElement('button');
    const overlay = document.createElement('div');
    overlay.setAttribute('data-slot', 'dropdown-menu-content');
    overlay.setAttribute('data-state', 'open');
    root.append(trigger, overlay);
    expect(
      document.querySelector('[data-slot="dropdown-menu-content"]'),
    ).toBeNull();
    expect(
      mobileDrawerKeepsEscape(
        escapeEvent(trigger),
        owners({ sidebarRoot: root }),
      ),
    ).toBe(true);
    // Control: the same DOM without the root reaches the drawer, so the arm
    // above is what answers, not the light-DOM query or the target's ancestors.
    expect(mobileDrawerKeepsEscape(escapeEvent(trigger), owners())).toBe(false);
    overlay.remove();
    expect(
      mobileDrawerKeepsEscape(
        escapeEvent(trigger),
        owners({ sidebarRoot: root }),
      ),
    ).toBe(false);
  });

  it('lets Escape aimed inside a closed overlay keep it, and an editable outside the drawer keep it', () => {
    const overlay = document.createElement('div');
    overlay.setAttribute('data-slot', 'dropdown-menu-sub-content');
    const item = document.createElement('button');
    overlay.appendChild(item);
    document.body.appendChild(overlay);
    expect(mobileDrawerKeepsEscape(escapeEvent(item), owners())).toBe(true);

    const input = document.createElement('input');
    document.body.appendChild(input);
    const editable = {
      isEditableTarget: (t: HTMLElement | null) => t === input,
    };
    expect(mobileDrawerKeepsEscape(escapeEvent(input), owners(editable))).toBe(
      true,
    );

    // The drawer's own search input must still close the drawer.
    const shell = document.createElement('div');
    shell.setAttribute('data-sidebar-shell', '');
    const drawerInput = document.createElement('input');
    shell.appendChild(drawerInput);
    document.body.appendChild(shell);
    expect(
      mobileDrawerKeepsEscape(
        escapeEvent(drawerInput),
        owners({ isEditableTarget: () => true }),
      ),
    ).toBe(false);
  });

  it('blocks touch scrolling on the backdrop and page, but not inside the drawer or a portaled submenu', () => {
    const shell = document.createElement('div');
    shell.setAttribute('data-sidebar-shell', '');
    const list = document.createElement('div');
    shell.appendChild(list);
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    shell.appendChild(backdrop);
    document.body.appendChild(shell);
    const page = document.createElement('div');
    document.body.appendChild(page);

    expect(mobileDrawerBlocksTouchScroll(touchEvent(list), 'backdrop')).toBe(
      false,
    );
    expect(
      mobileDrawerBlocksTouchScroll(touchEvent(backdrop), 'backdrop'),
    ).toBe(true);
    expect(mobileDrawerBlocksTouchScroll(touchEvent(page), 'backdrop')).toBe(
      true,
    );

    const sub = document.createElement('div');
    sub.setAttribute('data-slot', 'dropdown-menu-sub-content');
    const subItem = document.createElement('div');
    sub.appendChild(subItem);
    document.body.appendChild(sub);
    expect(mobileDrawerBlocksTouchScroll(touchEvent(subItem), 'backdrop')).toBe(
      false,
    );
  });

  it('reads the composed path so shadow-DOM retargeting cannot hide the real target', () => {
    const sub = document.createElement('div');
    sub.setAttribute('data-slot', 'dropdown-menu-sub-content');
    const subItem = document.createElement('div');
    sub.appendChild(subItem);
    document.body.appendChild(sub);
    const host = document.createElement('div');
    document.body.appendChild(host);

    const scroll = touchEvent(host);
    vi.spyOn(scroll, 'composedPath').mockReturnValue([subItem, host]);
    expect(mobileDrawerBlocksTouchScroll(scroll, 'backdrop')).toBe(false);

    const escape = escapeEvent(host);
    vi.spyOn(escape, 'composedPath').mockReturnValue([subItem, host]);
    expect(mobileDrawerKeepsEscape(escape, owners())).toBe(true);
  });
});
