// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  boolSetting,
  cleanupMounted,
  clickUserTab,
  makeState,
  renderPanel,
  switchButton,
  themeSetting,
} from '../../test/settingsMessageHarness';

afterEach(cleanupMounted);

const modes: DaemonSettingDescriptor = {
  ...themeSetting(),
  key: 'ui.allowedApprovalModes',
  type: 'array',
  default: undefined,
  values: { effective: undefined },
};

function brand(key: string, value: string): DaemonSettingDescriptor {
  return {
    ...themeSetting(),
    key,
    default: '',
    values: { effective: value, user: value },
  };
}

async function commit(input: HTMLInputElement, value: string) {
  act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => input.blur());
}

it('keeps brand and approval choices on User even without scope metadata', () => {
  const panel = renderPanel(
    makeState(
      [
        brand('ui.brand.name', 'Team'),
        brand('ui.brand.logoPath', 'brand/team.svg'),
        modes,
        { ...boolSetting(), key: 'ui.hideTips', category: 'UI' },
      ],
      vi.fn(),
    ),
  );
  expect(panel.querySelector('[name^="ui.brand."]')).toBeNull();
  expect(panel.querySelector('[role="checkbox"]')).toBeNull();
  clickUserTab(panel);
  expect(panel.querySelectorAll('[name^="ui.brand."]')).toHaveLength(2);
  const boxes = panel.querySelectorAll('[role="checkbox"]');
  expect(boxes).toHaveLength(4);
  for (const box of boxes)
    expect(box.getAttribute('aria-checked')).toBe('true');
});

it.each([
  ['ui.brand.name', 'Team', 'x'.repeat(81), 'x'.repeat(80)],
  ['ui.brand.logoPath', 'brand/old.svg', 'brand/../x.svg', 'brand/team.svg'],
])('validates and clears %s', async (key, saved, invalid, valid) => {
  const setValue = vi.fn().mockResolvedValue({ requiresRestart: false });
  const panel = renderPanel(makeState([brand(key, saved)], setValue), {
    initialScope: 'user',
  });
  const input = panel.querySelector<HTMLInputElement>(`[name="${key}"]`)!;
  await commit(input, invalid);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(setValue).not.toHaveBeenCalled();
  await commit(input, valid);
  expect(setValue).toHaveBeenCalledWith('user', key, valid);
  await commit(input, '');
  expect(setValue).toHaveBeenLastCalledWith('user', key, '');
});

it.each([
  { selected: ['default'], next: [] },
  { selected: [], next: ['default'] },
  { selected: ['plan', 'auto', 'unknown'], next: ['default', 'auto'] },
])(
  'saves only execution modes: $selected → $next',
  async ({ selected, next }) => {
    const setValue = vi.fn().mockResolvedValue({ requiresRestart: false });
    const panel = renderPanel(
      makeState([{ ...modes, values: { effective: selected } }], setValue),
      { initialScope: 'user' },
    );
    const first = panel.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
    await act(async () => first.click());
    expect(setValue).toHaveBeenCalledWith('user', modes.key, next);
  },
);

it('normalizes whitespace-only brand name input to an empty override', async () => {
  const setValue = vi.fn().mockResolvedValue({ requiresRestart: false });
  const panel = renderPanel(
    makeState([brand('ui.brand.name', 'Team')], setValue),
    {
      initialScope: 'user',
    },
  );
  const input = panel.querySelector<HTMLInputElement>(
    '[name="ui.brand.name"]',
  )!;
  await commit(input, '   ');
  expect(input.value).toBe('');
  expect(setValue).toHaveBeenCalledWith('user', 'ui.brand.name', '');
});

it('localizes a saved "none" reasoning effort value instead of showing raw text', () => {
  const reasoning: DaemonSettingDescriptor = {
    ...themeSetting(),
    key: 'model.reasoningEffort',
    type: 'enum',
    category: 'Model',
    default: undefined,
    options: [{ value: 'high', label: 'High' }],
    values: { effective: 'none', user: 'none' },
  };
  const panel = renderPanel(makeState([reasoning], vi.fn()), {
    initialScope: 'user',
  });
  const trigger = panel.querySelector<HTMLButtonElement>(
    'button[role="combobox"]',
  )!;
  expect(trigger.textContent).toBe('Off');
});

it.each(['ui.hideTips', 'worktree.defaultForNewSessions'])(
  'persists %s through the boolean control',
  async (key) => {
    const setValue = vi.fn().mockResolvedValue({ requiresRestart: false });
    const panel = renderPanel(makeState([{ ...boolSetting(), key }], setValue));
    await act(async () => switchButton(panel).click());
    expect(setValue).toHaveBeenCalledWith('workspace', key, true);
  },
);
