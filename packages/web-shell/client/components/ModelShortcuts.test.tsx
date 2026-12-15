// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { ModelShortcuts, ModelShortcutRow } from './ModelShortcuts';
import {
  modelRouteKeys,
  modelShortcutKey,
  recordModelSwitch,
  useModelShortcuts,
} from './model-shortcuts';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const daemonBaseUrl = 'https://user:secret@host.example/service?token=secret';
const key = modelShortcutKey({ daemonBaseUrl, workspaceCwd: '/project' })!;
const models = [
  'qwen-route:v1:first',
  'qwen-route:v1:second',
  'third',
  'fourth',
  'fifth',
  'sixth',
].map((id) => ({ id, label: 'Same' }));
const select = vi.fn();
let root: Root;
let container: HTMLDivElement;
function Picker({
  scope,
  available = models,
  disabled = false,
}: {
  scope?: string;
  available?: typeof models;
  disabled?: boolean;
}) {
  const { items, shortcuts } = useModelShortcuts(scope, available, [
    { id: 'offline' },
  ]);
  return (
    <>
      <ModelShortcuts
        items={shortcuts}
        activeId="third"
        disabled={disabled}
        onSelect={select}
      />
      {items.map((item, index) => (
        <ModelShortcutRow
          key={item.id}
          item={item}
          previous={items[index - 1]}
          mobile
        >
          <button
            disabled={item.disabled}
            data-id={item.id}
            onClick={() => select(item.id)}
          >
            {item.label}
          </button>
        </ModelShortcutRow>
      ))}
    </>
  );
}
function render(scope?: string, available = models, disabled = false) {
  act(() =>
    root.render(
      <I18nProvider language="zh-CN">
        <Picker scope={scope} available={available} disabled={disabled} />
      </I18nProvider>,
    ),
  );
}
const buttons = (selector: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>(selector));
const stars = () => buttons('[data-model-favorite]');
const shortcuts = () => buttons('[data-model-shortcuts] button');
const ids = () => buttons('[data-id]').map((row) => row.dataset['id']);

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
  localStorage.clear();
  select.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('model shortcuts', () => {
  it('pins by route in insertion order across catalog refresh and reload without selecting', () => {
    render(key);
    expect(stars()).toHaveLength(6);
    expect(shortcuts()).toHaveLength(0);
    act(() => stars()[1].click());
    act(() => stars()[1].click());
    expect(select).not.toHaveBeenCalled();
    expect(stars()[0].getAttribute('aria-label')).toBe('取消收藏: Same');
    expect(ids().slice(0, 2)).toEqual([models[1].id, models[0].id]);
    act(() => root.unmount());
    root = createRoot(container);
    render(key, [...models].reverse());
    act(() => shortcuts()[0].click());
    expect(select).toHaveBeenCalledExactlyOnceWith(models[1].id);
    const saved = key + localStorage.getItem(key);
    expect(saved).not.toMatch(/secret|project|host|Same|qwen-route/);
    render(key, models.slice(1), true);
    expect(shortcuts()).toHaveLength(1);
    expect(shortcuts()[0].disabled).toBe(true);
    act(() => stars()[0].click());
    expect(shortcuts()).toHaveLength(0);
  });
  it('keeps four distinct recent switches, deduplicates pins and skips unavailable IDs', () => {
    render(key);
    act(() => stars()[1].click());
    act(() => {
      for (const model of models) recordModelSwitch(key, model.id);
      recordModelSwitch(key, 'third');
    });
    expect(ids()).toEqual([
      models[1].id,
      'third',
      'sixth',
      'fifth',
      'fourth',
      models[0].id,
      'offline',
    ]);
    expect(shortcuts()).toHaveLength(4);
    expect(shortcuts()[1].getAttribute('aria-pressed')).toBe('true');
    act(() => recordModelSwitch(key, 'offline'));
    expect(ids().at(-1)).toBe('offline');
    expect(stars()).toHaveLength(6);
    expect(container.textContent).toContain('最近使用');
  });
  it('isolates services, workspaces and providers and drops controls without scope', () => {
    expect(key).toMatch(/^qwen:model-shortcuts:daemon:[a-f0-9]{64}$/);
    expect(
      modelShortcutKey({
        daemonBaseUrl: 'https://host.example/service',
        workspaceCwd: '/project',
      }),
    ).toBe(key);
    const keys = [
      key,
      modelShortcutKey({ daemonBaseUrl, workspaceCwd: '/other' }),
      modelShortcutKey({ daemonBaseUrl: '/other', workspaceCwd: '/project' }),
      ...['one', 'two'].map((providerKey) =>
        modelShortcutKey({ providerKey, workspaceId: 'a' }),
      ),
      modelShortcutKey({ providerKey: 'one', workspaceId: 'b' }),
    ];
    expect(new Set(keys).size).toBe(6);
    for (const scope of keys) {
      render(scope);
      expect(shortcuts()).toHaveLength(0);
      act(() => stars()[1].click());
      expect(shortcuts()).toHaveLength(1);
    }
    render(modelShortcutKey({ providerKey: 'one' }));
    expect(stars()).toHaveLength(0);
    expect(ids()).toHaveLength(7);
  });
  it('does not carry a legacy selector across endpoints, auth types or credential slots', () => {
    const model = {
      id: 'same(openai)',
      authType: 'openai',
      envKey: 'FIRST',
      baseUrl: 'https://one.example/v1',
    };
    const route = (changes: Partial<typeof model>) =>
      modelRouteKeys([{ ...model, ...changes }]).get(model.id);
    const original = route({});
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(route({ baseUrl: model.baseUrl + '?token=private' })).toBe(original);
    expect(route({ baseUrl: 'https://one.example/v2' })).not.toBe(original);
    expect(route({ authType: 'other' })).not.toBe(original);
    expect(route({ envKey: 'SECOND' })).not.toBe(original);
  });
  it('keeps selection available when storage is malformed or blocked', () => {
    localStorage.setItem(key, '{');
    render(key);
    expect(shortcuts()).toHaveLength(0);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    act(() => recordModelSwitch(key, 'third'));
    act(() => buttons('[data-id]')[2].click());
    expect(select).toHaveBeenCalledExactlyOnceWith('third');
  });
});
