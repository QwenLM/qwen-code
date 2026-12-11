// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { formatClockTime } from '../utils/formatDateTime';
import { ChatContextHeader } from './ChatContextHeader';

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
  // Unmount the previous root: a header with an active countdown stays
  // subscribed to the module-level shared-now ticker, and an orphaned
  // subscription pins a stale `interval` that never fires again.
  act(() => root?.unmount());
  container?.remove();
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

  it("shows the open session's pending loop wakeup chip", () => {
    const fireAt = Date.now() + 60_000;
    const view = mount({ loopNextTickAt: fireAt });
    const chip = view.querySelector<HTMLElement>(
      '[data-testid="chat-header-loop-wakeup"]',
    );
    const label = `Loop · next tick ${formatClockTime(fireAt)}`;
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe(label);
    expect(chip?.getAttribute('title')).toBe(label);
  });

  it('hides the loop-wakeup chip for a past tick or an unknown one', () => {
    const past = mount({ loopNextTickAt: Date.now() - 1_000 });
    expect(
      past.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).toBeNull();

    const unknown = mount();
    expect(
      unknown.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).toBeNull();
  });

  it('retires the loop-wakeup chip within one second of the tick firing (R1-7)', () => {
    vi.useFakeTimers();
    const fireAt = Date.now() + 1_500;
    const view = mount({ loopNextTickAt: fireAt });
    expect(
      view.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      view.querySelector('[data-testid="chat-header-loop-wakeup"]'),
    ).toBeNull();
  });

  it('retires the chip after a between-ticks re-render following the fire (R4-1)', () => {
    vi.useFakeTimers();
    const fireAt = Date.now() + 1_500;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderHeader = () => {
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
              loopNextTickAt={fireAt}
            />
          </I18nProvider>,
        );
      });
    };
    renderHeader();
    const chip = () =>
      container!.querySelector('[data-testid="chat-header-loop-wakeup"]');
    expect(chip()).not.toBeNull();

    // First 1 Hz tick: the shared `now` (t0+1000) is still before the fire.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(chip()).not.toBeNull();

    // A turn starts at the fire: an unrelated re-render lands between ticks,
    // with `now` frozen below the fire while `Date.now()` is past it. The
    // ticker gate must not unsubscribe the only clock that retires the chip.
    act(() => {
      vi.advanceTimersByTime(550);
    });
    act(() => {
      renderHeader();
    });
    expect(chip()).not.toBeNull();

    // The next tick retires the chip, and it stays gone.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(chip()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(chip()).toBeNull();
  });
});
