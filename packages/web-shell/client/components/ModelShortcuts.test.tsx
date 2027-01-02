// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { ModelChannelsEnabledContext } from '../ModelChannelsEnabledContext';
import { ModelShortcutRow } from './ModelShortcuts';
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
  routes,
}: {
  scope?: string;
  available?: Array<{
    id: string;
    label: string;
    channelKey?: string;
    hostModelId?: string;
  }>;
  routes?: ReadonlyMap<string, string>;
}) {
  const items = useModelShortcuts(
    scope,
    available,
    [{ id: 'offline' }],
    routes,
  );
  return (
    <>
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
            data-section={'section' in item ? item.section : undefined}
            onClick={() => select(item.id)}
          >
            {item.label}
          </button>
        </ModelShortcutRow>
      ))}
    </>
  );
}
function render(
  scope?: string,
  available: Array<{
    id: string;
    label: string;
    channelKey?: string;
    hostModelId?: string;
  }> = models,
  routes?: ReadonlyMap<string, string>,
  language: 'zh-CN' | 'ar' = 'zh-CN',
  showModelChannels = true,
) {
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <ModelChannelsEnabledContext.Provider value={showModelChannels}>
          <Picker scope={scope} available={available} routes={routes} />
        </ModelChannelsEnabledContext.Provider>
      </I18nProvider>,
    ),
  );
}
const buttons = (selector: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>(selector));
const stars = () => buttons('[data-model-favorite]');
const shortcuts = () =>
  buttons('[data-section="model.favorites"], [data-section="model.recent"]');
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
  it('pins in insertion order across catalog refresh and reload without selecting', () => {
    render(key);
    expect(stars()).toHaveLength(6);
    expect(shortcuts()).toHaveLength(0);
    act(() => stars()[1].click());
    act(() => stars()[1].click());
    expect(select).not.toHaveBeenCalled();
    expect(stars()[0].getAttribute('aria-label')).toBe(
      `取消收藏: ${models[1].id}`,
    );
    expect(ids().slice(0, 2)).toEqual([models[1].id, models[0].id]);
    act(() => root.unmount());
    root = createRoot(container);
    render(key, [...models].reverse());
    expect(shortcuts()[0].dataset['id']).toBe(models[1].id);
    act(() => shortcuts()[0].click());
    expect(select).toHaveBeenCalledExactlyOnceWith(models[1].id);
    const saved = key + localStorage.getItem(key);
    expect(saved).not.toMatch(/secret|project|host|Same|qwen-route/);
    render(key, models.slice(1));
    expect(shortcuts()).toHaveLength(1);
    expect(shortcuts()[0].disabled).toBe(false);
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
    expect(shortcuts()).toHaveLength(5);
    expect(JSON.parse(localStorage.getItem(key)!).recent).toHaveLength(4);
    expect(shortcuts()[1].dataset['section']).toBe('model.recent');
    act(() => recordModelSwitch(key, 'offline'));
    expect(ids().at(-1)).toBe('offline');
    const offline = buttons('[data-id="offline"]')[0];
    expect(offline.disabled).toBe(true);
    act(() => offline.click());
    expect(select).not.toHaveBeenCalled();
    expect(stars()).toHaveLength(6);
    expect(container.textContent).toContain('最近使用');
  });
  it('moves a repeated recent switch to the front without duplicating it', () => {
    const routes = modelRouteKeys(models);
    render(key, models, routes);
    act(() => {
      recordModelSwitch(key, models[0].id, routes);
      recordModelSwitch(key, models[1].id, routes);
      recordModelSwitch(key, models[0].id, routes);
    });
    expect(JSON.parse(localStorage.getItem(key)!).recent).toEqual([
      routes.get(models[0].id),
      routes.get(models[1].id),
    ]);
    expect(shortcuts().map((button) => button.dataset['id'])).toEqual([
      models[0].id,
      models[1].id,
    ]);
  });
  it('isolates services, workspaces and providers and drops controls without scope', () => {
    expect(key).toMatch(/^qwen:model-shortcuts:daemon:[a-f0-9]{64}$/);
    expect(
      modelShortcutKey({
        daemonBaseUrl: 'https://host.example/service',
        workspaceCwd: '/project',
      }),
    ).toBe(key);
    expect(
      modelShortcutKey({
        daemonBaseUrl: 'https://other.example/service',
        workspaceCwd: '/project',
      }),
    ).not.toBe(key);
    expect(
      modelShortcutKey({
        daemonBaseUrl: 'https://host.example/other',
        workspaceCwd: '/project',
      }),
    ).not.toBe(key);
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
  it('normalizes relative daemon endpoints against the document URL and ignores trailing slashes', () => {
    const original =
      window.location.pathname + window.location.search + window.location.hash;
    try {
      window.history.pushState({}, '', '/tenant-a/index.html');
      const a = modelShortcutKey({
        daemonBaseUrl: 'daemon',
        workspaceCwd: '/project',
      });
      expect(a).toBe(
        modelShortcutKey({
          daemonBaseUrl: new URL('daemon', window.location.href).href,
          workspaceCwd: '/project',
        }),
      );
      window.history.pushState({}, '', '/tenant-b/index.html');
      const b = modelShortcutKey({
        daemonBaseUrl: 'daemon',
        workspaceCwd: '/project',
      });
      expect(a).not.toBe(b);
      expect(
        modelShortcutKey({ daemonBaseUrl: '/service/', workspaceCwd: '/p' }),
      ).toBe(
        modelShortcutKey({ daemonBaseUrl: '/service', workspaceCwd: '/p' }),
      );
      const sameOrigin = modelShortcutKey({
        daemonBaseUrl: window.location.origin,
        workspaceCwd: '/p',
      });
      expect(modelShortcutKey({ daemonBaseUrl: '', workspaceCwd: '/p' })).toBe(
        sameOrigin,
      );
      expect(
        modelShortcutKey({ daemonBaseUrl: '  ', workspaceCwd: '/p' }),
      ).toBe(sameOrigin);
    } finally {
      window.history.pushState({}, '', original || '/');
    }
  });
  it('pins by route digest and drops a pin when the service metadata changes', () => {
    const routed = [
      { id: 'route-one', label: 'Same' },
      { id: 'route-two', label: 'Same' },
    ];
    const routeMap = (twoUrl: string) =>
      modelRouteKeys([
        {
          id: 'route-one',
          authType: 'openai',
          baseUrl: 'https://one.example/v1',
          envKey: 'ONE',
        },
        {
          id: 'route-two',
          authType: 'openai',
          baseUrl: twoUrl,
          envKey: 'TWO',
        },
      ]);
    const routes = routeMap('https://two.example/v1');
    render(key, routed, routes);
    act(() => stars()[1].click());
    expect(JSON.parse(localStorage.getItem(key)!).favorites).toEqual([
      routes.get('route-two'),
    ]);
    act(() => shortcuts()[0].click());
    expect(select).toHaveBeenCalledExactlyOnceWith('route-two');
    render(key, [...routed].reverse(), routes);
    expect(ids()[0]).toBe('route-two');
    render(key, routed, routeMap('https://other.example/v1'));
    expect(shortcuts()).toHaveLength(0);
    expect(stars()[1].getAttribute('aria-pressed')).toBe('false');
  });
  it('records acknowledged switches using the route digest', () => {
    const routed = [
      { id: 'route-one', label: 'Same' },
      { id: 'route-two', label: 'Same' },
    ];
    const routes = modelRouteKeys([
      {
        id: 'route-one',
        authType: 'openai',
        baseUrl: 'https://one.example/v1',
        envKey: 'ONE',
      },
      {
        id: 'route-two',
        authType: 'openai',
        baseUrl: 'https://two.example/v1',
        envKey: 'TWO',
      },
    ]);
    recordModelSwitch(key, 'route-two', routes);
    expect(JSON.parse(localStorage.getItem(key)!).recent).toEqual([
      routes.get('route-two'),
    ]);
    render(key, routed, routes);
    expect(shortcuts()).toHaveLength(1);
    act(() => shortcuts()[0].click());
    expect(select).toHaveBeenCalledExactlyOnceWith('route-two');
  });
  it('refreshes other panes on same-window changes and cross-window storage events', () => {
    const otherContainer = document.createElement('div');
    document.body.append(otherContainer);
    const otherRoot = createRoot(otherContainer);
    try {
      const paint = (target: Root) =>
        act(() =>
          target.render(
            <I18nProvider language="zh-CN">
              <Picker scope={key} available={models} />
            </I18nProvider>,
          ),
        );
      paint(root);
      paint(otherRoot);
      expect(
        otherContainer.querySelectorAll(
          '[data-model-favorite][aria-pressed="true"]',
        ),
      ).toHaveLength(0);
      act(() => stars()[1].click());
      expect(
        otherContainer.querySelectorAll(
          '[data-model-favorite][aria-pressed="true"]',
        ),
      ).toHaveLength(1);
      const value = JSON.stringify({ favorites: [], recent: [] });
      localStorage.setItem(key, value);
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', { key, newValue: value }),
        );
      });
      expect(
        otherContainer.querySelectorAll(
          '[data-model-favorite][aria-pressed="true"]',
        ),
      ).toHaveLength(0);
    } finally {
      act(() => otherRoot.unmount());
      otherContainer.remove();
    }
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
  it('renders Arabic group labels and favorite actions', () => {
    render(key, models, undefined, 'ar');
    act(() => stars()[1].click());
    expect(container.textContent).toContain('المفضلة');
    expect(stars()[0].getAttribute('aria-label')).toBe(
      `إزالة من المفضلة: ${models[1].id}`,
    );
  });
  it('caps recents at four non-favorite models without collapsing them', () => {
    const five = ['m1', 'm2', 'm3', 'm4', 'm5'].map((id) => ({
      id,
      label: id,
    }));
    render(key, five);
    act(() => {
      for (const model of five) recordModelSwitch(key, model.id);
    });
    expect(shortcuts().map((button) => button.dataset['id'])).toEqual([
      'm5',
      'm4',
      'm3',
      'm2',
    ]);
    expect(ids()).toEqual(['m5', 'm4', 'm3', 'm2', 'm1', 'offline']);
  });
  it('keeps the first route when duplicate model IDs are supplied', () => {
    const first = modelRouteKeys([
      { id: 'duplicate', baseUrl: 'https://first.example/v1' },
      { id: 'duplicate', baseUrl: 'https://second.example/v1' },
    ]);
    const single = modelRouteKeys([
      { id: 'duplicate', baseUrl: 'https://first.example/v1' },
    ]);
    expect(first.get('duplicate')).toBe(single.get('duplicate'));
  });
  it('labels a model without a label by its hostModelId instead of the internal key', () => {
    render(key, [
      {
        id: 'model:qwen-code:secret',
        label: '',
        hostModelId: 'qwen-code',
      },
    ]);
    expect(buttons('[data-id]')[0]?.textContent).toContain('qwen-code');
    expect(buttons('[data-id]')[0]?.textContent).not.toContain('model:');
  });
  it('names a favorite action by the channel alias and short key', () => {
    const channelKey = 'a'.repeat(64);
    localStorage.setItem(`qwen.modelAlias.v1.${channelKey}`, 'Studio');
    render(key, [{ id: 'first', label: 'Same', channelKey }]);
    expect(stars()[0].getAttribute('aria-label')).toContain(
      'Same Studio #aaaaaaaa',
    );
  });
  it('names an unaliased favorite action by its short key', () => {
    const channelKey = 'f'.repeat(64);
    render(key, [{ id: 'second', label: 'Same', channelKey }]);
    expect(stars()[0].getAttribute('aria-label')).toContain('Same #ffffffff');
  });
  it('omits channel identity from favorite actions when channels are off', () => {
    const channelKey = 'a'.repeat(64);
    localStorage.setItem(`qwen.modelAlias.v1.${channelKey}`, 'Studio');
    render(
      key,
      [{ id: 'first', label: 'Same', channelKey }],
      undefined,
      'zh-CN',
      false,
    );
    expect(stars()[0].getAttribute('aria-label')).toContain('Same');
    expect(stars()[0].getAttribute('aria-label')).not.toContain('#aaaaaaaa');
    expect(stars()[0].getAttribute('aria-label')).not.toContain('Studio');
  });
  it('preserves extra host metadata on catalog items', () => {
    const decorated = [
      { id: 'decorated', label: 'Decorated', channelKey: 'a'.repeat(64) },
    ];
    let retained: { channelKey?: string } | undefined;
    function Probe() {
      const items = useModelShortcuts(key, decorated, []);
      retained = items[0] as { channelKey?: string } | undefined;
      return null;
    }
    act(() => root.render(<Probe />));
    expect(retained?.channelKey).toBe('a'.repeat(64));
  });
  it('keeps favorite controls without section headings for flattened health-sorted rows', () => {
    const toggleFavorite = vi.fn();
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <ModelShortcutRow
            mobile={false}
            item={{
              id: 'm1',
              label: 'Model',
              section: 'model.favorites',
              flat: true,
              toggleFavorite,
            }}
          >
            <button data-id="m1">Model</button>
          </ModelShortcutRow>
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toBe('Model');
    expect(stars()).toHaveLength(1);
    act(() => stars()[0].click());
    expect(toggleFavorite).toHaveBeenCalledTimes(1);
  });
  it('keeps selection available when storage is malformed or blocked', () => {
    localStorage.setItem(key, '{');
    render(key);
    expect(shortcuts()).toHaveLength(0);
    act(() => stars()[1].click());
    const digest = JSON.parse(localStorage.getItem(key)!).favorites[0];
    localStorage.setItem(
      key,
      JSON.stringify({
        favorites: ['not-hex', 'A'.repeat(64), digest],
        recent: [42, null, 'bad'],
      }),
    );
    render(key);
    expect(shortcuts()).toHaveLength(1);
    expect(ids()[0]).toBe(models[1].id);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    act(() => recordModelSwitch(key, 'third'));
    act(() => buttons('[data-id]')[2].click());
    expect(select).toHaveBeenCalledExactlyOnceWith('third');
  });
});
