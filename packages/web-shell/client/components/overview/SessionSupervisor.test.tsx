// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionSupervisor } from './SessionSupervisor';
import type { SessionCard } from './overview-model';

const client = vi.hoisted(() => ({
  workspaceById: vi.fn(),
  triageSessions: vi.fn(),
  followUpSession: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
}));

it('quick-selects loaded cards, serializes frozen rounds and retries only failures', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  const container = document.createElement('div');
  const root = createRoot(container);
  const ws = { id: 'w', cwd: '/w', trusted: true, primary: false };
  const other = { ...ws, id: 'other', cwd: '/other' };
  const cards: SessionCard[] = Array.from({ length: 104 }, (_, i) => ({
    workspaceCwd: i === 103 ? other.cwd : ws.cwd,
    sessionId: `s${i}`,
    label: `Label ${i}`,
    status: 'idle',
    updatedAt: new Date(Date.now() - (i < 49 ? 10000 : 90000000)).toISOString(),
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: i === 0,
    pendingPromptCount: i === 1 ? 1 : 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    prs:
      i === 2
        ? [
            { number: 1, url: 'x', state: 'closed' },
            { number: 2, url: 'y', state: 'open' },
          ]
        : [],
  }));
  client.workspaceById.mockImplementation((id: string) => ({
    workspaceProviders: async () => ({
      workspaceCwd: id === 'w' ? ws.cwd : other.cwd,
      providers: [
        {
          authType: 'openai',
          models: [
            {
              modelId: 'model',
              name: 'model',
              isRuntime: false,
              registryRouteKey: 'route',
              preferenceKey: 'route',
              envKey: 'KEY',
              endpointHost: 'test.invalid',
            },
          ],
        },
      ],
    }),
  }));
  const render = () =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSupervisor
            workspaces={[ws, other]}
            cards={cards}
            onOpen={vi.fn()}
            unavailable={false}
          />
        </I18nProvider>,
      );
    });
  const select = (i: number, value: string) =>
    act(async () => {
      const el = container.querySelectorAll('select')[i]!;
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const button = (name: string) =>
    Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith(name),
    )!;
  const click = (name: string) =>
    act(async () => {
      button(name).click();
    });
  const checked = () =>
    Array.from(container.querySelectorAll<HTMLInputElement>('input:checked'));
  const calls = () =>
    client.triageSessions.mock.calls.map(([, body]) => body.sessionIds);
  const response = (ids: string[]) => ({
    roundId: 'round',
    items: ids.map((sessionId) => ({
      workspaceId: 'w',
      sessionId,
      version: 'v',
      category: 'waiting',
      reason: `result-${sessionId}!`,
    })),
  });
  let finish!: () => void;
  const hold = (_: string, { sessionIds }: { sessionIds: string[] }) =>
    new Promise((resolve) => {
      finish = () => resolve(response(sessionIds));
    });
  const success = async (_: string, { sessionIds }: { sessionIds: string[] }) =>
    response(sessionIds);
  try {
    await render();
    await select(0, 'w');
    await select(1, 'route');
    expect(
      Array.from(container.querySelectorAll('select')).map(
        (el) => el.style.contain,
      ),
    ).toEqual(['paint', 'paint']);
    expect(container.textContent).toContain('other pages excluded): 103');
    await click('Open PR');
    expect(checked().map((el) => el.parentElement?.textContent)).toEqual([
      'Label 2',
    ]);
    await click('Idle');
    expect(checked()).toHaveLength(100);
    expect(checked()[0]?.parentElement?.textContent).toContain('Label 2');
    await click('Last 24');
    expect(checked()).toHaveLength(49);
    expect(calls()).toEqual([]);
    client.triageSessions
      .mockImplementation(success)
      .mockImplementationOnce(hold)
      .mockRejectedValueOnce(new Error('failure'));
    await click('Run triage');
    expect(calls()).toHaveLength(1);
    expect(button('Idle').disabled).toBe(true);
    expect(checked().every((el) => el.disabled)).toBe(true);
    const frozen = cards.slice(0, 49).map((c) => c.sessionId);
    cards.reverse();
    await render();
    await act(async () => finish());
    expect(calls()).toEqual([
      frozen.slice(0, 24),
      frozen.slice(24, 48),
      frozen.slice(48),
    ]);
    expect(container.textContent).toContain('25/49');
    expect(container.textContent).toContain('result-s48!');
    await click('Retry failed');
    expect(calls()[3]).toEqual(frozen.slice(24, 48));
    expect(
      client.triageSessions.mock.calls.map(([, body]) => body.roundId),
    ).toEqual(['new', 'round', 'round', 'round']);
    expect(container.textContent).toContain('49/49');
    expect(container.textContent).toContain('result-s0!');
    expect(container.textContent).toContain('result-s24!');
    client.triageSessions.mockClear().mockResolvedValueOnce({
      roundId: 'round',
      items: frozen.slice(0, 24).map((sessionId, i) => ({
        ...response([sessionId]).items[0],
        category: 'unknown',
        diagnostic:
          i === 0
            ? 'insufficient'
            : i === 1
              ? 'uncertain'
              : i < 10
                ? 'rateLimited'
                : undefined,
      })),
    });
    await click('Run triage');
    expect(calls()).toHaveLength(1);
    expect(container.textContent).toContain('16/49');
    expect(container.textContent).toContain('Insufficient evidence');
    expect(container.textContent).toContain('Model uncertain');
    expect(button('Retry failed').textContent).toContain('(33)');
    for (const id of ['s2', 's13'])
      cards.find((card) => card.sessionId === id)!.updatedAt = 'changed';
    await render();
    expect(container.textContent).toContain('Stale evidence (2)');
    await click('Retry failed');
    expect(container.textContent).toContain('Stale evidence (1)');
    expect(container.textContent).toContain('result-s2!');
    expect(container.textContent).not.toContain('result-s13!');
    expect(calls().slice(1).flat()).toEqual([
      ...frozen.slice(2, 10),
      ...frozen.slice(24),
    ]);
    expect(container.textContent).toContain('49/49');
    expect(container.textContent).not.toContain('Rate limited');
    expect(container.textContent).toContain('result-s12!');
    client.triageSessions.mockClear().mockRejectedValueOnce({
      status: 409,
      body: { diagnostic: 'rateLimited' },
    });
    await click('Run triage');
    expect(calls()).toHaveLength(1);
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'Rate limited',
    );
    client.triageSessions.mockClear().mockRejectedValueOnce({ status: 429 });
    await click('Run triage');
    expect(calls()).toHaveLength(1);
    expect(button('Retry failed').textContent).toContain('(49)');
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'Rate limited',
    );
    client.triageSessions.mockRejectedValueOnce(
      new DOMException('private', 'TimeoutError'),
    );
    await click('Retry failed');
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'Request timed out',
    );
    expect(container.textContent).not.toContain('private');
    client.triageSessions
      .mockClear()
      .mockImplementationOnce(success)
      .mockImplementationOnce(hold);
    await click('Run triage');
    await click('Cancel triage');
    expect(client.triageSessions.mock.calls[1]![2].aborted).toBe(true);
    await act(async () => finish());
    expect(calls()).toHaveLength(2);
    expect(container.textContent).toContain('Unfinished 25');
    expect(container.textContent).toContain('result-s0!');
    expect(container.textContent).not.toContain('result-s24!');
    client.triageSessions.mockClear();
    await click('Idle');
    await click('Run triage');
    expect(calls().map((ids) => ids.length)).toEqual([24, 24, 24, 24, 4]);
    expect(new Set(calls().flat()).size).toBe(100);
    client.triageSessions
      .mockClear()
      .mockResolvedValueOnce({ items: response(frozen.slice(0, 24)).items });
    await click('Run triage');
    expect(calls()).toHaveLength(1);
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'SDK',
    );
    expect(container.textContent).not.toContain('result-');
    client.triageSessions
      .mockClear()
      .mockImplementationOnce(success)
      .mockResolvedValueOnce({
        ...response(frozen.slice(24, 48)),
        roundId: 'foreign',
      });
    await click('Run triage');
    expect(calls()).toHaveLength(2);
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'SDK',
    );
    expect(container.textContent).toContain('24/100');
    client.triageSessions.mockClear().mockImplementationOnce(hold);
    await click('Run triage');
    await select(0, 'other');
    await act(async () => finish());
    expect(calls()).toHaveLength(1);
    expect(client.triageSessions.mock.calls[0]![2].aborted).toBe(true);
    expect(container.textContent).not.toContain('result-');
    expect(checked()).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    vi.resetAllMocks();
  }
});

it('limits explicit trusted scope, detects changed evidence and drops late replies', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  const ws = { id: 'w', cwd: '/w', trusted: true, primary: false };
  const cards: SessionCard[] = Array.from({ length: 25 }, (_, i) => ({
    sessionId: `s${i}`,
    label: `Label ${i}`,
    status: 'idle',
    workspaceCwd: ws.cwd,
    updatedAt: 'initial',
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
  }));
  const model = {
    modelId: 'm',
    name: 'test',
    isRuntime: false,
    registryRouteKey: 'first',
    preferenceKey: 'first',
    envKey: 'FIXTURE_KEY',
    endpointHost: 'first.invalid',
  };
  client.workspaceById.mockReturnValue({
    workspaceProviders: async () => ({
      workspaceCwd: ws.cwd,
      providers: [
        { authType: 'other', models: [model] },
        {
          authType: 'openai',
          models: [
            model,
            {
              ...model,
              registryRouteKey: 'second',
              preferenceKey: 'second',
              endpointHost: 'second.invalid',
            },
            { ...model, isRuntime: true },
            { ...model, isRuntime: undefined },
            { ...model, envKey: ' ' },
            { ...model, endpointHost: undefined },
            { ...model, preferenceKey: 'different' },
            { ...model, preferenceKey: undefined, registryRouteKey: undefined },
          ],
        },
      ],
    }),
  });
  const render = () =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSupervisor
            workspaces={[
              ws,
              { ...ws, id: 'denied', trusted: false },
              { ...ws, id: 'live', kind: 'live' },
            ]}
            cards={[
              ...cards,
              { ...cards[0]!, sessionId: 'hidden', sourceType: 'standalone' },
            ]}
            onOpen={vi.fn()}
            unavailable={false}
          />
        </I18nProvider>,
      );
    });
  const select = (index: number, value: string) =>
    act(async () => {
      const el = container.querySelectorAll('select')[index]!;
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  try {
    await render();
    expect(container.querySelectorAll('option')).toHaveLength(2);
    await select(0, 'w');
    expect(client.workspaceById).toHaveBeenCalledWith('w');
    const options = container.querySelectorAll('select')[1]!.options;
    expect(Array.from(options, (option) => option.value)).toEqual([
      '',
      'first',
      'second',
    ]);
    expect(options[2]!.textContent).toContain('second.invalid');
    await select(1, 'second');
    const boxes = container.querySelectorAll('input');
    expect(boxes).toHaveLength(25);
    for (let i = 0; i < 24; i++) await act(async () => boxes[i]!.click());
    expect(boxes[24]!.disabled).toBe(false);
    expect(client.triageSessions).not.toHaveBeenCalled();
    const reply = {
      items: [
        {
          sessionId: 's0',
          category: 'followup',
          canFollowUp: true,
          version: 'opaque',
          reason: 'Next step',
          workspaceId: 'w',
        },
        {
          sessionId: 's1',
          category: 'followup',
          canFollowUp: true,
          version: 'v1',
          reason: 'Model recommendation',
          workspaceId: 'w',
        },
      ],
    };
    client.triageSessions.mockResolvedValueOnce(reply);
    const run = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.startsWith('Run triage'),
    )!;
    await act(async () => run.click());
    expect(client.triageSessions.mock.calls[0]![1]).toEqual({
      modelServiceId: 'm',
      registryRouteKey: 'second',
      sessionIds: cards.slice(0, 24).map((card) => card.sessionId),
    });
    expect(container.textContent).toContain('Next step');
    const click = (prefix: string) =>
      act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find(
            (button) =>
              (!button.closest('[data-supervisor-group]') &&
                button.textContent?.startsWith(prefix)) ||
              button.getAttribute('aria-label') === prefix,
          )!
          .click();
      });
    await click('Label 0');
    await click('Preview');
    expect(container.querySelector('textarea')?.value).toBe('');
    cards[0] = { ...cards[0]!, updatedAt: 'changed' };
    await render();
    expect(container.textContent).toContain('Stale evidence (1)');
    expect(container.textContent).not.toContain('Next step');
    cards[0] = { ...cards[0]!, updatedAt: 'initial' };
    await render();
    expect(container.textContent).toContain('Stale evidence (1)');
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('[aria-label="Label 0"]')).toBeNull();
    await click('Label 1');
    await click('Preview');
    const editDraft = () =>
      act(() => {
        const input = container.querySelector('textarea')!;
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, 'Human text');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await editDraft();
    expect(container.querySelector('textarea')?.value).toBe('Human text');
    expect(client.followUpSession).not.toHaveBeenCalled();
    await select(1, 'first');
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).not.toContain('Model recommendation');
    await select(1, 'second');
    expect(container.querySelector('fieldset')).toBeNull();
    client.triageSessions.mockResolvedValueOnce(reply);
    await act(async () => run.click());
    await click('Label 1');
    await click('Preview');
    expect(container.querySelector('textarea')?.value).toBe('');
    await editDraft();
    client.followUpSession.mockResolvedValueOnce('stale');
    await click('Confirm');
    expect(client.followUpSession.mock.calls).toEqual([
      [
        'w',
        {
          sessionId: 's1',
          version: 'v1',
          prompt: 'Human text',
          confirmed: true,
        },
      ],
    ]);
    const feedback = container.querySelector('fieldset [role=status]')!;
    expect(feedback.textContent).toContain('Label 1: Out of date');
    expect(feedback.querySelector('details')?.textContent).toContain('s1 (v1)');
    const removed = cards.splice(0);
    await render();
    expect(container.textContent).toContain('Stale evidence (24)');
    expect(run.disabled).toBe(true);
    cards.push(...removed);
    await render();
    let finish!: () => void;
    client.triageSessions.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(reply);
      }),
    );
    await act(async () => run.click());
    await select(1, '');
    expect(client.triageSessions.mock.calls.at(-1)![2].aborted).toBe(true);
    await act(async () => finish());
    expect(container.querySelector('section')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('renders excerpted completed results collapsed by default with no follow-up controls', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  const container = document.createElement('div');
  const root = createRoot(container);
  const onOpen = vi.fn();
  const ws = { id: 'w', cwd: '/w', trusted: true, primary: false };
  const cards: SessionCard[] = ['s0', 's1'].map((sessionId, i) => ({
    sessionId,
    label: `Task ${i}`,
    status: 'idle',
    workspaceCwd: ws.cwd,
    updatedAt: 'initial',
    isCurrent: false,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
  }));
  client.workspaceById.mockReturnValue({
    workspaceProviders: async () => ({
      workspaceCwd: ws.cwd,
      providers: [
        {
          authType: 'anthropic',
          models: [
            {
              modelId: 'claude(anthropic)',
              name: 'Claude',
              isRuntime: false,
              registryRouteKey: 'anthropic/claude#host',
              preferenceKey: 'anthropic/claude#host',
              envKey: 'ANTHROPIC_KEY',
              endpointHost: 'anthropic.invalid',
            },
          ],
        },
      ],
    }),
  });
  client.triageSessions.mockResolvedValueOnce({
    items: [
      {
        workspaceId: 'w',
        sessionId: 's0',
        version: 'v0',
        category: 'decision',
        reason: 'Choose deployment window',
      },
      {
        workspaceId: 'w',
        sessionId: 's1',
        version: 'v1',
        category: 'completed',
        excerpted: true,
        reason: 'Delivered release notes',
      },
    ],
  });
  try {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionSupervisor
            workspaces={[ws]}
            cards={cards}
            onOpen={onOpen}
            unavailable={false}
          />
        </I18nProvider>,
      );
    });
    const select = (index: number, value: string) =>
      act(async () => {
        const el = container.querySelectorAll('select')[index]!;
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    await select(0, 'w');
    await select(1, 'anthropic/claude#host');
    for (const box of container.querySelectorAll('input'))
      await act(async () => box.click());
    const run = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('Run triage'),
    )!;
    await act(async () => run.click());
    const decisionGroup = container.querySelector<HTMLElement>(
      'section[data-supervisor-group="decision"]',
    );
    expect(decisionGroup?.textContent).toContain('Choose deployment window');
    const completedGroup = container.querySelector<HTMLDetailsElement>(
      'details[data-supervisor-group="completed"]',
    );
    expect(completedGroup).not.toBeNull();
    expect(completedGroup!.open).toBe(false);
    expect(completedGroup!.querySelector(':scope > summary')?.textContent).toBe(
      'Completed (1)',
    );
    expect(completedGroup!.textContent).toContain(
      'Based on excerpts · View original session',
    );
    expect(completedGroup!.textContent).toContain('Delivered release notes');
    completedGroup!.querySelector('button')!.click();
    expect(onOpen).toHaveBeenCalledWith(cards[1]);
    expect(container.querySelector('fieldset [role="checkbox"]')).toBeNull();
    expect(client.followUpSession).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.resetAllMocks();
  }
});
