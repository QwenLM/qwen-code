// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import postcss from 'postcss';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { ChatContextHeader } from './ChatContextHeader';
import styles from './ChatContextHeader.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.useRealTimers();
});

function mount(
  props: Partial<Parameters<typeof ChatContextHeader>[0]> = {},
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <ChatContextHeader
          content="Session title"
          environmentOpen={false}
          environmentAvailable
          rightPanelOpen={false}
          rightPanelAvailable={false}
          onToggleEnvironment={vi.fn()}
          onToggleRightPanel={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

/**
 * The shipped phone-breakpoint selector that hides the session title, with the
 * CSS-module local names resolved to the hashed names the component renders, so
 * a test can evaluate it against real DOM instead of matching rule text.
 */
function phoneTitleHidingSelector(): string {
  const css = readFileSync(
    resolve(__dirname, 'ChatContextHeader.module.css'),
    'utf8',
  );
  const hiding: string[] = [];
  postcss.parse(css).walkAtRules('media', (rule) => {
    if (!rule.params.includes('max-width: 640px')) return;
    rule.walkRules((child) => {
      if (!child.selector.includes('.titleText')) return;
      const hides = child.some(
        (node) =>
          node.type === 'decl' &&
          node.prop === 'display' &&
          node.value === 'none',
      );
      if (hides) hiding.push(child.selector);
    });
  });
  expect(hiding).toHaveLength(1);
  return hiding[0]!.replace(/\.([A-Za-z][\w-]*)/g, (match, name: string) => {
    const resolved = (styles as unknown as Record<string, string>)[name];
    return typeof resolved === 'string' && resolved ? `.${resolved}` : match;
  });
}

describe('ChatContextHeader', () => {
  it('uses the correct Russian singular label for one scheduled task', () => {
    mount(
      {
        scheduledTaskCount: 1,
        scheduledTaskActiveCount: 1,
        scheduledTaskNextRunAt: Date.now() + 60_000,
        onOpenScheduledTasks: vi.fn(),
      },
      'ru',
    );
    const button = container?.querySelector(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label') ?? '').toContain(
      'Задача по расписанию (1)',
    );
  });

  it('renders custom content inside the persistent action shell', () => {
    const view = mount({ content: <span>Custom header</span> });

    expect(view.textContent).toContain('Custom header');
    expect(view.querySelectorAll('button')).toHaveLength(1);
  });

  it('renders secondary content beside the title when provided', () => {
    const view = mount({
      secondaryContent: <span data-testid="secondary">PR status</span>,
    });
    const secondary = view.querySelector('[data-testid="secondary"]')!;
    const content = secondary.parentElement!.parentElement!;

    expect(secondary.textContent).toBe('PR status');
    expect(content.className).toContain(styles.contentWithSecondary);
  });

  it('renders the location slot only when provided', () => {
    const withLocation = mount({
      location: <span data-testid="fake-location">Remote · host</span>,
    });
    expect(
      withLocation.querySelector('[data-testid="fake-location"]')?.textContent,
    ).toBe('Remote · host');

    const withoutLocation = mount();
    expect(
      withoutLocation.querySelector('[data-testid="fake-location"]'),
    ).toBeNull();
  });

  it('hides the right-panel action until content exists', () => {
    const view = mount();

    expect(
      view.querySelector('button[aria-label="Toggle right panel"]'),
    ).toBeNull();
  });

  it('hides the environment action until content exists', () => {
    const view = mount({ environmentAvailable: false });

    expect(
      view.querySelector('button[aria-label="Toggle environment information"]'),
    ).toBeNull();
  });

  it('lights the environment activity dot only while work is in progress', () => {
    const idle = mount();
    expect(
      idle.querySelector('[data-testid="chat-header-environment-activity"]'),
    ).toBeNull();

    const running = mount({ environmentRunning: true });
    const dot = running
      .querySelector('button[aria-label="Toggle environment information"]')
      ?.querySelector('[data-testid="chat-header-environment-activity"]');
    expect(dot).not.toBeNull();
    expect(
      running.querySelectorAll(
        '[data-testid="chat-header-environment-activity"]',
      ),
    ).toHaveLength(1);
    // Decorative: the button keeps its own stable accessible name.
    expect(dot?.getAttribute('aria-hidden')).toBe('true');
  });

  it('toggles each available panel independently', () => {
    const onToggleEnvironment = vi.fn();
    const onToggleRightPanel = vi.fn();
    const view = mount({
      rightPanelAvailable: true,
      onToggleEnvironment,
      onToggleRightPanel,
    });

    act(() => {
      view
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle environment information"]',
        )
        ?.click();
      view
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });

    expect(onToggleEnvironment).toHaveBeenCalledOnce();
    expect(onToggleRightPanel).toHaveBeenCalledOnce();
  });

  it('keeps the right-panel action to the right of the environment action', () => {
    const view = mount({ rightPanelAvailable: true });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );

    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Toggle environment information',
      'Toggle right panel',
    ]);
  });

  it('opens the token usage panel from the trailing header action', () => {
    const onOpenTokenUsage = vi.fn();
    const view = mount({ rightPanelAvailable: true, onOpenTokenUsage });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );

    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Toggle environment information',
      'Session usage and time',
      'Toggle right panel',
    ]);
    act(() => actions[1]!.click());
    expect(onOpenTokenUsage).toHaveBeenCalledOnce();
  });

  it('hides the token usage action when no session is available', () => {
    const view = mount();
    expect(
      view.querySelector('button[aria-label="Session usage and time"]'),
    ).toBeNull();
  });

  it('keeps a lone panel action inline on phones', () => {
    const view = mount({
      compactActions: true,
      environmentAvailable: false,
      onOpenContextUsage: vi.fn(),
    });
    expect(view.querySelector('[aria-label="More actions"]')).toBeNull();
    expect(view.querySelector('[aria-label="Context Usage"]')).not.toBeNull();
  });

  it('groups only available panels and keeps activity visible on phones', async () => {
    const onToggleRightPanel = vi.fn();
    const view = mount({
      compactActions: true,
      environmentRunning: true,
      onOpenContextUsage: vi.fn(),
      rightPanelAvailable: true,
      onToggleRightPanel,
    });
    expect(
      view.querySelector('[data-testid="chat-header-environment-activity"]'),
    ).not.toBeNull();
    const trigger = view.querySelector<HTMLButtonElement>(
      '[aria-label="More actions"]',
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const items = document.querySelectorAll<HTMLElement>('[role="menuitem"]');
    expect(Array.from(items, (item) => item.textContent)).toEqual([
      'Context Usage',
      'Toggle right panel',
      'Toggle environment information',
    ]);
    await act(async () => items[1]!.click());
    expect(onToggleRightPanel).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('opens context usage independently of token usage', () => {
    const onOpenContextUsage = vi.fn();
    const onOpenTokenUsage = vi.fn();
    const view = mount({ onOpenContextUsage, onOpenTokenUsage });
    act(() => {
      view
        .querySelector<HTMLButtonElement>('[aria-label="Context Usage"]')!
        .click();
    });
    expect(onOpenContextUsage).toHaveBeenCalledOnce();
    expect(onOpenTokenUsage).not.toHaveBeenCalled();
  });

  it('hides context usage when its callback is omitted', () => {
    const view = mount({ onOpenTokenUsage: vi.fn() });
    expect(view.querySelector('[aria-label="Context Usage"]')).toBeNull();
  });

  it('renders the leading action slot ahead of the other actions with the shared action class', () => {
    let receivedClassName: string | undefined;
    const view = mount({
      rightPanelAvailable: true,
      renderLeadingAction: (actionClassName) => {
        receivedClassName = actionClassName;
        return (
          <button
            type="button"
            className={actionClassName}
            aria-label="Mobile access"
          />
        );
      },
    });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );
    const environmentButton = view.querySelector<HTMLButtonElement>(
      '[aria-label="Toggle environment information"]',
    );

    expect(environmentButton?.className).toBeTruthy();
    expect(receivedClassName).toBe(environmentButton?.className);
    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Mobile access',
      'Toggle environment information',
      'Toggle right panel',
    ]);
  });

  it.each([
    [
      { workspaceName: 'api', workspacePath: '/work/api' },
      'Workspace: api',
      'api/work/api',
    ],
    [{ workspaceName: 'api' }, 'Workspace: api', 'api'],
    [{}, 'No workspace', 'No workspace'],
  ])('reveals the workspace details on hover: %j', (props, label, text) => {
    vi.useFakeTimers();
    const view = mount(props);
    const icon = view.querySelector<HTMLElement>(
      '[data-testid="chat-header-workspace"]',
    )!;
    expect(icon.getAttribute('aria-label')).toBe(label);
    expect(icon.querySelector('.lucide-folder-closed')).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    act(() => {
      icon.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(text);
  });

  it('opens workspace files from a button while retaining the tooltip', () => {
    vi.useFakeTimers();
    const onOpenFiles = vi.fn();
    const view = mount({
      workspaceName: 'api',
      workspacePath: '/work/api',
      onOpenFiles,
    });
    const button = view.querySelector<HTMLButtonElement>(
      'button[data-testid="chat-header-workspace"]',
    )!;
    expect(button.type).toBe('button');
    expect(button.getAttribute('aria-label')).toBe(
      'Browse workspace files: Workspace: api',
    );
    act(() => {
      button.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'api/work/api',
    );
    act(() => button.click());
    expect(onOpenFiles).toHaveBeenCalledOnce();
  });

  it('keeps the workspace icon informational when files are unavailable', () => {
    const view = mount({ workspaceName: 'api', workspacePath: '/work/api' });

    expect(view.querySelectorAll('button')).toHaveLength(1);
    expect(
      view.querySelector('[data-testid="chat-header-workspace"]')?.tagName,
    ).toBe('SPAN');
  });

  it('shows the artifacts entry with its count and opens the panel on click', () => {
    const onOpenArtifacts = vi.fn();
    const view = mount({ artifactCount: 3, onOpenArtifacts });
    const entry = view.querySelector<HTMLButtonElement>(
      '[data-web-shell-artifacts-entry]',
    );

    expect(entry).not.toBeNull();
    expect(entry!.getAttribute('aria-label')).toBe('Artifacts (3)');
    expect(entry!.textContent).toContain('3');
    act(() => entry!.click());
    expect(onOpenArtifacts).toHaveBeenCalledOnce();
  });

  it('announces an open artifacts panel in the compact menu', async () => {
    const view = mount({
      compactActions: true,
      rightPanelOpen: true,
      artifactsTabActive: true,
      artifactCount: 0,
      onOpenArtifacts: vi.fn(),
    });
    await act(async () => {
      view
        .querySelector('[aria-label="More actions"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
    });
    expect(
      document
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('returns focus to More before opening folded artifacts and restores their shortcut on resize', async () => {
    let resize: (width: number) => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(
          callback: (entries: { contentRect: { width: number } }[]) => void,
        ) {
          resize = (width) => callback([{ contentRect: { width } }]);
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    try {
      const open = vi.fn(() => document.activeElement);
      const view = mount({
        compactActions: true,
        artifactCount: 3,
        onOpenArtifacts: open,
      });
      const more = view.querySelector<HTMLButtonElement>(
        '[aria-label="More actions"]',
      )!;
      const entry = '[data-web-shell-artifacts-entry]';
      act(() => resize(350));
      expect(view.querySelector(entry)?.textContent).toBe('3');
      act(() => resize(280));
      expect(view.querySelector(entry)).toBeNull();
      await act(async () => {
        more.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const item = document.querySelector<HTMLElement>(
        `[role="menuitemcheckbox"]${entry}`,
      )!;
      expect(item.getAttribute('aria-checked')).toBe('false');
      expect(item.textContent).toBe('Artifacts (3)');
      await act(async () => item.click());
      await vi.waitFor(() => expect(open).toHaveReturnedWith(more));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reflects the right panel open state on the artifacts entry', () => {
    const closed = mount({
      artifactCount: 3,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: false,
    });
    expect(
      closed
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');

    const open = mount({
      artifactCount: 3,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: true,
    });
    expect(
      open
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('hides the artifacts entry when the count is zero', () => {
    const view = mount({ artifactCount: 0, onOpenArtifacts: vi.fn() });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  it('keeps the artifacts entry as the close affordance for a restored zero-artifact artifacts tab', () => {
    const view = mount({
      artifactCount: 0,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: true,
      artifactsTabActive: true,
    });
    const entry = view.querySelector('[data-web-shell-artifacts-entry]');
    expect(entry).not.toBeNull();
    expect(entry!.getAttribute('aria-pressed')).toBe('true');
  });

  it('does not invent an artifacts entry for unrelated open tabs at zero artifacts', () => {
    const view = mount({
      artifactCount: 0,
      onOpenArtifacts: vi.fn(),
      rightPanelOpen: true,
      artifactsTabActive: false,
    });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  it('hides the artifacts entry when the count is omitted', () => {
    const view = mount({ onOpenArtifacts: vi.fn() });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  it('hides the artifacts entry when no open callback is provided', () => {
    const view = mount({ artifactCount: 3 });
    expect(view.querySelector('[data-web-shell-artifacts-entry]')).toBeNull();
  });

  it('localizes the artifacts entry label', () => {
    const view = mount({ artifactCount: 3, onOpenArtifacts: vi.fn() }, 'zh-CN');
    expect(
      view
        .querySelector('[data-web-shell-artifacts-entry]')
        ?.getAttribute('aria-label'),
    ).toBe('产物（3）');
  });

  it('places the artifacts entry after the right-panel action', () => {
    const view = mount({
      rightPanelAvailable: true,
      artifactCount: 2,
      onOpenArtifacts: vi.fn(),
    });
    const actions = Array.from(
      view.querySelectorAll<HTMLButtonElement>('button'),
    );

    expect(actions.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Toggle environment information',
      'Toggle right panel',
      'Artifacts (2)',
    ]);
  });

  it('shows the scheduled tasks entry with countdown or count and opens on click', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
    const onOpenScheduledTasks = vi.fn();

    const single = mount({
      scheduledTaskCount: 1,
      scheduledTaskActiveCount: 1,
      scheduledTaskNextRunAt: Date.parse('2026-06-01T08:05:00Z'),
      onOpenScheduledTasks,
    });
    const singleButton = single.querySelector<HTMLButtonElement>(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(singleButton).not.toBeNull();
    expect(singleButton?.getAttribute('data-active')).toBe('true');
    expect(singleButton?.textContent).toBe('5m');
    expect(singleButton?.getAttribute('aria-label')).toContain('Next in 5m');
    expect(singleButton?.getAttribute('title')).toContain('Next in 5m');
    act(() => singleButton?.click());
    expect(onOpenScheduledTasks).toHaveBeenCalledOnce();

    const paused = mount({
      scheduledTaskCount: 2,
      scheduledTaskActiveCount: 0,
      scheduledTaskNextRunAt: null,
      onOpenScheduledTasks,
    });
    const pausedButton = paused.querySelector<HTMLButtonElement>(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(pausedButton?.getAttribute('data-active')).toBe('false');
    expect(pausedButton?.textContent).toBe('2');

    const due = mount({
      scheduledTaskCount: 1,
      scheduledTaskActiveCount: 1,
      scheduledTaskNextRunAt: Date.parse('2026-06-01T08:00:00Z'),
      onOpenScheduledTasks,
    });
    const dueEntry = due.querySelector(
      '[data-web-shell-scheduled-tasks-entry]',
    );
    expect(dueEntry?.getAttribute('aria-label')).toContain('Due now');
    expect(dueEntry?.getAttribute('title')).toContain('Due now');
    expect(dueEntry?.getAttribute('title')).not.toContain('Next in Due now');

    const empty = mount({
      scheduledTaskCount: 0,
      scheduledTaskActiveCount: 0,
      onOpenScheduledTasks,
    });
    expect(
      empty.querySelector('[data-web-shell-scheduled-tasks-entry]'),
    ).toBeNull();
  });

  it('raises header controls and sidebar new-chat targets to 44px only under coarse pointers', () => {
    const headerCss = postcss.parse(
      readFileSync(
        resolve(__dirname, './ChatContextHeader.module.css'),
        'utf8',
      ),
    );
    let headerCoarseHeight44 = false;
    let headerCoarsePadding4 = false;
    let compactActionCoarseWidth44 = false;
    let headerBaseHeight44 = false;
    headerCss.walkRules((rule) => {
      const parent = rule.parent;
      const decls = new Map<string, string>();
      rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
      if (
        parent?.type === 'atrule' &&
        parent.name === 'media' &&
        parent.params === '(hover: none) and (pointer: coarse)'
      ) {
        if (
          rule.selector.includes('.header') &&
          decls.get('padding-block') === '4px'
        ) {
          headerCoarsePadding4 = true;
        }
        if (
          rule.selector.includes('.workspaceIcon') &&
          rule.selector.includes(
            '.action:not([data-web-shell-session-pr-summary])',
          ) &&
          decls.get('min-height') === '44px'
        ) {
          headerCoarseHeight44 = true;
        }
        if (
          rule.selector.includes('.header[data-compact] .action') &&
          rule.selector.includes("aria-haspopup='menu'") &&
          decls.get('min-width') === '44px'
        ) {
          compactActionCoarseWidth44 = true;
        }
      } else if (
        (rule.selector.includes('.workspaceIcon') ||
          rule.selector.includes('.action')) &&
        decls.get('min-height') === '44px'
      ) {
        headerBaseHeight44 = true;
      }
    });
    expect(headerCoarsePadding4).toBe(true);
    expect(headerCoarseHeight44).toBe(true);
    expect(compactActionCoarseWidth44).toBe(true);
    expect(headerBaseHeight44).toBe(false);

    const sidebarCss = postcss.parse(
      readFileSync(
        resolve(__dirname, './sidebar/WebShellSidebar.module.css'),
        'utf8',
      ),
    );
    let sidebarNewChatCoarse44 = false;
    let sidebarCollapsedNewChatCoarse44 = false;
    let sidebarBaseHeight44 = false;
    sidebarCss.walkRules((rule) => {
      const parent = rule.parent;
      if (!rule.selector.includes('.newChatButton')) return;
      if (
        parent?.type === 'atrule' &&
        parent.name === 'media' &&
        parent.params === '(hover: none) and (pointer: coarse)'
      ) {
        rule.walkDecls((decl) => {
          if (decl.prop === 'min-height' && decl.value === '44px') {
            sidebarNewChatCoarse44 = true;
          }
          if (
            rule.selector.includes('.collapsed') &&
            decl.prop === 'width' &&
            decl.value === '44px'
          ) {
            sidebarCollapsedNewChatCoarse44 = true;
          }
        });
      } else {
        rule.walkDecls((decl) => {
          if (decl.prop === 'min-height' && decl.value === '44px') {
            sidebarBaseHeight44 = true;
          }
        });
      }
    });
    expect(sidebarNewChatCoarse44).toBe(true);
    expect(sidebarCollapsedNewChatCoarse44).toBe(true);
    expect(sidebarBaseHeight44).toBe(false);
  });

  it('renders a clickable parent session breadcrumb when parentSession and content are present', () => {
    const onOpen = vi.fn();
    const view = mount({
      content: 'Child task',
      parentSession: { label: 'Main session', onOpen },
    });

    const breadcrumb = view.querySelector<HTMLButtonElement>(
      '[data-testid="chat-header-parent-session"]',
    );
    expect(breadcrumb).not.toBeNull();
    expect(breadcrumb?.textContent).toContain('Main session');
    expect(breadcrumb?.getAttribute('aria-label')).toBe(
      'Back to parent session: Main session',
    );
    expect(view.textContent).toContain('Child task');
    act(() => breadcrumb?.click());
    expect(onOpen).toHaveBeenCalledOnce();

    // Hidden when the header suppresses its content (e.g. empty state).
    const noContent = mount({
      content: null,
      parentSession: { label: 'Main session', onOpen },
    });
    expect(
      noContent.querySelector('[data-testid="chat-header-parent-session"]'),
    ).toBeNull();
  });

  it('renders a read-only parent label when navigation is refused and avoids double-prefix fallback aria-label', () => {
    const readOnlyView = mount({
      content: 'Child task',
      parentSession: { label: 'Parent in another workspace' },
    });
    expect(
      readOnlyView.querySelector('[data-testid="chat-header-parent-session"]'),
    ).toBeNull();
    const readOnly = readOnlyView.querySelector(
      '[data-testid="chat-header-parent-session-readonly"]',
    );
    expect(readOnly?.tagName).toBe('SPAN');
    expect(readOnly?.textContent).toContain('Parent in another workspace');

    const fallbackView = mount({
      content: 'Orphan child',
      parentSession: {
        label: 'Parent session',
        hasResolvedName: false,
        onOpen: vi.fn(),
      },
    });
    const fallbackButton = fallbackView.querySelector(
      '[data-testid="chat-header-parent-session"]',
    );
    expect(fallbackButton?.getAttribute('aria-label')).toBe('Parent session');
  });

  it('paints the breadcrumb focus ring inward so .content overflow: hidden does not clip it', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const css = readFileSync(
      resolve(__dirname, 'ChatContextHeader.module.css'),
      'utf8',
    );
    const focusMatch = css.match(
      /\.parentBreadcrumb:focus-visible\s*\{[^}]*outline-offset:\s*(-?\d+(?:\.\d+)?)px;/,
    );
    expect(focusMatch).not.toBeNull();
    expect(Number(focusMatch![1])).toBeLessThanOrEqual(0);
  });

  it('renders the stack entry beside the title without a parent breadcrumb', () => {
    const view = mount({
      stackEntry: <button data-testid="chat-header-session-stack">2/3</button>,
    });

    const line = view.querySelector(`.${styles.titleLine}`);
    expect(line).not.toBeNull();
    expect(
      line?.querySelector('[data-testid="chat-header-session-stack"]'),
    ).not.toBeNull();
    expect(
      line?.querySelector('[data-testid="chat-header-parent-session"]'),
    ).toBeNull();
    expect(line?.querySelector(`.${styles.breadcrumbSeparator}`)).toBeNull();
    expect(line?.textContent).toContain('Session title');
  });

  it('keeps the parent breadcrumb first and the stack entry last', () => {
    const view = mount({
      parentSession: { label: 'Parent', onOpen: vi.fn() },
      stackEntry: <button data-testid="chat-header-session-stack">2/3</button>,
    });

    const line = view.querySelector(`.${styles.titleLine}`)!;
    const order = [...line.children].map((child) =>
      child.getAttribute('data-testid') === 'chat-header-parent-session'
        ? 'parent'
        : child.getAttribute('data-testid') === 'chat-header-session-stack'
          ? 'stack'
          : child.className.includes(styles.breadcrumbSeparator)
            ? 'separator'
            : 'title',
    );
    expect(order).toEqual(['parent', 'separator', 'title', 'stack']);
  });

  it('renders the title bare when neither breadcrumb nor stack entry exists', () => {
    const view = mount();

    expect(view.querySelector(`.${styles.titleLine}`)).toBeNull();
    expect(view.textContent).toContain('Session title');
  });

  it('gives the stack pill the same touch target as the parent breadcrumb', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const postcss = (await import('postcss')).default;
    const css = readFileSync(
      resolve(__dirname, 'ChatContextHeader.module.css'),
      'utf8',
    );
    const root = postcss.parse(css);
    const coarse: string[] = [];
    root.walkAtRules('media', (rule) => {
      if (!rule.params.includes('pointer: coarse')) return;
      rule.walkRules((child) => {
        if (child.selector.includes('.stackEntry'))
          coarse.push(child.toString());
      });
    });
    expect(coarse.join('\n')).toMatch(/min-height:\s*32px/);
  });

  it('hides the phone title only for a stack pill that is actually shown', () => {
    const interactive = mount({
      stackEntry: (
        <button className={styles.stackEntry} type="button">
          2/3
        </button>
      ),
    });
    expect(
      interactive
        .querySelector(`.${styles.titleText}`)!
        .matches(phoneTitleHidingSelector()),
    ).toBe(true);
  });

  it('keeps the phone title when the read-only stack pill is hidden', () => {
    const readOnly = mount({
      stackEntry: (
        <span
          className={`${styles.stackEntry} ${styles.stackEntryReadOnly}`}
          data-testid="chat-header-session-stack-readonly"
        >
          1/3
        </span>
      ),
    });
    expect(
      readOnly
        .querySelector(`.${styles.titleText}`)!
        .matches(phoneTitleHidingSelector()),
    ).toBe(false);
  });

  it('bounds the location slot with overflow clipping and zero-basis content so badges cannot overlap trailing actions', () => {
    const css = readFileSync(
      resolve(__dirname, 'ChatContextHeader.module.css'),
      'utf8',
    );
    const root = postcss.parse(css);
    const rootDecls = (selector: string): Record<string, string> => {
      const decls: Record<string, string> = {};
      root.walkRules((rule) => {
        if (rule.parent?.type !== 'root' || rule.selector !== selector) return;
        rule.walkDecls((decl) => {
          decls[decl.prop] = decl.value;
        });
      });
      return decls;
    };

    const contentDecls = rootDecls('.content');
    expect(contentDecls['min-width']).toBe('0');
    expect(contentDecls['flex']).toBe('1 1 0%');

    const locationDecls = rootDecls('.location');
    expect(locationDecls['display']).toBe('flex');
    expect(locationDecls['min-width']).toBe('0');
    expect(locationDecls['max-width']).toBe('40%');
    expect(locationDecls['flex']).toBe('0 1 auto');
    expect(locationDecls['align-items']).toBe('center');
    expect(locationDecls['overflow']).toBe('hidden');
    expect(locationDecls['margin-inline']).toBe('8px');
    expect(rootDecls('.location:empty')['display']).toBe('none');

    let phoneLocationDecls: Record<string, string> | undefined;
    root.walkAtRules('media', (atRule) => {
      if (!atRule.params.includes('max-width: 420px')) return;
      atRule.walkRules((rule) => {
        if (rule.selector !== '.location') return;
        phoneLocationDecls = {};
        rule.walkDecls((decl) => {
          phoneLocationDecls![decl.prop] = decl.value;
        });
      });
    });
    expect(phoneLocationDecls?.['margin-inline']).toBe('4px');

    const view = mount({
      location: <span data-testid="status-pill">Thinking / responding</span>,
    });
    const slot = view.querySelector('[data-testid="chat-header-location"]');
    expect(slot).not.toBeNull();
    expect(slot?.className).toContain(styles.location);
    expect(slot?.matches(':empty')).toBe(false);
  });

  it('matches :empty on chat-header-location only when the location element renders null', () => {
    const EmptyLocation = () => null;
    const view = mount({
      location: <EmptyLocation />,
    });
    const slot = view.querySelector('[data-testid="chat-header-location"]');
    expect(slot).not.toBeNull();
    expect(slot?.className).toContain(styles.location);
    expect(slot?.matches(':empty')).toBe(true);
  });
});

describe('ChatContextHeader session title single-click rename', () => {
  afterEach(() => {
    // The jsdom document outlives the test: drop any text selection so a
    // selection-guard case cannot leak into the next one.
    window.getSelection()?.removeAllRanges();
  });

  function headerProps(
    rename: (displayName: string) => Promise<unknown>,
    overrides: Partial<Parameters<typeof ChatContextHeader>[0]> = {},
    sessionId = 'sess-1',
  ): Partial<Parameters<typeof ChatContextHeader>[0]> {
    return {
      content: 'Session title',
      titleRename: { sessionId, rename },
      ...overrides,
    };
  }

  function rerender(
    props: Partial<Parameters<typeof ChatContextHeader>[0]>,
  ): void {
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ChatContextHeader
            content="Session title"
            environmentOpen={false}
            environmentAvailable
            rightPanelOpen={false}
            rightPanelAvailable={false}
            onToggleEnvironment={vi.fn()}
            onToggleRightPanel={vi.fn()}
            {...props}
          />
        </I18nProvider>,
      );
    });
  }

  function findTitle(): HTMLElement {
    const title = container!.querySelector<HTMLElement>(
      '[data-web-shell-pane-title]',
    );
    expect(title).not.toBeNull();
    return title as HTMLElement;
  }

  function findRenameInput(): HTMLInputElement | null {
    return container!.querySelector<HTMLInputElement>(
      '[data-web-shell-pane-title-input]',
    );
  }

  async function openRename(): Promise<void> {
    await act(async () => {
      findTitle().dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      );
    });
  }

  function setRenameValue(value: string): void {
    const input = findRenameInput() as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function pressKey(
    target: HTMLElement,
    init: KeyboardEventInit,
  ): Promise<KeyboardEvent> {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    await act(async () => {
      target.dispatchEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return event;
  }

  function pressRenameKey(
    key: string,
    init: KeyboardEventInit = {},
  ): Promise<KeyboardEvent> {
    return pressKey(findRenameInput() as HTMLInputElement, { key, ...init });
  }

  function selectTitleText(): void {
    const range = document.createRange();
    range.selectNodeContents(findTitle());
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
  }

  it('opens the inline rename input on a single title click, prefilled and focused', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    const input = findRenameInput();
    expect(input).not.toBeNull();
    expect(input?.value).toBe('Session title');
    expect(input?.maxLength).toBe(256);
    expect(input?.getAttribute('aria-label')).toBe('Rename: Session title');
    expect(document.activeElement).toBe(input);
    expect(rename).not.toHaveBeenCalled();
  });

  it('saves the trimmed name on Enter and hands focus back to the title', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    setRenameValue('  Header renamed  ');
    await pressRenameKey('Enter');
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith('Header renamed');
    expect(findRenameInput()).toBeNull();
    expect(document.activeElement).toBe(findTitle());
  });

  it('bails on Enter without editing: no write, form closes', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    await pressRenameKey('Enter');
    expect(rename).not.toHaveBeenCalled();
    expect(findRenameInput()).toBeNull();
  });

  it('does not write the stale prefill when the title moves under an open editor', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename, { content: 'New session' }));
    await openRename();
    expect(findRenameInput()?.value).toBe('New session');
    // The real name arrives while the editor is open; Enter only dismisses.
    rerender(headerProps(rename, { content: 'Real title' }));
    await pressRenameKey('Enter');
    expect(rename).not.toHaveBeenCalled();
    expect(findRenameInput()).toBeNull();
  });

  it('cancels on Escape without saving and hands focus back to the title', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    setRenameValue('Whatever');
    await pressRenameKey('Escape');
    expect(findRenameInput()).toBeNull();
    expect(rename).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(findTitle());
  });

  it('cancels on blur without saving', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    setRenameValue('Whatever');
    await act(async () => {
      (findRenameInput() as HTMLInputElement).blur();
    });
    expect(findRenameInput()).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });

  it('closes without saving when the name is empty', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    setRenameValue('   ');
    await pressRenameKey('Enter');
    expect(findRenameInput()).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });

  it('ignores the Enter that commits an IME composition', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    await openRename();
    setRenameValue('huiyijilu');
    await pressRenameKey('Enter', { keyCode: 229 });
    await pressRenameKey('Enter', { isComposing: true });
    expect(rename).not.toHaveBeenCalled();
    expect(findRenameInput()?.value).toBe('huiyijilu');
  });

  it('does not open the rename on a click that follows a text selection', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    selectTitleText();
    await openRename();
    expect(findRenameInput()).toBeNull();
  });

  it('opens from the keyboard with Enter or Space on the focused title, even with a live selection', async () => {
    const rename = vi.fn(async () => {});
    mount(headerProps(rename));
    selectTitleText();
    const enter = await pressKey(findTitle(), { key: 'Enter' });
    expect(enter.defaultPrevented).toBe(true);
    expect(findRenameInput()?.value).toBe('Session title');
    await pressRenameKey('Escape');
    const space = await pressKey(findTitle(), { key: ' ' });
    expect(space.defaultPrevented).toBe(true);
    expect(findRenameInput()).not.toBeNull();
  });

  it('closes the editor after a failed save and lets the user retry', async () => {
    const rename = vi.fn(async () => {
      throw new Error('refused');
    });
    mount(headerProps(rename));
    await openRename();
    setRenameValue('New name');
    await pressRenameKey('Enter');
    expect(rename).toHaveBeenCalledTimes(1);
    expect(findRenameInput()).toBeNull();
    await openRename();
    expect(findRenameInput()).not.toBeNull();
  });

  it('ignores a second Enter while the write is in flight', async () => {
    let settle!: () => void;
    const rename = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    mount(headerProps(rename));
    await openRename();
    setRenameValue('First');
    await pressRenameKey('Enter');
    const input = findRenameInput();
    expect(input).not.toBeNull();
    expect(input?.readOnly).toBe(true);
    await pressRenameKey('Enter');
    expect(findRenameInput()).not.toBeNull();
    expect(rename).toHaveBeenCalledTimes(1);
    await act(async () => {
      settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(findRenameInput()).toBeNull();
  });

  it('keeps the title inert after a blur until the in-flight write settles', async () => {
    let settle!: () => void;
    const rename = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    mount(headerProps(rename));
    await openRename();
    setRenameValue('First');
    await pressRenameKey('Enter');
    await act(async () => {
      (findRenameInput() as HTMLInputElement).blur();
    });
    expect(findRenameInput()).toBeNull();
    await openRename();
    expect(findRenameInput()).toBeNull();
    await act(async () => {
      settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await openRename();
    expect(findRenameInput()).not.toBeNull();
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('drops the draft on a session swap and keeps a late settle out of the next editor', async () => {
    let settleA!: () => void;
    const renameA = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settleA = resolve;
        }),
    );
    const renameB = vi.fn(async () => {});
    mount(headerProps(renameA, { content: 'Title A' }, 'sess-A'));
    await openRename();
    setRenameValue('Renamed A');
    await pressRenameKey('Enter');
    expect(renameA).toHaveBeenCalledWith('Renamed A');
    rerender(headerProps(renameB, { content: 'Title B' }, 'sess-B'));
    expect(findRenameInput()).toBeNull();
    await openRename();
    expect(findRenameInput()?.value).toBe('Title B');
    setRenameValue('Draft for B');
    await act(async () => {
      settleA();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(findRenameInput()?.value).toBe('Draft for B');
    expect(renameB).not.toHaveBeenCalled();
  });

  it('does not write a stale draft to the session swapped in under the editor', async () => {
    const renameA = vi.fn(async () => {});
    const renameB = vi.fn(async () => {});
    mount(headerProps(renameA, { content: 'Title A' }, 'sess-A'));
    await openRename();
    setRenameValue('Stale draft');
    rerender(headerProps(renameB, { content: 'Title B' }, 'sess-B'));
    expect(findRenameInput()).toBeNull();
    expect(renameA).not.toHaveBeenCalled();
    expect(renameB).not.toHaveBeenCalled();
  });

  it('leaves the title inert without a titleRename target', async () => {
    mount({ content: 'Session title' });
    expect(container!.querySelector('[data-web-shell-pane-title]')).toBeNull();
    const title = Array.from(container!.querySelectorAll('*')).find(
      (element) =>
        element.textContent === 'Session title' &&
        element.children.length === 0,
    );
    expect(title).toBeDefined();
    await act(async () => {
      (title as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      );
    });
    expect(findRenameInput()).toBeNull();
  });

  it('leaves non-string content inert even with a titleRename target', async () => {
    const rename = vi.fn(async () => {});
    const view = mount(
      headerProps(rename, {
        content: <span data-testid="custom-title">Custom header</span>,
      }),
    );
    expect(view.querySelector('[data-web-shell-pane-title]')).toBeNull();
    await act(async () => {
      view
        .querySelector<HTMLElement>('[data-testid="custom-title"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(findRenameInput()).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });
});
