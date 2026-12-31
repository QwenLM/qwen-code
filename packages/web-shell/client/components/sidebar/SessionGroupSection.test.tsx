// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import { I18nProvider } from '../../i18n';
import { SessionGroupSection } from './SessionGroupSection';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('SessionGroupSection', () => {
  it('renders a supplied source icon instead of a color dot', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="scheduled-task:task-1"
            label="Review PRs"
            count={1}
            expanded
            icon={<svg data-testid="scheduled-task-icon" />}
            onToggle={() => {}}
          >
            <div>Run 1</div>
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="scheduled-task-icon"]'),
    ).not.toBeNull();
    expect(container.querySelector('[class*="sessionGroupDot"]')).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  it('renders only the list when the header is hidden', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="ungrouped"
            label="Ungrouped"
            count={1}
            expanded
            hideHeader
            onToggle={() => {}}
          >
            <div>Session 1</div>
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    expect(container.textContent).toBe('Session 1');
    expect(container.querySelector('section, button')).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  it('expands ten sessions at a time and resets after collapsing', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (expanded: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionGroupSection
              id="group"
              label="Group"
              count={16}
              expanded={expanded}
              onToggle={() => {}}
            >
              {Array.from({ length: 16 }, (_, index) => (
                <div key={index}>Session {index + 1}</div>
              ))}
            </SessionGroupSection>
          </I18nProvider>,
        );
      });
    };
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    render(true);
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');
    expect(container.textContent).not.toContain('Session 16');
    expect(expandButton()?.textContent).toBe('Show 1 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 16');
    expect(expandButton()).toBeUndefined();

    render(false);
    render(true);
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');

    act(() => root.unmount());
    container.remove();
  });

  it('shows every session when preview limiting is disabled', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="group"
            label="Group"
            count={6}
            expanded
            limitSessions={false}
            onToggle={() => {}}
          >
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index}>Session {index + 1}</div>
            ))}
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Session 6');
    expect(container.textContent).not.toMatch(/Show \d+ more/);
    act(() => root.unmount());
    container.remove();
  });

  it('renders a single always-visible overflow menu for rename/delete on touch', async () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionGroupSection
            id="group-touch"
            label="Sprint"
            count={1}
            expanded
            isTouchActions
            onToggle={() => {}}
            onRename={onRename}
            onDelete={onDelete}
            renameLabel="Rename group"
            deleteLabel="Delete group"
          >
            <div>Session 1</div>
          </SessionGroupSection>
        </I18nProvider>,
      );
    });

    const actionsWrapper = container.querySelector(
      '[data-touch-actions="true"]',
    );
    expect(actionsWrapper).not.toBeNull();
    const triggers = actionsWrapper!.querySelectorAll('button');
    expect(triggers).toHaveLength(1);

    await act(async () => {
      triggers[0]!.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 0,
          ctrlKey: false,
        }),
      );
      triggers[0]!.click();
      await Promise.resolve();
    });

    const menuItems = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(menuItems.map((el) => el.textContent?.trim())).toEqual([
      'Rename group',
      'Delete group',
    ]);
    act(() => {
      menuItems[0]!.click();
    });
    expect(onRename).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    container.remove();
  });

  it('reports menu close when isTouchActions flips false while the touch group menu is open', async () => {
    const onMenuOpenChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderGroup = (isTouchActions: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionGroupSection
              id="group-flip"
              label="Sprint"
              count={1}
              expanded
              isTouchActions={isTouchActions}
              onToggle={() => {}}
              onRename={() => {}}
              onDelete={() => {}}
              onMenuOpenChange={onMenuOpenChange}
            >
              <div>Session 1</div>
            </SessionGroupSection>
          </I18nProvider>,
        );
      });
    };

    renderGroup(true);
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-touch-actions="true"] button',
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 0,
          ctrlKey: false,
        }),
      );
      trigger.click();
      await Promise.resolve();
    });
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true);

    renderGroup(false);
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false);

    act(() => root.unmount());
    container.remove();
  });

  it('reports controlled visibleCount expansion and collapse reset via onVisibleCountChange', () => {
    const onVisibleCountChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderControlled = (visibleCount: number, expanded: boolean) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SessionGroupSection
              id="group-controlled"
              label="Controlled"
              count={16}
              expanded={expanded}
              visibleCount={visibleCount}
              onVisibleCountChange={onVisibleCountChange}
              onToggle={() => {}}
            >
              {Array.from({ length: 16 }, (_, index) => (
                <div key={index}>Session {index + 1}</div>
              ))}
            </SessionGroupSection>
          </I18nProvider>,
        );
      });
    };

    renderControlled(SIDEBAR_SESSION_PREVIEW_LIMIT, true);
    const showMore = Array.from(container.querySelectorAll('button')).find(
      (btn) => /^Show \d+ more$/.test(btn.textContent ?? ''),
    );
    expect(showMore).toBeDefined();
    act(() => showMore!.click());
    expect(onVisibleCountChange).toHaveBeenLastCalledWith(
      SIDEBAR_SESSION_PREVIEW_LIMIT + SIDEBAR_SESSION_EXPAND_STEP,
    );

    renderControlled(10, true);
    onVisibleCountChange.mockClear();
    renderControlled(10, false);
    expect(onVisibleCountChange).toHaveBeenCalledWith(
      SIDEBAR_SESSION_PREVIEW_LIMIT,
    );

    // Unmounting an expanded controlled group resets its lifted preview count.
    renderControlled(15, true);
    onVisibleCountChange.mockClear();
    act(() => root.unmount());
    expect(onVisibleCountChange).toHaveBeenCalledWith(
      SIDEBAR_SESSION_PREVIEW_LIMIT,
    );
    container.remove();
  });
});
