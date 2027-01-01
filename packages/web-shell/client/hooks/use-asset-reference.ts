import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  WebShellAssetProvider,
  WebShellAssetReference,
  WebShellAtProvider,
  WebShellComposerTag,
} from '../customization';
import { ASSET_PREFIX } from '../utils/composerTag';
import { ITEM_LIMIT } from './useAtMentionSources';

export interface AssetSource {
  catalog: WebShellAssetProvider;
  owner: object;
  sessionId?: string;
  workspaceCwd?: string;
  workspaceId?: string;
  revision?: number | string;
}

function valid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 256 &&
    !!value.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  );
}

export function assetTag(provider: string, row: WebShellAssetReference) {
  if (!row || !valid(provider)) return undefined;
  const { type, assetId, displayName, qualifiedName, revision } = row;
  if (
    !['table', 'column', 'dataset', 'metric'].includes(type) ||
    !valid(assetId) ||
    !valid(displayName) ||
    (qualifiedName !== undefined && !valid(qualifiedName)) ||
    (revision !== undefined && !valid(revision))
  )
    return undefined;
  const json = JSON.stringify({
    type,
    provider,
    assetId,
    displayName,
    qualifiedName,
    revision,
  }).replace(
    /[@<>`&]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return {
    id: `data-asset:${json}`,
    kind: 'data-asset',
    label: `${type} · ${displayName}`,
    value: qualifiedName ?? assetId,
    removable: true,
    serialized: ASSET_PREFIX + json,
  };
}

export function useAssetReference(
  source: AssetSource | undefined,
  providers?: readonly WebShellAtProvider[],
) {
  const { catalog, owner, sessionId, workspaceCwd, workspaceId, revision } =
    source ?? {};
  const current = useRef<WebShellComposerTag | undefined>(undefined);
  const [tag, setTag] = useState<WebShellComposerTag>();
  const clear = useCallback(() => {
    if (!current.current) return;
    current.current = undefined;
    setTag(undefined);
  }, []);
  const scope = useMemo(() => owner && { owner, revision }, [owner, revision]);
  const active = useRef<WebShellAtProvider | undefined>(undefined);
  const adapter = useMemo<WebShellAtProvider | undefined>(() => {
    if (!scope || !catalog || !valid(catalog.provider) || !valid(catalog.label))
      return;
    const { provider, label } = catalog;
    const sourceProvider: WebShellAtProvider = {
      id: 'data-assets',
      order: 100,
      label,
      async search({ query, signal }) {
        if (signal.aborted) return [];
        const rows = await catalog.search({
          query,
          signal,
          sessionId,
          workspaceCwd,
          workspaceId,
        });
        if (signal.aborted || !Array.isArray(rows)) return [];
        return rows.slice(0, ITEM_LIMIT).flatMap((row, index) => {
          const item = assetTag(provider, row);
          if (!item) return [];
          return [
            {
              id: String(index),
              label: item.label,
              subtitle: item.value,
              composerTag: item,
              onSelect() {
                if (active.current !== sourceProvider) return;
                current.current = item;
                setTag(item);
              },
            },
          ];
        });
      },
    };
    return sourceProvider;
  }, [catalog, scope, sessionId, workspaceCwd, workspaceId]);
  useLayoutEffect(() => {
    clear();
    active.current = adapter;
    return () => {
      active.current = undefined;
    };
  }, [adapter, clear]);
  const combined = useMemo(
    () => (adapter ? [...(providers ?? []), adapter] : providers),
    [adapter, providers],
  );
  return { adapter, providers: combined, current, tag, clear };
}
