// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import type { DaemonInboxAgentSettings } from '@qwen-code/sdk/daemon';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxModelPools } from './InboxModelPools';

type Pools = NonNullable<DaemonInboxAgentSettings['modelPools']>;
const pool: Pools[number] = {
  id: 'pool-1',
  name: 'Review',
  purpose: 'custom',
  costTier: 'high',
  members: [
    { modelServiceId: 'a', reasoningEffort: 'high', enabled: true },
    { modelServiceId: 'b', enabled: false },
  ],
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(
  initial: Pools = [pool],
  sessionModels = ['a', 'b', 'c'],
  errors = new Map<string, string>(),
  busy = false,
) {
  const changed = vi.fn<(pools: Pools) => void>();
  function Editor() {
    const [pools, setPools] = useState(initial);
    return (
      <I18nProvider language="en">
        <InboxModelPools
          pools={pools}
          sessionModels={sessionModels}
          errors={errors}
          busy={busy}
          onChange={(next) => {
            changed(next);
            setPools(next);
          }}
        />
        <button type="button" onClick={() => setPools(initial)}>
          Reset
        </button>
      </I18nProvider>
    );
  }
  const { container } = render(<Editor />);
  return {
    changed,
    latest: () => changed.mock.calls.at(-1)![0],
    cards: () => Array.from(container.querySelectorAll('details')),
  };
}
function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}
function open(card: HTMLDetailsElement) {
  fireEvent.click(card.querySelector('summary')!);
}
function change(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

describe('InboxModelPools', () => {
  it.each([
    ['en', 'Duplicate pool', 'Remove pool', 'Remove this pool?'],
    ['zh-CN', '复制模型池', '移除模型池', '移除此模型池？'],
    ['zh-TW', '複製模型池', '移除模型池', '移除此模型池？'],
    ['ja', 'プールを複製', 'プールを削除', 'このプールを削除しますか？'],
    ['ru', 'Дублировать пул', 'Удалить пул', 'Удалить этот пул?'],
    ['ar', 'نسخ المجموعة', 'إزالة المجموعة', 'هل تريد إزالة هذه المجموعة؟'],
  ] as const)(
    'localizes pool controls and confirm prompt in %s',
    (language, copy, remove, confirmText) => {
      const onChange = vi.fn();
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const { container } = render(
        <I18nProvider language={language}>
          <InboxModelPools
            pools={[pool]}
            errors={new Map()}
            sessionModels={['a']}
            onChange={onChange}
          />
        </I18nProvider>,
      );
      open(container.querySelector('details')!);
      expect(screen.getByRole('button', { name: copy })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: remove }));
      expect(confirm).toHaveBeenCalledWith(`${confirmText}\nReview · pool-1`);
      expect(onChange).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('eventInbox.');
    },
  );
  it('shows draft summaries and assigns editable IDs without changing existing IDs', () => {
    const { latest, cards } = setup([pool, { ...pool, id: 'pool-3' }]);
    expect(
      screen.getByRole('heading', {
        name: 'Model pools (2) · Saved pools route maintenance tasks',
      }),
    ).toBeTruthy();
    expect(
      screen.getAllByText(/Saved pools route maintenance tasks/),
    ).toHaveLength(1);
    expect(
      screen.getByText(/Not all models support the requested reasoning effort/),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /one maintenance pool per cost tier and one development pool/,
      ),
    ).toBeTruthy();
    expect(cards()[0].open).toBe(false);
    expect(cards()[0].querySelector('summary')?.textContent).toContain(
      'custom · high · Enabled 1/2',
    );
    click('Add pool');
    expect(cards()[2].open).toBe(true);
    const id = within(cards()[2]).getByLabelText('Pool ID');
    expect(document.activeElement).toBe(id);
    expect(latest().map((p) => p.id)).toEqual(['pool-1', 'pool-3', 'pool-2']);
    change(id, 'mine');
    expect(document.activeElement).toBe(id);
    change(within(cards()[2]).getByLabelText('Pool name'), 'New');
    expect(latest()[2]).toStrictEqual({
      id: 'mine',
      name: 'New',
      purpose: 'maintenance',
      costTier: 'flash',
      members: [{ modelServiceId: '', enabled: true }],
    });
    click('Reset');
    expect(cards()).toHaveLength(2);
    click('Add pool');
    expect(latest()[2].id).toBe('pool-2');
  });
  it('copies every member, drops cleared effort and restores the original draft after discard', () => {
    const { cards, latest } = setup();
    open(cards()[0]);
    click('Duplicate pool');
    const cloned = latest()[1];
    expect(cloned).toStrictEqual({ ...pool, id: 'pool-2' });
    expect(cloned.members).not.toBe(pool.members);
    cloned.members.forEach((member, i) =>
      expect(member).not.toBe(pool.members[i]),
    );
    const editor = within(cards()[1]);
    expect(document.activeElement).toBe(editor.getByLabelText('Pool ID'));
    change(editor.getAllByLabelText('Requested effort')[0], '');
    expect(latest()[1].members[0]).toStrictEqual({
      modelServiceId: 'a',
      enabled: true,
    });
    expect(latest()[0].members[0].reasoningEffort).toBe('high');
    change(within(cards()[0]).getByLabelText('Pool ID'), 'other');
    click('Reset');
    expect(cards()).toHaveLength(1);
    expect((screen.getByLabelText('Pool ID') as HTMLInputElement).value).toBe(
      'pool-1',
    );
  });
  it('keeps the moved DOM row and focuses enabled controls on add, reorder and removal', () => {
    const { cards, latest } = setup();
    open(cards()[0]);
    click('Add member');
    const added = screen.getByRole('group', { name: 'Member 3' });
    const model = within(added).getByLabelText('Member model');
    expect(document.activeElement).toBe(model);
    fireEvent.click(model);
    fireEvent.click(screen.getByRole('option', { name: 'c' }));
    const up = within(added).getByText('Move up');
    fireEvent.click(up);
    expect(document.activeElement).toBe(up);
    fireEvent.click(up);
    const down = within(added).getByText('Move down');
    expect(document.activeElement).toBe(down);
    expect(latest()[0].members.map((m) => m.modelServiceId)).toEqual([
      'c',
      'a',
      'b',
    ]);
    fireEvent.click(down);
    fireEvent.click(down);
    expect(document.activeElement).toBe(up);
    fireEvent.click(within(added).getByText('Remove'));
    expect(document.activeElement).toBe(screen.getAllByText('Move up')[1]);
    fireEvent.click(screen.getAllByText('Remove')[0]);
    expect(document.activeElement).toBe(screen.getByText('Add member'));
    click('Remove');
    expect(latest()[0].members).toEqual([]);
    click('Reset');
    expect(screen.getAllByLabelText('Member model')).toHaveLength(2);
  });
  it('confirms before removal and focuses the adjacent summary or Add pool', () => {
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const { cards, latest, changed } = setup([pool, { ...pool, id: 'other' }]);
    open(cards()[0]);
    const remove = within(cards()[0]).getByText('Remove pool');
    fireEvent.click(remove);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('pool-1'));
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(remove);
    expect(latest()[0].id).toBe('other');
    expect(document.activeElement).toBe(cards()[0].querySelector('summary'));
    open(cards()[0]);
    click('Remove pool');
    expect(document.activeElement).toBe(screen.getByText('Add pool'));
    click('Reset');
    expect(cards()).toHaveLength(2);
  });
  it('disables member model controls while busy', () => {
    const { cards } = setup([pool], ['a', 'b', 'c'], new Map(), true);
    open(cards()[0]);
    const picker = screen.getAllByLabelText('Member model')[0];
    expect((picker as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(picker);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('shows routing conflicts in the summary and details with a focus target', () => {
    const errors = new Map([['pool:1:routing', 'routingConflict']]);
    const { cards } = setup(
      [pool, { ...pool, id: 'other' }],
      undefined,
      errors,
    );
    expect(cards()[1].querySelector('summary')?.textContent).toContain(
      'Routing conflict',
    );
    expect(cards()[1].open).toBe(false);
    const target = cards()[1].querySelector<HTMLElement>(
      '[aria-invalid="true"]',
    )!;
    expect(target.textContent).toContain('Routing conflict');
    cards()[1].open = true;
    target.focus();
    expect(document.activeElement).toBe(target);
  });

  it('falls back to the pool ID when removing the last member without models', () => {
    const { cards } = setup([pool], []);
    open(cards()[0]);
    const member = within(cards()[0]).getByRole('group', { name: 'Member 1' });
    fireEvent.click(within(member).getByRole('button', { name: 'Remove' }));
    expect(document.activeElement).toBe(
      within(cards()[0]).getByLabelText('Pool ID'),
    );
  });

  it('keeps unauthorized options disabled and restores focus without an authorized model', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { cards } = setup([pool], []);
    open(cards()[0]);
    for (const name of ['Add pool', 'Add member', 'Duplicate pool'])
      expect(screen.getByText(name).hasAttribute('disabled')).toBe(true);
    const picker = screen.getAllByLabelText('Member model')[0];
    expect(picker.textContent).toBe('a — Unavailable');
    fireEvent.click(picker);
    expect(
      within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .map((item) => item.textContent),
    ).toEqual(['Not selected']);
    fireEvent.click(picker);
    click('Remove pool');
    expect(document.activeElement).toBe(screen.getByRole('heading'));
  });
  it.each([
    ['poolId', 'Pool ID'],
    ['poolName', 'Pool name'],
    ['purpose', 'Purpose'],
    ['costTier', 'Cost tier'],
    ['enabled', null],
    ['member:1', 'Member model'],
    ['member:1:effort', 'Requested effort'],
  ])(
    'exposes the hidden %s error to first-error navigation',
    (suffix, name) => {
      const { cards } = setup(
        [pool, { ...pool, id: 'other' }],
        ['a'],
        new Map([[`pool:1:${suffix}`, 'invalidField']]),
      );
      const target = document.querySelector<HTMLElement>(
        '[aria-invalid="true"]',
      )!;
      expect(cards()[1].querySelector('summary')?.textContent).toContain(
        'Invalid value',
      );
      expect(target.closest('details')).toBe(cards()[1]);
      cards()[1].open = true;
      target.focus();
      expect(document.activeElement).toBe(target);
      expect(target.getAttribute('aria-label')).toBe(name);
      const descriptions = target.getAttribute('aria-describedby')!.split(' ');
      expect(
        descriptions.map((id) => document.getElementById(id)?.textContent),
      ).toEqual(
        suffix === 'member:1'
          ? ['b — Unavailable', 'Invalid value']
          : ['Invalid value'],
      );
      expect(cards()[0].open).toBe(false);
    },
  );
});
