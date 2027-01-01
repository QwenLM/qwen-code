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
});

describe('SessionRowMeta compact cue priority', () => {
  const crowded = {
    stackMarker,
    scheduledTaskMarker: <span>Scheduled</span>,
    gitIcon: <span>Git</span>,
    worktreeLabel: 'feat/topic',
    attention: { short: 'Input', full: 'Waiting for input' },
    needsUserInput: true,
    secondaryStatusBadge: {
      kind: 'error' as const,
      short: 'Error',
      full: 'Error',
    },
    retryingBadge: { short: '2/5', full: 'Retrying' },
  };

  it('keeps the scheduled origin on the line it opens while waiting for input', () => {
    render({
      useActionSheet: true,
      scheduledTaskMarker: crowded.scheduledTaskMarker,
      attention: crowded.attention,
      needsUserInput: true,
    });
    expect(secondary()?.textContent).toBe('InputScheduled');
  });

  it.each([false, true])(
    'keeps controls, structural markers and input status (touch: %s)',
    (useActionSheet) => {
      render({
        ...crowded,
        useActionSheet,
        hasPrBadge: true,
        prBadge: <button>PR</button>,
        goalMarker: <button>Goal</button>,
        actionsContent: <button>More</button>,
      });
      expect(container.querySelectorAll('button')).toHaveLength(3);
      expect(pill()).not.toBeNull();
      expect(container.textContent?.replace(/PR|Goal|More/g, '')).toBe(
        useActionSheet ? 'Input2/3Scheduled' : '2/3ScheduledInput2/5Error',
      );
      expect(
        container.querySelector('[aria-label="Waiting for input"]'),
      ).not.toBeNull();
    },
  );

  it('keeps the structural stack pill beside failure and retry cues on touch', () => {
    const failed = { ...crowded, attention: null, needsUserInput: false };
    render({ ...failed, useActionSheet: true });
    expect(container.textContent).toBe('Error2/3feat/topicScheduled');
    expect(pill()).not.toBeNull();
    const retry = { ...failed, secondaryStatusBadge: null };
    render({ ...retry, useActionSheet: true });
    expect(container.textContent).toBe('2/52/3feat/topicScheduled');
    expect(pill()).not.toBeNull();
  });

  it('keeps schedule and branch metadata beside the stack pill on an idle touch row', () => {
    render({
      useActionSheet: true,
      stackMarker,
      scheduledTaskMarker: <span>Scheduled</span>,
      gitIcon: <span>Git</span>,
      worktreeLabel: 'feat/topic',
    });
    expect(container.textContent).toBe('2/3feat/topicScheduled');
    expect(pill()).not.toBeNull();
  });

  it('keeps desktop scheduled, branch, stack and PR cues all visible', () => {
    render({
      useActionSheet: false,
      stackMarker,
      scheduledTaskMarker: <span>Scheduled</span>,
      gitIcon: <span>Git</span>,
      hasPrBadge: true,
      prBadge: <button>PR</button>,
    });
    expect(pill()).not.toBeNull();
    expect(container.textContent).toContain('Scheduled');
    expect(container.textContent).toContain('Git');
    expect(container.querySelector('button')?.textContent).toBe('PR');
  });

  it('keeps the structural stack pill beside failure, retry, schedule and branch cues on desktop', () => {
    const failed = { ...crowded, attention: null, needsUserInput: false };
    render(failed);
    expect(container.textContent).toBe('2/3Scheduled2/5Error');
    expect(pill()).not.toBeNull();
    const retry = { ...failed, secondaryStatusBadge: null };
    render(retry);
    expect(container.textContent).toBe('2/3Scheduled2/5');
    expect(pill()).not.toBeNull();
    const idle = { ...retry, retryingBadge: null };
    render(idle);
    expect(container.textContent).toBe('2/3ScheduledGit');
    render({ ...idle, stackMarker: null });
    expect(container.textContent).toBe('ScheduledGit');
    render({ ...idle, stackMarker: null, scheduledTaskMarker: null });
    expect(container.textContent).toBe('Git');
  });

  it('keeps execution visible when unread occupies the leading slot', () => {
    render({
      useActionSheet: true,
      running: true,
      leftShowsRunningStatus: false,
      stackMarker,
      worktreeLabel: 'feat/topic',
    });
    expect(container.querySelector('[aria-label="Running"]')).not.toBeNull();
    expect(pill()).not.toBeNull();
    expect(container.textContent).toBe('2/3feat/topic');
  });

  it('keeps a status-only touch row single-line even when it is stacked', () => {
    render({
      useActionSheet: true,
      stackMarker,
      attention: { short: 'Approval', full: 'Waiting for approval' },
    });
    expect(secondary()).toBeNull();
    expect(pill()).toBeNull();
    expect(container.textContent).toBe('Approval');
  });

  it('keeps all metadata and full time in detailed mode', () => {
    render({
      ...crowded,
      details: { activity: { full: '3 min ago', short: '3m' } },
    });
    expect(secondary()?.textContent).toBe(
      '2/3feat/topicScheduledInput2/5Error3m',
    );
    expect(secondary()?.querySelector('time')?.title).toBe('3 min ago');
  });
});

describe('SessionRowMeta mobile single-line status badges', () => {
  it.each([
    [
      'approval',
      { attention: { short: 'Approval', full: 'Waiting for approval' } },
      '[class*="sessionAttention"]',
      'Approval',
    ],
    [
      'retrying',
      { retryingBadge: { short: '2/5', full: 'Retrying (2/5 · 429)' } },
      '[data-web-shell-session-retrying-badge]',
      '2/5',
    ],
    [
      'error',
      {
        secondaryStatusBadge: {
          kind: 'error' as const,
          short: 'Error',
          full: 'Error',
        },
      },
      '[data-web-shell-session-secondary-status="error"]',
      'Error',
    ],
    [
      'continuation',
      { needsContinuation: true },
      '[data-web-shell-session-continuation]',
      'Cont.',
    ],
  ])(
    'keeps status-only touch rows single-line with inline %s micro-badge in meta slot',
    (_label, patch, selector, expectedText) => {
      render({ useActionSheet: true, ...patch });

      expect(secondary()).toBeNull();
      const metaSlot = container.querySelector<HTMLElement>(
        '[class*="sessionMetaSlot"]',
      );
      const badge = metaSlot?.querySelector<HTMLElement>(selector);
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe(expectedText);
    },
  );

  it('keeps background-only touch rows single-line without duplicating an inline text pill', () => {
    render({
      useActionSheet: true,
      secondaryStatusBadge: {
        kind: 'background',
        short: 'Bg',
        full: 'Running in background',
      },
    });

    expect(secondary()).toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-secondary-status]'),
    ).toBeNull();
  });

  it('moves status micro-badges to the secondary line when structural metadata opens it and abbreviates detailed time', () => {
    render({
      useActionSheet: true,
      worktreeLabel: 'feat/polish',
      attention: { short: 'Approval', full: 'Waiting for approval' },
    });

    expect(secondary()).not.toBeNull();
    const metaSlot = container.querySelector<HTMLElement>(
      '[class*="sessionMetaSlot"]',
    );
    expect(metaSlot?.querySelector('[class*="sessionAttention"]')).toBeNull();
    expect(
      secondary()?.querySelector('[class*="sessionAttention"]')?.textContent,
    ).toBe('Approval');

    render({
      details: { activity: { full: '50 min ago', short: '50m' } },
      needsContinuation: true,
    });
    expect(secondary()?.querySelector('time')?.textContent).toBe('50m');
    expect(
      secondary()?.querySelector('[data-web-shell-session-continuation]'),
    ).not.toBeNull();
  });
});
