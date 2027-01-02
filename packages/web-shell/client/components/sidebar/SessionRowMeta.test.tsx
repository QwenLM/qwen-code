// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function makeProps(
  props: Partial<SessionRowMetaProps> = {},
): SessionRowMetaProps {
  return {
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
}

function render(props: Partial<SessionRowMetaProps> = {}): void {
  act(() => {
    root.render(<SessionRowMeta {...makeProps(props)} />);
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SessionRowMeta stack marker placement', () => {
  it('keeps the desktop pill outside the meta slot the row actions overlay', () => {
    render({ stackMarker });

    expect(pill()).not.toBeNull();
    expect(
      container.querySelector('[class*="sessionMetaSlot"]')?.contains(pill()!),
    ).toBe(false);
  });

  it('keeps the desktop stack pill in the compact PR wrap cluster', () => {
    const bgTag = (
      <span data-web-shell-session-background-tag="background-only">BG</span>
    );
    const prBadge = <span data-web-shell-pr-badge="">PR</span>;
    const goalMarker = <button data-testid="session-goal-marker">Goal</button>;
    render({
      hasPrBadge: true,
      backgroundTag: bgTag,
      prBadge,
      stackMarker,
      goalMarker,
    });

    const cluster = container.querySelector<HTMLElement>(
      '[class*="compactPrMarkers"]',
    );
    expect(
      cluster?.querySelector('[data-web-shell-session-background-tag]'),
    ).not.toBeNull();
    expect(cluster?.querySelector('[data-web-shell-pr-badge]')).not.toBeNull();
    expect(cluster?.contains(pill()!)).toBe(true);
    expect(
      cluster?.querySelector('[data-testid="session-goal-marker"]'),
    ).not.toBeNull();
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

function installFakeResizeObserver() {
  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    readonly targets = new Set<Element>();
    constructor(private readonly callback: ResizeObserverCallback) {
      FakeResizeObserver.instances.push(this);
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
    emit() {
      this.callback(
        Array.from(this.targets, (target) => ({
          target,
        })) as ResizeObserverEntry[],
        this as unknown as ResizeObserver,
      );
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  return FakeResizeObserver;
}

function mockCompactRowRects(readRowWidth: () => number) {
  return vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement): DOMRect {
      const classes = this.getAttribute('class') ?? '';
      let width = 0;
      if (this === container || this.style.flexBasis === '100%') {
        width = readRowWidth();
      } else if (this.hasAttribute('data-web-shell-session-title')) width = 180;
      else if (classes.includes('sessionMetaSlot')) width = 26;
      else if (this.hasAttribute('data-web-shell-session-tree-count')) {
        width = 24;
      } else if (this.hasAttribute('data-web-shell-session-background-tag')) {
        width = 46;
      } else if (this.hasAttribute('data-web-shell-pr-badge')) width = 100;
      return {
        width,
        height: 20,
        top: 0,
        left: 0,
        right: width,
        bottom: 20,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });
}

function prMeasureProps(): SessionRowMetaProps {
  return makeProps({
    hasPrBadge: true,
    reserveActionsWidth: true,
    actionsWidthPx: 26,
    backgroundTag: (
      <span data-web-shell-session-background-tag="background-only">BG</span>
    ),
    prBadge: <span data-web-shell-pr-badge="">PR</span>,
    actionsContent: <button type="button">More</button>,
  });
}

describe('SessionRowMeta compact PR row measurement', () => {
  it('uses the CSS title floor, marker gap, and batches unchanged writes', async () => {
    const FakeResizeObserver = installFakeResizeObserver();
    let rowWidth = 271;
    mockCompactRowRects(() => rowWidth);
    container.style.display = 'flex';
    container.style.columnGap = '2px';
    container.style.paddingLeft = '30px';
    container.style.paddingRight = '0px';
    container.style.setProperty('--compact-pr-title-min', '64px');

    act(() => {
      root.render(
        <>
          <span
            data-web-shell-session-title
            style={{ marginLeft: '0px', marginRight: '4px' }}
          >
            Long session title
          </span>
          <SessionRowMeta {...prMeasureProps()} />
        </>,
      );
    });
    const wrapper = container.querySelector<HTMLElement>(
      '[class*="compactPrMarkers"]',
    )!;
    wrapper.style.columnGap = '2px';
    await Promise.resolve();

    expect(wrapper.dataset.compactPrMode).toBe('wrapped');
    expect(wrapper.style.getPropertyValue('--compact-pr-marker-limit')).toBe(
      '147px',
    );
    expect(wrapper.style.getPropertyValue('--compact-pr-inline-margin')).toBe(
      '-4px',
    );
    const setProperty = vi.spyOn(wrapper.style, 'setProperty');
    const observer = FakeResizeObserver.instances.at(-1)!;

    observer.emit();
    await Promise.resolve();
    expect(setProperty).not.toHaveBeenCalled();

    rowWidth = 311;
    observer.emit();
    await Promise.resolve();
    expect(wrapper.dataset.compactPrMode).toBe('inline');
    expect(wrapper.style.getPropertyValue('--compact-pr-marker-limit')).toBe(
      '187px',
    );
    expect(setProperty).toHaveBeenCalledWith(
      '--compact-pr-marker-limit',
      '187px',
    );
  });

  it('keeps the first line available when worktree status follows the actions', async () => {
    const FakeResizeObserver = installFakeResizeObserver();
    mockCompactRowRects(() => 298);
    container.style.columnGap = '2px';
    act(() => {
      root.render(
        <>
          <span data-web-shell-session-title style={{ marginRight: '4px' }}>
            Sleeping session
          </span>
          <SessionRowMeta {...prMeasureProps()} backgroundTag={null} />
          <div style={{ flexBasis: '100%' }}>Worktree asleep</div>
        </>,
      );
    });
    await Promise.resolve();

    const wrapper = container.querySelector<HTMLElement>(
      '[class*="compactPrMarkers"]',
    )!;
    expect(wrapper.style.getPropertyValue('--compact-pr-marker-limit')).toBe(
      '220px',
    );
    expect(wrapper.dataset.compactPrMode).toBe('inline');
    const targets = FakeResizeObserver.instances.at(-1)!.targets;
    expect(targets.has(wrapper.nextElementSibling!)).toBe(true);
    expect(targets.has(container.lastElementChild!)).toBe(false);
  });

  it('reserves a tree toggle sibling and drops the inline gutter borrow', async () => {
    const FakeResizeObserver = installFakeResizeObserver();
    let rowWidth = 285;
    mockCompactRowRects(() => rowWidth);
    container.style.display = 'flex';
    container.style.columnGap = '2px';
    container.style.paddingLeft = '30px';
    container.style.paddingRight = '0px';

    act(() => {
      root.render(
        <>
          <span
            data-web-shell-session-title
            style={{ marginLeft: '0px', marginRight: '4px' }}
          >
            Long session title
          </span>
          <button type="button" data-web-shell-session-tree-count />
          <SessionRowMeta {...prMeasureProps()} />
        </>,
      );
    });
    const wrapper = container.querySelector<HTMLElement>(
      '[class*="compactPrMarkers"]',
    )!;
    wrapper.style.columnGap = '2px';
    await Promise.resolve();

    expect(wrapper.dataset.compactPrMode).toBe('wrapped');
    expect(wrapper.style.getPropertyValue('--compact-pr-marker-limit')).toBe(
      '147px',
    );
    expect(wrapper.style.getPropertyValue('--compact-pr-inline-margin')).toBe(
      '0px',
    );

    rowWidth = 290;
    FakeResizeObserver.instances.at(-1)!.emit();
    await Promise.resolve();
    expect(wrapper.dataset.compactPrMode).toBe('inline');
    expect(wrapper.style.getPropertyValue('--compact-pr-marker-limit')).toBe(
      '152px',
    );
  });

  it('keeps measuring the surviving row and releases shared observers on last unmount', async () => {
    const FakeResizeObserver = installFakeResizeObserver();
    const rects = mockCompactRowRects(() => 300);
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const rows = ['first', 'second'].map((title) => (
      <div key={title} style={{ flexBasis: '100%' }}>
        <span data-web-shell-session-title>{title}</span>
        <SessionRowMeta {...prMeasureProps()} />
      </div>
    ));
    act(() => root.render(rows));
    await Promise.resolve();

    const [removed, survivor] = Array.from(container.children);
    expect(rects.mock.contexts).toContain(removed);
    expect(rects.mock.contexts).toContain(survivor);
    expect(FakeResizeObserver.instances).toHaveLength(1);
    const [resize] = FakeResizeObserver.instances;
    const disconnectResize = vi.spyOn(resize, 'disconnect');
    expect(resize.targets.has(removed)).toBe(true);
    expect(resize.targets.has(survivor)).toBe(true);
    const directions = observe.mock.contexts.filter((_, i) => {
      const [target, options] = observe.mock.calls[i];
      return (
        target === document.documentElement &&
        options?.attributeFilter?.includes('dir')
      );
    });
    expect(directions).toHaveLength(1);
    const disconnectDirection = vi.spyOn(
      directions[0] as MutationObserver,
      'disconnect',
    );

    act(() => root.render(rows.slice(1)));
    expect(disconnectResize).not.toHaveBeenCalled();
    expect(disconnectDirection).not.toHaveBeenCalled();
    expect(resize.targets.has(survivor)).toBe(true);
    expect([...resize.targets].every((el) => survivor.contains(el))).toBe(true);
    rects.mockClear();
    resize.emit();
    await Promise.resolve();
    expect(rects.mock.contexts).toContain(survivor);
    expect(rects.mock.contexts).not.toContain(removed);

    rects.mockClear();
    container.dir = 'rtl';
    await Promise.resolve();
    await Promise.resolve();
    expect(rects.mock.contexts).toContain(survivor);

    rects.mockClear();
    const queue = vi.spyOn(globalThis, 'queueMicrotask');
    resize.emit();
    expect(queue).toHaveBeenCalledOnce();
    act(() => root.render(null));
    expect(resize.targets.size).toBe(0);
    expect(disconnectResize).toHaveBeenCalledOnce();
    expect(disconnectDirection).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(rects).not.toHaveBeenCalled();

    container.dir = 'ltr';
    await Promise.resolve();
    await Promise.resolve();
    expect(rects).not.toHaveBeenCalled();
  });

  it('re-measures only for dir writes on its ancestors', async () => {
    installFakeResizeObserver();
    const rectSpy = mockCompactRowRects(() => 300);
    container.style.display = 'flex';
    container.style.columnGap = '2px';
    container.style.paddingLeft = '30px';
    container.style.paddingRight = '0px';
    act(() => {
      root.render(
        <>
          <span
            data-web-shell-session-title
            style={{ marginLeft: '0px', marginRight: '4px' }}
          >
            Long session title
          </span>
          <SessionRowMeta {...prMeasureProps()} />
        </>,
      );
    });
    const wrapper = container.querySelector<HTMLElement>(
      '[class*="compactPrMarkers"]',
    )!;
    wrapper.style.columnGap = '2px';
    const flushMicrotasks = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    await flushMicrotasks();
    const setProperty = vi.spyOn(wrapper.style, 'setProperty');
    rectSpy.mockClear();

    const unrelated = document.createElement('div');
    document.body.appendChild(unrelated);
    try {
      unrelated.setAttribute('dir', 'rtl');
      await flushMicrotasks();
      expect(rectSpy).not.toHaveBeenCalled();
      expect(setProperty).not.toHaveBeenCalled();
    } finally {
      unrelated.remove();
    }

    container.setAttribute('dir', 'rtl');
    await flushMicrotasks();
    expect(rectSpy).toHaveBeenCalled();
  });
});
