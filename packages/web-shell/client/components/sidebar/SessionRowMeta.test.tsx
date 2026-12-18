// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SessionRowMeta, type SessionRowMetaProps } from './SessionRowMeta';

let root: Root;
let container: HTMLDivElement;

const stackMarker = (
  <span data-web-shell-session-stack="2/3" className="stack-pill">
    2/3
  </span>
);

function render(props: Partial<SessionRowMetaProps> = {}): void {
  const base: SessionRowMetaProps = {
    useActionSheet: false,
    reserveActionsWidth: false,
    actionsWidthPx: 0,
    hasPrBadge: false,
    prBadge: null,
    goalMarker: null,
    scheduledTaskMarker: null,
    needsUserInput: false,
    needsContinuation: false,
    continuationLabel: 'Continuation needed',
    continuationShortLabel: 'Cont.',
    running: false,
    leftShowsRunningStatus: false,
    busyLabel: 'Running',
    gitIcon: null,
    actionsContent: null,
    ...props,
  };
  act(() => {
    root.render(<SessionRowMeta {...base} />);
  });
}

const pill = () =>
  container.querySelector<HTMLElement>('[data-web-shell-session-stack]');
const secondary = () =>
  container.querySelector<HTMLElement>(
    '[data-web-shell-session-secondary-meta]',
  );

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SessionRowMeta stack marker placement', () => {
  it('keeps the desktop pill outside the meta slot the row actions overlay', () => {
    render({ stackMarker });

    expect(pill()).not.toBeNull();
    expect(
      container.querySelector('[class*="sessionMetaSlot"]')?.contains(pill()!),
    ).toBe(false);
  });

  it('puts the touch pill on the secondary line that already exists', () => {
    render({
      useActionSheet: true,
      worktreeLabel: 'feat/b',
      stackMarker,
    });

    expect(secondary()).not.toBeNull();
    expect(secondary()?.contains(pill()!)).toBe(true);
  });

  it('does not create a second phone line for a stack marker alone', () => {
    render({ useActionSheet: true, stackMarker });

    expect(secondary()).toBeNull();
    expect(pill()).toBeNull();
  });

  it('renders no pill when the row is not stacked', () => {
    render({ useActionSheet: true, worktreeLabel: 'feat/b' });

    expect(secondary()).not.toBeNull();
    expect(pill()).toBeNull();
  });

  it('abbreviates time beside a stack-only marker in detailed mode', () => {
    render({
      details: { activity: { full: '3 min ago', short: '3m' } },
      stackMarker,
    });

    const time = secondary()?.querySelector('time');
    expect(secondary()?.contains(pill()!)).toBe(true);
    expect(time?.textContent).toBe('3m');
    expect(time?.title).toBe('3 min ago');
    expect(time?.getAttribute('aria-label')).toBe('3 min ago');
  });

  it('wraps the split indicator as its own detailed-grid item before the meta slot', () => {
    render({
      details: { activity: { full: 'now' } },
      splitIndicator: <button data-testid="split-indicator">1</button>,
    });

    const indicator = container.querySelector<HTMLElement>(
      '[class*="sessionSplitIndicator"]',
    );
    const slot = container.querySelector<HTMLElement>(
      '[class*="sessionMetaSlot"]',
    );
    expect(
      indicator?.querySelector('[data-testid="split-indicator"]'),
    ).not.toBeNull();
    expect(indicator?.nextElementSibling).toBe(slot);
  });
});
