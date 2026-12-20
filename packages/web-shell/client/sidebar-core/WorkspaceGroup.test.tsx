// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import styles from '../components/sidebar/WorkspaceSection.module.css';
import { WorkspaceGroup } from './WorkspaceGroup';
import { ShowMoreButton } from './ShowMoreButton';

const STORAGE_PREFIX = 'qwen.web-shell.sidebar.workspace-expanded:';

describe('WorkspaceGroup', () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: ComponentProps<typeof WorkspaceGroup>;

  beforeEach(() => {
    localStorage.clear();
    props = {
      storageKey: 'ws-a',
      label: 'Project',
      labelTitle: '/tmp/project',
      children: <div data-testid="row">session row</div>,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(overrides: Partial<typeof props> = {}) {
    props = { ...props, ...overrides };
    await act(async () => root.render(<WorkspaceGroup {...props} />));
  }

  function headerButton() {
    return container.querySelector<HTMLButtonElement>(
      `button.${styles.header}`,
    )!;
  }

  function body() {
    return container.querySelector<HTMLElement>(`.${styles.sessions}`);
  }

  it('renders the folder header with label, tooltip title and open body by default', async () => {
    await render();
    const button = headerButton();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.querySelector(`.${styles.name}`)?.textContent).toBe(
      'Project',
    );
    expect(button.querySelector(`.${styles.name}`)?.getAttribute('title')).toBe(
      '/tmp/project',
    );
    expect(button.querySelector('svg')).not.toBeNull();
    expect(body()?.querySelector('[data-testid="row"]')).not.toBeNull();
  });

  it('persists uncontrolled toggles and unmounts the collapsed body', async () => {
    await render();
    await act(async () => headerButton().click());
    expect(headerButton().getAttribute('aria-expanded')).toBe('false');
    expect(body()).toBeNull();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('false');
    await act(async () => headerButton().click());
    expect(headerButton().getAttribute('aria-expanded')).toBe('true');
    expect(body()).not.toBeNull();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('true');
  });

  it('seeds the expansion from the stored preference', async () => {
    localStorage.setItem(`${STORAGE_PREFIX}ws-a`, 'false');
    await render();
    expect(headerButton().getAttribute('aria-expanded')).toBe('false');
    expect(body()).toBeNull();
  });

  it('keeps expansion preferences isolated per storage key', async () => {
    await act(async () =>
      root.render(
        <>
          <WorkspaceGroup {...props} storageKey="host-a:ws" label="A" />
          <WorkspaceGroup {...props} storageKey="host-b:ws" label="B" />
        </>,
      ),
    );
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      `button.${styles.header}`,
    );
    await act(async () => buttons[0]!.click());
    expect(localStorage.getItem(`${STORAGE_PREFIX}host-a:ws`)).toBe('false');
    expect(localStorage.getItem(`${STORAGE_PREFIX}host-b:ws`)).toBeNull();
    expect(buttons[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(buttons[1]!.getAttribute('aria-expanded')).toBe('true');
  });

  it('forces the body open while searching without persisting, and toggling still flips the base', async () => {
    localStorage.setItem(`${STORAGE_PREFIX}ws-a`, 'false');
    await render({ searchActive: true });
    expect(headerButton().getAttribute('aria-expanded')).toBe('true');
    expect(body()).not.toBeNull();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('false');
    await act(async () => headerButton().click());
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('true');
    await render({ searchActive: false });
    expect(body()).not.toBeNull();
    await act(async () => headerButton().click());
    await render({ searchActive: false });
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('false');
    expect(body()).toBeNull();
  });

  it('defers to the controlled expansion without writing storage', async () => {
    const onExpandedChange = vi.fn();
    await render({ expanded: false, onExpandedChange });
    expect(headerButton().getAttribute('aria-expanded')).toBe('false');
    expect(body()).toBeNull();
    await act(async () => headerButton().click());
    expect(onExpandedChange).toHaveBeenCalledWith(true);
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBeNull();
    expect(headerButton().getAttribute('aria-expanded')).toBe('false');
    await render({ expanded: true, onExpandedChange });
    expect(headerButton().getAttribute('aria-expanded')).toBe('true');
    expect(body()).not.toBeNull();
  });

  it('reveals without persisting when revealWhen becomes true', async () => {
    localStorage.setItem(`${STORAGE_PREFIX}ws-a`, 'false');
    await render({ revealWhen: false });
    expect(body()).toBeNull();
    await render({ revealWhen: true });
    expect(headerButton().getAttribute('aria-expanded')).toBe('true');
    expect(body()).not.toBeNull();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('false');
    await render({ revealWhen: false });
    expect(body()).not.toBeNull();
  });

  it('re-reveals when revealKey changes while revealWhen stays true', async () => {
    await render({ revealWhen: true, revealKey: 'session-one' });
    expect(body()).not.toBeNull();
    await act(async () => headerButton().click());
    expect(body()).toBeNull();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('false');
    await render({ revealWhen: true, revealKey: 'session-two' });
    expect(body()).not.toBeNull();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBe('false');
  });

  it('lets headerOpen override the header state while the body stays open', async () => {
    await render({ expanded: true, headerOpen: false });
    expect(headerButton().getAttribute('aria-expanded')).toBe('false');
    expect(body()).not.toBeNull();
  });

  it('disables the header toggle and hides the body when disabled', async () => {
    const onExpandedChange = vi.fn();
    await render({ disabled: true, onExpandedChange });
    expect(headerButton().disabled).toBe(true);
    expect(body()).toBeNull();
    await act(async () => headerButton().click());
    expect(onExpandedChange).not.toHaveBeenCalled();
    expect(localStorage.getItem(`${STORAGE_PREFIX}ws-a`)).toBeNull();
  });

  it('omits the header entirely with hideHeader but keeps the body', async () => {
    await render({ hideHeader: true });
    expect(container.querySelector('button')).toBeNull();
    expect(body()?.querySelector('[data-testid="row"]')).not.toBeNull();
  });

  it('passes the header open state to renderHeader and replaces the default content', async () => {
    const renderHeader = vi.fn((open: boolean) => (
      <span data-testid="custom-header">{open ? 'open' : 'closed'}</span>
    ));
    await render({ renderHeader, headerOpen: false });
    expect(renderHeader).toHaveBeenCalledWith(false);
    expect(
      container.querySelector('[data-testid="custom-header"]')?.textContent,
    ).toBe('closed');
    expect(container.querySelector(`.${styles.name}`)).toBeNull();
  });

  it('renders the standard empty state only when isEmpty, and lets emptyNode replace it', async () => {
    await render({ isEmpty: true, emptyLabel: 'No sessions' });
    expect(container.querySelector(`.${styles.empty}`)?.textContent).toBe(
      'No sessions',
    );
    await render({ isEmpty: false, emptyLabel: 'No sessions' });
    expect(container.querySelector(`.${styles.empty}`)).toBeNull();
    await render({
      isEmpty: true,
      emptyLabel: 'No sessions',
      emptyNode: <div data-testid="big-empty">nothing here</div>,
    });
    expect(container.querySelector(`.${styles.empty}`)).toBeNull();
    expect(
      container.querySelector('[data-testid="big-empty"]')?.textContent,
    ).toBe('nothing here');
  });

  it('renders the show-more affordance after the body content', async () => {
    const onClick = vi.fn();
    await render({
      showMore: {
        label: 'Show 5 more',
        onClick,
        ariaLabel: 'Show more sessions',
        className: 'host-show-more',
      },
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button.host-show-more',
    )!;
    expect(button.textContent).toBe('Show 5 more');
    expect(button.getAttribute('aria-label')).toBe('Show more sessions');
    expect(button.type).toBe('button');
    await act(async () => button.click());
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('merges headerRowProps, forwards section data attributes and wraps only the header', async () => {
    const onHeaderRowClick = vi.fn();
    await render({
      headerRowProps: {
        className: 'group/host-workspace',
        onClick: onHeaderRowClick,
      },
      sectionProps: { 'data-host-workspace': 'ws-a' },
      wrapHeader: (row) => <div data-testid="header-wrap">{row}</div>,
    });
    const section = container.querySelector<HTMLElement>(
      '[data-host-workspace="ws-a"]',
    )!;
    expect(section.className).toContain(styles.section);
    const headerRow = container.querySelector<HTMLElement>(
      `.${styles.headerRow}`,
    )!;
    expect(headerRow.className).toContain('group/host-workspace');
    expect(
      container
        .querySelector('[data-testid="header-wrap"]')
        ?.contains(headerRow),
    ).toBe(true);
    expect(
      container.querySelector('[data-testid="header-wrap"]')?.contains(body()!),
    ).toBe(false);
    await act(async () => headerRow.click());
    expect(onHeaderRowClick).toHaveBeenCalledOnce();
  });

  it('keeps the body mounted but hidden with bodyHidden', async () => {
    await render({ bodyHidden: true });
    expect(body()?.style.display).toBe('none');
    expect(body()?.querySelector('[data-testid="row"]')).not.toBeNull();
  });

  it('spreads drag handle props onto the header button', async () => {
    const onDragStart = vi.fn();
    await render({ dragHandleProps: { draggable: true, onDragStart } });
    expect(headerButton().draggable).toBe(true);
    await act(async () =>
      headerButton().dispatchEvent(new Event('dragstart', { bubbles: true })),
    );
    expect(onDragStart).toHaveBeenCalled();
  });

  it('suppresses the body when renderBody is false', async () => {
    await render({ renderBody: false });
    expect(body()).toBeNull();
    expect(headerButton()).not.toBeNull();
  });

  it('forwards listRef to the session list container', async () => {
    let attached: HTMLDivElement | null = null;
    await render({
      listRef: (node) => {
        attached = node;
      },
    });
    expect(attached).toBe(body());
    expect((attached as HTMLDivElement | null)?.style.overflowAnchor).toBe(
      'none',
    );
  });
});

describe('ShowMoreButton', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('defaults to the shared ghost button look and honors a host className', async () => {
    const onClick = vi.fn();
    await act(async () =>
      root.render(
        <ShowMoreButton label="More" onClick={onClick} ariaLabel="Load more" />,
      ),
    );
    const button = container.querySelector<HTMLButtonElement>('button')!;
    expect(button.className).toContain('inline-flex');
    expect(button.getAttribute('aria-label')).toBe('Load more');
    await act(async () => button.click());
    expect(onClick).toHaveBeenCalledOnce();
    await act(async () =>
      root.render(
        <ShowMoreButton
          label="More"
          onClick={onClick}
          className="host-class"
          disabled
        />,
      ),
    );
    const overridden = container.querySelector<HTMLButtonElement>('button')!;
    expect(overridden.className).toBe('host-class');
    expect(overridden.disabled).toBe(true);
  });
});
