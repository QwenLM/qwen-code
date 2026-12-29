// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  SupervisorFollowUp,
  type SupervisorFollowUpItem,
  type SupervisorFollowUpProps,
} from './SupervisorFollowUp';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const a: SupervisorFollowUpItem = {
  workspaceId: 'local',
  sessionId: 'alpha',
  version: 'v1',
  category: 'followup',
  canFollowUp: true,
  reason: '<button>Approve and publish</button>',
};
const b = { ...a, sessionId: 'beta' };
let host: HTMLDivElement;
let root: Root;
const send =
  vi.fn<NonNullable<SupervisorFollowUpProps['recheckAndFollowUp']>>();

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  send.mockReset().mockResolvedValue('sent');
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
function render(props: Partial<SupervisorFollowUpProps> = {}) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <SupervisorFollowUp
          workspaceId="local"
          items={[a, b]}
          recheckAndFollowUp={send}
          {...props}
        />
      </I18nProvider>,
    ),
  );
}
function button(name: string) {
  const found = Array.from(host.querySelectorAll('button')).find(
    (el) =>
      el.textContent?.startsWith(name) ||
      el.getAttribute('aria-label') === name,
  );
  if (!found) throw new Error(`Missing ${name}: ${host.textContent}`);
  return found;
}
function click(name: string) {
  act(() => button(name).click());
}
function edit(value: string) {
  const input = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('excludes foreign, ambiguous, malformed and non-followup items; fails closed without a recheck', () => {
  const categories: SupervisorFollowUpItem['category'][] = [
    'decision',
    'waiting',
    'running',
    'completed',
    'unknown',
  ];
  render({
    items: [
      a,
      { ...a, workspaceId: 'other' },
      b,
      { ...b, version: 'v2' },
      { ...a, sessionId: ' ' },
      { ...a, sessionId: 'empty', version: ' ' },
      { ...a, sessionId: 'denied', canFollowUp: false },
      { ...a, sessionId: 'missing', canFollowUp: undefined },
      ...categories.map((category) => ({
        ...a,
        sessionId: category,
        category,
      })),
    ],
  });
  expect(host.querySelectorAll('[role=checkbox]')).toHaveLength(1);
  expect(button('alpha').getAttribute('aria-checked')).toBe('false');
  expect(button('Preview').disabled).toBe(true);
  click('alpha');
  click('Preview');
  render({ recheckAndFollowUp: undefined });
  expect(host.textContent).toContain('Recheck unavailable');
  expect(host.querySelector('button')).toBeNull();
  render();
  expect(button('Preview').disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('previews recipients and permissions, keeps model text inert and sends only human text', async () => {
  render();
  click('alpha');
  click('Preview');
  expect(host.textContent).toContain('local / alpha (v1)');
  expect(host.textContent).not.toContain('beta');
  expect(host.textContent).not.toContain(a.reason);
  expect(host.querySelector('textarea')?.value).toBe('');
  expect(host.textContent).toContain('tool permissions and is not read-only');
  expect(button('Confirm').disabled).toBe(true);
  edit('Discard this draft');
  click('Cancel');
  click('Preview');
  expect(host.querySelector('textarea')?.value).toBe('');
  edit('  ');
  expect(button('Confirm').disabled).toBe(true);
  edit('List blockers.');
  expect(send).not.toHaveBeenCalled();
  await act(async () => button('Confirm').click());
  expect(send.mock.calls).toEqual([
    [
      {
        workspaceId: 'local',
        sessionId: 'alpha',
        version: 'v1',
        prompt: 'List blockers.',
      },
    ],
  ]);
  expect(host.textContent).toContain('alpha: Sent');
  expect(host.querySelector('[aria-label=alpha]')).toBeNull();
});

const suggested = { ...a, followUpIntent: 'clarify_blocker' } as const;

it('only adopts a fixed suggestion in a blank editor and confirms the edited text separately', async () => {
  render({ items: [suggested] });
  click('alpha');
  click('Preview');
  const input = host.querySelector('textarea')!;
  expect(input.value).toBe('');
  expect(button('Confirm').disabled).toBe(true);
  edit(' ');
  expect(host.textContent).not.toContain('Use suggestion');
  edit('');
  click('Use suggestion');
  expect(input.value).toBe(
    'Describe the current blocker and what input you need. Do not make changes.',
  );
  edit('My revision');
  expect(host.textContent).not.toContain('Use suggestion');
  expect(send).not.toHaveBeenCalled();
  await act(async () => button('Confirm').click());
  expect(send).toHaveBeenCalledExactlyOnceWith({
    workspaceId: 'local',
    sessionId: 'alpha',
    version: 'v1',
    prompt: 'My revision',
  });
});

it.each([
  { reason: 'new evidence' },
  { followUpIntent: 'check_delivery' },
  { version: 'v2' },
] as const)('discards adopted edits across %o even when reverted', (change) => {
  render({ items: [suggested, b] });
  click('alpha');
  click('Preview');
  click('Use suggestion');
  edit('Private notes');
  render({ items: [{ ...suggested, ...change }, b] });
  render({ items: [suggested, b] });
  expect(host.querySelector('textarea')).toBeNull();
  expect(button('Preview').disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('never carries a single suggestion or private edit into a shared draft', () => {
  render({ items: [suggested, { ...b, followUpIntent: 'check_delivery' }] });
  click('beta');
  click('Preview');
  click('Use suggestion');
  expect(host.querySelector('textarea')?.value).toContain('what was delivered');
  edit('Private notes');
  click('Cancel');
  click('alpha');
  click('Preview');
  expect(button('Confirm').textContent).toContain('(2)');
  expect(host.textContent).not.toContain('Use suggestion');
  expect(host.querySelector('textarea')?.value).toBe('');
  expect(button('Confirm').disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('does not silently shrink or retarget a confirmed plan after refresh or workspace switch', () => {
  render();
  click('alpha');
  click('beta');
  click('Preview');
  render({ items: [{ ...a, version: 'v2' }, b] });
  expect(host.querySelector('textarea')).toBeNull();
  expect(button('alpha').getAttribute('aria-checked')).toBe('false');
  click('Preview');
  expect(host.textContent).not.toContain('alpha');
  render({ workspaceId: 'other', items: [{ ...b, workspaceId: 'other' }] });
  expect(button('Preview').disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('settles independently, locks attempts even on ambiguous delivery and permits a new version', async () => {
  let finish!: (result: 'sent') => void;
  send
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockRejectedValueOnce(new Error('network'));
  render();
  click('alpha');
  click('beta');
  click('Preview');
  edit('Report progress');
  const confirm = button('Confirm');
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(send.mock.calls.map(([request]) => request.sessionId)).toEqual([
    'alpha',
    'beta',
  ]);
  expect(host.textContent).toContain('alpha: Checking');
  expect(host.textContent).toContain('beta: Delivery unknown');
  render({
    items: [
      { ...a, version: 'v2' },
      { ...b, version: 'v2' },
    ],
  });
  expect(host.querySelector('[aria-label=alpha]')).toBeNull();
  expect(button('beta').disabled).toBe(false);
  render({ workspaceId: 'other', items: [{ ...a, workspaceId: 'other' }] });
  expect(button('alpha').disabled).toBe(false);
  click('alpha');
  expect(button('Preview').disabled).toBe(false);
  await act(async () => finish('sent'));
  expect(host.textContent).not.toContain('Sent');
  render();
  expect(host.querySelector('button')).toBeNull();
  render({ items: [{ ...a, version: 'v2' }, b] });
  expect(button('alpha').getAttribute('aria-checked')).toBe('false');
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  ['busy', 'Busy'],
  ['watched', 'Already watched'],
  ['stale', 'Out of date'],
  ['unavailable', 'Recheck unavailable'],
  ['failed', 'Failed'],
] as const)(
  'reports %s without treating a refusal as delivery',
  async (result, label) => {
    send.mockResolvedValueOnce(result);
    render();
    click('alpha');
    click('Preview');
    edit('Report progress');
    await act(async () => button('Confirm').click());
    expect(host.textContent).toContain(`alpha: ${label}`);
    expect(host.querySelector('[aria-label=alpha]')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  },
);
