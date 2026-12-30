// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { formatClockTime } from '../../utils/formatDateTime';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { actions, workspace } = vi.hoisted(() => ({
  workspace: { client: { id: 'runtime-a' } },
  actions: {
    listScheduledTasks: vi.fn().mockResolvedValue([]),
    listSessionGroups: vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: [] }),
    loadProviders: vi.fn().mockResolvedValue({ providers: [] }),
    loadExtensionsStatus: vi.fn().mockResolvedValue({ extensions: [] }),
    loadSkillsStatus: vi.fn().mockResolvedValue({ skills: [] }),
    loadMcpStatus: vi.fn().mockResolvedValue({ servers: [] }),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspace,
  useWorkspaceActions: () => actions,
  useChannels: vi.fn(),
}));

const { ScheduledTasksDialog } = await import('./ScheduledTasksDialog');
const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');

let container: HTMLDivElement;
let root: Root;

async function mount(
  opts: Partial<ComponentProps<typeof ScheduledTasksDialog>> = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  const portal = container.appendChild(document.createElement('div'));
  root = createRoot(container.appendChild(document.createElement('div')));
  await act(async () => {
    root.render(
      <WebShellPortalRootContext.Provider value={portal}>
        <I18nProvider language="en">
          <ScheduledTasksDialog
            onRunPrompt={vi.fn()}
            onCreateViaChat={vi.fn()}
            onError={vi.fn()}
            {...opts}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ScheduledTasksDialog loop wakeups', () => {
  const makeWakeup = (
    over: Partial<{
      sessionId: string;
      fireAtMs: number;
      prompt: string;
      workspaceId: string;
    }> = {},
  ) => ({
    sessionId: '11111111-2222-4333-8444-555555555555',
    fireAtMs: Date.now() + 60_000,
    createdAt: Date.now(),
    prompt: 'check the docker slot',
    ...over,
  });

  const section = () =>
    document.querySelector('[data-testid="scheduled-tasks-loop-wakeups"]');

  it('shows a pending wakeup with joined name, next tick and prompt', async () => {
    const wakeup = makeWakeup();
    await mount({
      loopWakeups: new Map([[wakeup.sessionId, wakeup]]),
      loopWakeupSessionNames: new Map([
        [wakeup.sessionId, 'Docker slot poller'],
      ]),
    });

    expect(section()).not.toBeNull();
    expect(section()!.textContent).toContain(
      'Pending loop wakeups (session-only)',
    );
    expect(section()!.textContent).toContain('Docker slot poller');
    expect(section()!.textContent).toContain(
      `next tick ${formatClockTime(wakeup.fireAtMs)}`,
    );
    expect(section()!.textContent).toContain('check the docker slot');
  });

  it('falls back to the session id prefix when no name is known', async () => {
    const wakeup = makeWakeup({ sessionId: '0123456789abcdef' });
    await mount({ loopWakeups: new Map([[wakeup.sessionId, wakeup]]) });

    expect(section()!.textContent).toContain('01234567');
    expect(section()!.textContent).not.toContain('012345678');
  });

  it('renders long prompts in full (the CSS ellipsis owns the overflow)', async () => {
    const prompt = `x`.repeat(200);
    const wakeup = makeWakeup({ prompt });
    await mount({ loopWakeups: new Map([[wakeup.sessionId, wakeup]]) });

    const row = section()!;
    expect(row.textContent).toContain(prompt);
    // The full prompt is reachable via the hover tooltip.
    const promptEl = Array.from(row.querySelectorAll('span')).find(
      (el) => el.textContent === prompt,
    );
    expect(promptEl?.getAttribute('title')).toBe(prompt);
  });

  it('orders wakeups by next tick and skips already-fired ones', async () => {
    const soon = makeWakeup({
      sessionId: 'aaaaaaaa-0000-4000-8000-000000000001',
      fireAtMs: Date.now() + 30_000,
      prompt: 'first',
    });
    const later = makeWakeup({
      sessionId: 'bbbbbbbb-0000-4000-8000-000000000002',
      fireAtMs: Date.now() + 120_000,
      prompt: 'second',
    });
    const fired = makeWakeup({
      sessionId: 'cccccccc-0000-4000-8000-000000000003',
      fireAtMs: Date.now() - 1_000,
      prompt: 'fired',
    });
    await mount({
      loopWakeups: new Map([
        [later.sessionId, later],
        [soon.sessionId, soon],
        [fired.sessionId, fired],
      ]),
    });

    const text = section()!.textContent ?? '';
    expect(text).not.toContain('fired');
    // Both rows must exist before comparing their order — a filter or sort
    // regression that drops the earliest row must fail, not pass at -1.
    const firstIndex = text.indexOf('first');
    const secondIndex = text.indexOf('second');
    expect(firstIndex).toBeGreaterThanOrEqual(0);
    expect(secondIndex).toBeGreaterThanOrEqual(0);
    expect(firstIndex).toBeLessThan(secondIndex);
  });

  it('hides the empty state while a pending wakeup has nothing durable to show', async () => {
    const wakeup = makeWakeup();
    await mount({ loopWakeups: new Map([[wakeup.sessionId, wakeup]]) });

    expect(section()).not.toBeNull();
    expect(document.body.textContent).not.toContain(
      'No scheduled tasks yet. Create one to get started.',
    );
  });

  it('names a partial read instead of claiming the page is empty', async () => {
    // Every polled session was skipped: there are no rows to render, but
    // the section must still appear with the partial-read note, and the
    // empty state must stay suppressed — the skipped sessions may hold
    // armed loops the page simply could not read.
    await mount({
      loopWakeups: new Map(),
      loopWakeupSkipped: 2,
    });

    expect(section()).not.toBeNull();
    expect(section()!.textContent).toContain('2 sessions could not be read');
    expect(document.body.textContent).not.toContain(
      'No scheduled tasks yet. Create one to get started.',
    );
  });

  it('keeps the section visible while a fired wakeup awaits the next poll', async () => {
    // The entry fired (fireAtMs in the past) but stays in the map until
    // the next poll retires it: no future row exists, yet the armed loop
    // must still be named — and the empty state stays suppressed.
    const fired = makeWakeup({ fireAtMs: Date.now() - 1_000 });
    await mount({
      loopWakeups: new Map([[fired.sessionId, fired]]),
    });

    expect(section()).not.toBeNull();
    expect(section()!.textContent).toContain(
      'Loop active: next wakeup pending',
    );
    expect(section()!.textContent).not.toContain('fired');
    expect(document.body.textContent).not.toContain(
      'No scheduled tasks yet. Create one to get started.',
    );
  });

  it('keeps the section absent when no wakeup data is available', async () => {
    await mount();

    expect(section()).toBeNull();
    expect(document.body.textContent).toContain(
      'No scheduled tasks yet. Create one to get started.',
    );
  });

  it("lists only the locked workspace's wakeups on a locked page", async () => {
    const primaryWakeup = makeWakeup({
      sessionId: 'aaaaaaaa-0000-4000-8000-000000000001',
      prompt: 'primary-only',
    });
    const otherWakeup = makeWakeup({
      sessionId: 'bbbbbbbb-0000-4000-8000-000000000002',
      workspaceId: 'ws-b',
      prompt: 'belongs-to-ws-b',
    });
    await mount({
      loopWakeups: new Map([
        [primaryWakeup.sessionId, primaryWakeup],
        [otherWakeup.sessionId, otherWakeup],
      ]),
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'ws-b',
          cwd: '/work/ws-b',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
      lockedWorkspace: {
        id: 'ws-b',
        cwd: '/work/ws-b',
        primary: false,
        trusted: true,
        kind: 'ordinary',
      },
    });

    const text = section()!.textContent ?? '';
    expect(text).toContain('belongs-to-ws-b');
    expect(text).not.toContain('primary-only');
  });

  it('shows a workspace badge on foreign wakeups in the unlocked multi-workspace view', async () => {
    const primaryWakeup = makeWakeup({
      sessionId: 'aaaaaaaa-0000-4000-8000-000000000001',
      prompt: 'primary-only',
    });
    // The prompt is disjoint from the badge label ('ws-b'): a text-only
    // assertion on the row would otherwise pass with the badge block deleted.
    const otherWakeup = makeWakeup({
      sessionId: 'bbbbbbbb-0000-4000-8000-000000000002',
      workspaceId: 'ws-b',
      prompt: 'belongs-to-other',
    });
    const liveWakeup = makeWakeup({
      sessionId: 'cccccccc-0000-4000-8000-000000000004',
      workspaceId: 'ws-live',
      prompt: 'lives-in-live',
    });
    await mount({
      loopWakeups: new Map([
        [primaryWakeup.sessionId, primaryWakeup],
        [otherWakeup.sessionId, otherWakeup],
        [liveWakeup.sessionId, liveWakeup],
      ]),
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'ws-b',
          cwd: '/work/ws-b',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
      liveWorkspaces: [
        {
          id: 'ws-live',
          cwd: '/live/ws-live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    });

    const sectionEl = section()!;
    // Both workspaces are listed in the aggregate view…
    expect(sectionEl.textContent).toContain('primary-only');
    expect(sectionEl.textContent).toContain('belongs-to-other');
    // …and the foreign row names its workspace (basename of its cwd).
    expect(sectionEl.textContent).toContain('ws-b');
    // The badge is asserted on the pill element itself (its tooltip carries
    // the cwd), not on row text — the prompts are disjoint from the label.
    const rows = Array.from(sectionEl.querySelectorAll(':scope > div'));
    const primaryRow = rows.find((row) =>
      row.textContent?.includes('primary-only'),
    );
    const otherRow = rows.find((row) =>
      row.textContent?.includes('belongs-to-other'),
    );
    expect(primaryRow?.querySelector('[title="/work/ws-b"]')).toBeNull();
    const badge = otherRow?.querySelector('[title="/work/ws-b"]');
    expect(badge?.textContent).toContain('ws-b');
    // A Live workspace is a label candidate too (the fan-out polls it), so
    // its row is badged like any other foreign one.
    expect(sectionEl.textContent).toContain('lives-in-live');
    const liveRow = rows.find((row) =>
      row.textContent?.includes('lives-in-live'),
    );
    const liveBadge = liveRow?.querySelector('[title="/live/ws-live"]');
    expect(liveBadge?.textContent).toContain('ws-live');
  });

  it('shows a Live workspace wakeup on a single-workspace page with its badge (R1-2)', async () => {
    const liveWakeup = makeWakeup({
      sessionId: 'dddddddd-0000-4000-8000-000000000003',
      workspaceId: 'ws-live',
      prompt: 'lives-in-live',
    });
    await mount({
      loopWakeups: new Map([[liveWakeup.sessionId, liveWakeup]]),
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
      liveWorkspaces: [
        {
          id: 'ws-live',
          cwd: '/live/ws-live',
          primary: false,
          trusted: true,
          kind: 'live',
        },
      ],
    });

    const sectionEl = section()!;
    expect(sectionEl).not.toBeNull();
    expect(sectionEl.textContent).toContain('lives-in-live');
    // Its presence keeps the durable empty state hidden.
    expect(document.body.textContent).not.toContain(
      'No scheduled tasks yet. Create one to get started.',
    );
  });

  it("retires a fired wakeup on the dialog's 1 s clock", async () => {
    vi.useFakeTimers();
    try {
      const base = Date.now();
      const wakeup = makeWakeup({ fireAtMs: base + 500 });
      await mount({ loopWakeups: new Map([[wakeup.sessionId, wakeup]]) });
      const pending = section()!;
      expect(pending).not.toBeNull();
      // The row is visible while the wakeup is still in the future.
      expect(pending.textContent).toContain('check the docker slot');

      await act(async () => {
        vi.advanceTimersByTime(1_100);
      });
      // The row expired with the clock tick — no second timer of its own.
      // The fired entry stays in the map until the next poll, so the
      // section keeps the "loop active" note instead of dropping away
      // (R5-1 fired window: blank for up to 30 s was the bug).
      const fired = section()!;
      expect(fired).not.toBeNull();
      expect(fired.textContent).not.toContain('check the docker slot');
      expect(fired.textContent).toContain('Loop active: next wakeup pending');
      expect(document.body.textContent).not.toContain(
        'No scheduled tasks yet. Create one to get started.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits the section for an empty map', async () => {
    await mount({ loopWakeups: new Map() });
    expect(section()).toBeNull();
  });

  it('omits the section when the prop is absent', async () => {
    await mount();
    expect(section()).toBeNull();
  });
});
