import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { useMemo, useSyncExternalStore } from 'react';
import { appendUnavailableComposerModels } from '../utils/composerModels';
import { getModelDisplayName } from '../utils/modelDisplay';

const changed = 'web-shell:model-shortcuts';
const digest = (value: string) => bytesToHex(sha256(value));
export { digest as shortcutDigest };

function normalizeDaemonBaseUrl(baseUrl: string): [string, string] | undefined {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return typeof window === 'undefined'
      ? undefined
      : [window.location.origin, ''];
  }
  try {
    const url = new URL(trimmed, window.location.href);
    return [url.origin, url.pathname.replace(/\/+$/, '')];
  } catch {
    return undefined;
  }
}

export function modelShortcutKey(scope: {
  daemonBaseUrl?: string;
  workspaceCwd?: string;
  providerKey?: string;
  workspaceId?: string | null;
}) {
  if (scope.providerKey && scope.workspaceId) {
    return `qwen:model-shortcuts:managed:${digest(JSON.stringify([scope.providerKey, scope.workspaceId]))}`;
  }
  return daemonShortcutKey('model', scope);
}

export function daemonShortcutKey(
  kind: 'model' | 'skill',
  scope: {
    daemonBaseUrl?: string;
    workspaceCwd?: string;
  },
) {
  if (scope.workspaceCwd && scope.daemonBaseUrl !== undefined) {
    const endpoint = normalizeDaemonBaseUrl(scope.daemonBaseUrl);
    if (!endpoint) return undefined;
    return `qwen:${kind}-shortcuts:daemon:${digest(JSON.stringify([...endpoint, scope.workspaceCwd]))}`;
  }
  return undefined;
}

function read(key?: string) {
  try {
    return key ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function parse(raw: string | null) {
  const ids = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter(
          (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id),
        )
      : [];
  try {
    const data = JSON.parse(raw ?? '{}');
    return { favorites: ids(data.favorites), recent: ids(data.recent) };
  } catch {
    return { favorites: [], recent: [] };
  }
}

function update(key: string, id: string, favorite: boolean) {
  const state = parse(read(key));
  if (favorite) {
    state.favorites = state.favorites.includes(id)
      ? state.favorites.filter((value) => value !== id)
      : [...state.favorites, id];
  } else {
    state.recent = [id, ...state.recent.filter((value) => value !== id)].slice(
      0,
      4,
    );
  }
  try {
    localStorage.setItem(key, JSON.stringify(state));
    window.dispatchEvent(new Event(changed));
  } catch {
    // Storage policies must not turn an acknowledged switch into a failure.
  }
}

export function modelRouteKeys(
  models: readonly {
    id: string;
    authType?: string;
    baseUrl?: string;
    envKey?: string;
  }[] = [],
) {
  const routes = new Map<string, string>();
  for (const { id, authType, baseUrl, envKey } of models) {
    if (!routes.has(id))
      routes.set(
        id,
        digest(
          JSON.stringify([id, authType, baseUrl?.split(/[?#]/, 1)[0], envKey]),
        ),
      );
  }
  return routes;
}

export function recordModelSwitch(
  key: string | undefined,
  modelId: string,
  routes?: ReadonlyMap<string, string>,
) {
  if (key) update(key, routes?.get(modelId) ?? digest(modelId), false);
}

function subscribe(refresh: () => void) {
  window.addEventListener('storage', refresh);
  window.addEventListener(changed, refresh);
  return () => {
    window.removeEventListener('storage', refresh);
    window.removeEventListener(changed, refresh);
  };
}

export function useShortcutPreferences(key?: string) {
  const raw = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  );
  return useMemo(
    () => ({
      ...parse(raw),
      toggleFavorite: (id: string) => {
        if (key) update(key, id, true);
      },
    }),
    [key, raw],
  );
}

export interface ModelShortcutItem {
  id: string;
  label: string;
  channelKey?: string;
  accessibleName?: string;
  section?: 'model.favorites' | 'model.recent' | 'model.section';
  flat?: boolean;
  toggleFavorite?: () => void;
}

export function useModelShortcuts(
  key: string | undefined,
  available: Parameters<typeof appendUnavailableComposerModels>[0],
  unavailable: Parameters<typeof appendUnavailableComposerModels>[1],
  routes?: ReadonlyMap<string, string>,
) {
  const preferences = useShortcutPreferences(key);
  return useMemo(() => {
    const { favorites, recent } = preferences;
    type ComposerModel = (typeof available)[number];
    type UnavailableModel = NonNullable<
      Parameters<typeof appendUnavailableComposerModels>[1]
    >[number];
    const originals = new Map<string, ComposerModel | UnavailableModel>();
    for (const model of available) {
      if (!originals.has(model.id)) originals.set(model.id, model);
    }
    for (const model of unavailable ?? []) {
      const id = model.id.trim();
      if (!originals.has(id)) originals.set(id, model);
    }
    const catalog = appendUnavailableComposerModels(available, unavailable).map(
      (m) => ({
        ...originals.get(m.id),
        ...m,
        id: m.id,
        label: getModelDisplayName(m.label || m.hostModelId || m.id),
        searchText: `${m.label ?? ''}\n${m.hostModelId ?? m.id}`,
        disabled: m.disabled,
        tooltip: m.tooltip,
      }),
    );
    const items: (ModelShortcutItem & (typeof catalog)[number])[] = [];
    if (!key) return catalog;
    const seenLabels = new Set<string>();
    const duplicateLabels = new Set<string>();
    for (const item of catalog) {
      if (seenLabels.has(item.label)) duplicateLabels.add(item.label);
      seenLabels.add(item.label);
    }
    const duplicateNames = new Map<string, number>();
    for (const item of catalog) {
      if (!duplicateLabels.has(item.label)) continue;
      const name = item.hostModelId || item.id;
      duplicateNames.set(name, (duplicateNames.get(name) ?? 0) + 1);
    }
    const remaining = new Map(
      catalog.map((item) => [routes?.get(item.id) ?? digest(item.id), item]),
    );
    const add = (id: string, section: ModelShortcutItem['section']) => {
      const item = remaining.get(id);
      if (!item || (item.disabled && section !== 'model.section')) return;
      remaining.delete(id);
      const labelName = item.hostModelId || item.id;
      items.push({
        ...item,
        section,
        accessibleName: duplicateLabels.has(item.label)
          ? (duplicateNames.get(labelName) ?? 0) > 1
            ? item.id
            : labelName
          : undefined,
        toggleFavorite: item.disabled
          ? undefined
          : () => preferences.toggleFavorite(id),
      });
    };
    favorites.forEach((id) => add(id, 'model.favorites'));
    recent.forEach((id) => add(id, 'model.recent'));
    for (const id of remaining.keys()) add(id, 'model.section');
    return items;
  }, [key, preferences, available, unavailable, routes]);
}
